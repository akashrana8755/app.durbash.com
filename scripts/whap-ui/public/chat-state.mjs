const MAX_CHATS = 100;
const MAX_DRAFT_LENGTH = 4096;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_CAPTION_LENGTH = 3000;

function normalizePair(value) {
  if (!value || typeof value !== "object") return null;
  const from =
    typeof value.from === "string" ? value.from.trim().replace(/^\+/, "") : "";
  const to = typeof value.to === "string" ? value.to.trim() : "";
  if (!/^[1-9]\d{7,14}$/.test(from)) return null;
  if (!/^[a-zA-Z0-9_+.-]{1,100}$/.test(to)) return null;
  const name =
    typeof value.name === "string" ? value.name.trim().slice(0, 60) : "";
  return { id: JSON.stringify([from, to]), from, to, name };
}

function restoredDraft(value) {
  return typeof value === "string" ? value.slice(0, MAX_DRAFT_LENGTH) : "";
}

function makeChat(pair, draft = "", attachmentReselectRequired = false) {
  return {
    ...pair,
    draft,
    draftRevision: 0,
    attachment: null,
    attachmentRevision: 0,
    attachmentReselectRequired,
    messages: [],
    historyError: "",
    historyLoading: false,
    sending: false,
    feedback: null,
  };
}

function errorText(error, fallback) {
  if (typeof error === "string" && error) return error;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

/** Per-customer/account conversation state. Network results use tickets so they
 * can safely arrive after the selected conversation or its draft has changed. */
export class ChatStore {
  #chats = new Map();
  #sendRequests = new Map();
  #historyRequests = new Map();
  #nextRequestId = 0;

  constructor({ saved = null, legacy = null, defaults = [] } = {}) {
    this.activeId = null;
    const hasSavedChats =
      saved && saved.version === 1 && Array.isArray(saved.chats);
    const savedChats = hasSavedChats ? saved.chats : [];
    this.#restore(savedChats);
    if (this.#chats.size) {
      this.activeId = this.#chats.has(saved.activeId)
        ? saved.activeId
        : this.list()[0].id;
      return;
    }
    // An explicitly saved empty list is intentional. Do not resurrect old
    // single-chat settings or sample defaults after a reset.
    if (hasSavedChats && savedChats.length === 0) return;

    // Old single-chat settings take priority, then add the initial customer list.
    this.#restore([legacy]);
    this.#restore(Array.isArray(defaults) ? defaults : []);
    this.activeId = this.list()[0]?.id ?? null;
  }

  #restore(values) {
    for (const value of values) {
      const pair = normalizePair(value);
      if (!pair) continue;
      const existing = this.#chats.get(pair.id);
      if (existing) {
        if (!existing.name && pair.name) existing.name = pair.name;
        continue;
      }
      if (this.#chats.size >= MAX_CHATS) continue;
      this.#chats.set(
        pair.id,
        makeChat(
          pair,
          restoredDraft(value.draft),
          value.hasPendingAttachment === true,
        ),
      );
    }
  }

  #requireChat(id) {
    const chat = this.#chats.get(id);
    if (!chat) throw new Error("Choose an existing customer chat.");
    return chat;
  }

  list() {
    return [...this.#chats.values()];
  }

  active() {
    return this.#chats.get(this.activeId) ?? null;
  }

  select(id) {
    const chat = this.#requireChat(id);
    this.activeId = chat.id;
    return chat;
  }

  add(value) {
    const pair = normalizePair(value);
    if (!pair)
      throw new Error(
        "Enter a customer number with 8–15 digits and a valid account.",
      );
    let chat = this.#chats.get(pair.id);
    if (chat) {
      if (pair.name) chat.name = pair.name;
    } else {
      if (this.#chats.size >= MAX_CHATS)
        throw new Error("You can keep up to 100 customer chats.");
      chat = makeChat(pair);
      this.#chats.set(pair.id, chat);
    }
    return this.select(chat.id);
  }

  // Hosted lists are authoritative: removed leads and revoked sessions must not
  // retain messages, drafts or pending operation tickets in the visible store.
  reconcile(values) {
    const allowed = new Map();
    for (const value of values) {
      const pair = normalizePair(value);
      if (!pair) continue;
      const chat = this.#chats.get(pair.id) ?? makeChat(pair);
      chat.name = pair.name;
      allowed.set(pair.id, chat);
    }
    this.#chats = allowed;
    for (const id of this.#sendRequests.keys())
      if (!allowed.has(id)) this.#sendRequests.delete(id);
    for (const id of this.#historyRequests.keys())
      if (!allowed.has(id)) this.#historyRequests.delete(id);
    if (!allowed.has(this.activeId)) this.activeId = this.list()[0]?.id ?? null;
  }

  setDraft(id, text) {
    const chat = this.#requireChat(id);
    const draft = restoredDraft(text);
    if (chat.draft !== draft) {
      chat.draft = draft;
      chat.draftRevision += 1;
    }
    return chat;
  }

  setAttachment(id, file) {
    const chat = this.#requireChat(id);
    if (!(file instanceof Blob) || typeof file.name !== "string" || !file.name)
      throw new Error("Choose a file to attach.");
    if (file.size === 0) throw new Error("Choose a file that isn’t empty.");
    if (file.size > MAX_ATTACHMENT_BYTES)
      throw new Error("This file is too large. Choose a file up to 10 MiB.");
    chat.attachment = Object.freeze({
      file,
      name: file.name,
      size: file.size,
      mimeType: file.type || "application/octet-stream",
      id: null,
    });
    chat.attachmentRevision += 1;
    chat.attachmentReselectRequired = false;
    chat.feedback = null;
    return chat;
  }

  removeAttachment(id) {
    const chat = this.#requireChat(id);
    chat.attachment = null;
    chat.attachmentRevision += 1;
    chat.attachmentReselectRequired = false;
    return chat;
  }

  // A completed upload belongs to the send ticket, even after a chat switch.
  // Cache its ID only if the user has not replaced or removed that file.
  retainAttachmentUpload(snapshot, id) {
    const chat = this.#chats.get(snapshot?.chatId);
    if (
      !chat ||
      typeof id !== "string" ||
      !id ||
      !snapshot.attachment ||
      this.#sendRequests.get(snapshot.chatId) !== snapshot.requestId ||
      chat.attachmentRevision !== snapshot.attachmentRevision
    )
      return false;
    chat.attachment = Object.freeze({ ...chat.attachment, id });
    return true;
  }

  serialize() {
    return {
      version: 1,
      activeId: this.activeId,
      chats: this.list().map(
        ({
          from,
          to,
          name,
          draft,
          attachment,
          attachmentReselectRequired,
        }) => ({
          from,
          to,
          name,
          draft,
          ...(attachment || attachmentReselectRequired
            ? { hasPendingAttachment: true }
            : {}),
        }),
      ),
    };
  }

  beginSend(id) {
    const chat = this.#requireChat(id);
    if (chat.sending)
      throw new Error("This customer’s message is still sending.");
    const text = chat.draft.trim();
    if (!text && !chat.attachment)
      throw new Error("Write a message or attach a file first.");
    if (chat.attachment && text.length > MAX_CAPTION_LENGTH)
      throw new Error("Keep the file caption to 3,000 characters or fewer.");
    const snapshot = Object.freeze({
      chatId: chat.id,
      requestId: ++this.#nextRequestId,
      from: chat.from,
      to: chat.to,
      text,
      draftRevision: chat.draftRevision,
      originalDraft: chat.draft,
      attachment: chat.attachment,
      attachmentRevision: chat.attachmentRevision,
    });
    this.#sendRequests.set(id, snapshot.requestId);
    chat.sending = true;
    chat.feedback = null;
    return snapshot;
  }

  finishSend(snapshot, { success, error } = {}) {
    if (
      !snapshot ||
      !this.#sendRequests.has(snapshot.chatId) ||
      this.#sendRequests.get(snapshot.chatId) !== snapshot.requestId
    )
      return false;
    const chat = this.#chats.get(snapshot.chatId);
    if (!chat) return false;
    this.#sendRequests.delete(chat.id);
    chat.sending = false;
    if (success) {
      if (
        chat.draftRevision === snapshot.draftRevision &&
        chat.attachmentRevision === snapshot.attachmentRevision
      )
        this.setDraft(chat.id, "");
      if (
        snapshot.attachment &&
        chat.attachmentRevision === snapshot.attachmentRevision
      )
        this.removeAttachment(chat.id);
      chat.feedback = {
        text: "Message accepted by the simulator.",
        error: false,
      };
    } else {
      chat.feedback = {
        text: errorText(error, "Could not send message. Try again."),
        error: true,
      };
    }
    return true;
  }

  beginHistory(id) {
    const chat = this.#requireChat(id);
    const ticket = Object.freeze({
      chatId: chat.id,
      requestId: ++this.#nextRequestId,
    });
    this.#historyRequests.set(id, ticket.requestId);
    chat.historyLoading = true;
    chat.historyError = "";
    return ticket;
  }

  finishHistory(ticket, { messages, error } = {}) {
    if (
      !ticket ||
      !this.#historyRequests.has(ticket.chatId) ||
      this.#historyRequests.get(ticket.chatId) !== ticket.requestId
    )
      return false;
    const chat = this.#chats.get(ticket.chatId);
    if (!chat) return false;
    this.#historyRequests.delete(chat.id);
    chat.historyLoading = false;
    if (error || !Array.isArray(messages)) {
      chat.historyError = errorText(error, "Could not load this conversation.");
    } else {
      chat.messages = [...messages];
      chat.historyError = "";
    }
    return true;
  }
}
