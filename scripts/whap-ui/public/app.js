import { ChatStore, MAX_CAPTION_LENGTH } from "./chat-state.mjs";
import {
  HostedWhapClient,
  hostedAttachmentUrl,
  mergeHistory,
} from "./hosted-client.mjs";

const hosted = document.documentElement.dataset.whapMode === "hosted";
let accessRevoked = false;
let hostedReady = !hosted;
const historyCursors = new Map();
const olderLoaded = new Set();
const hostedClient = hosted
  ? new HostedWhapClient({ onAccessRevoked: revokeHostedAccess })
  : null;

const storageKey = "whap-local-chats-v1";
const legacyStorageKey = "whap-local-chat-participants";
const defaults = [];
const $ = (id) => document.getElementById(id);
const phoneInput = $("customer-phone");
const accountInput = $("business-account");
const nameInput = $("customer-name");
const messageForm = $("message-form");
const messageInput = $("message-input");
const sendButton = $("send-button");
const attachmentInput = $("attachment-input");
const attachButton = $("attach-button");
const messageList = $("message-list");
const scrollArea = $("messages-scroll");
const feedback = $("send-feedback");
const customerList = $("customer-list");
const customerRows = new Map();
const historyRequests = new Map();
const loadedChats = new Set();
const scrollPositions = new Map();
const forceBottom = new Set();
const feedbackTimers = new Map();
let statusBusy = false;
let composing = false;
let visibleChatId = null;
let historyFingerprint = "";
let storageWarningShown = false;
let filePickerChatId = null;

function readStorage(key) {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    return null;
  }
}
const store = new ChatStore({
  saved: hosted ? null : readStorage(storageKey),
  legacy: hosted ? null : readStorage(legacyStorageKey),
  defaults,
});

$("reset-customers").addEventListener("click", () => {
  if (store.list().some((chat) => chat.sending)) return;
  if (
    !window.confirm(
      "Download a backup, then clear this browser's customer list and drafts? Server conversation history is managed separately.",
    )
  )
    return;
  const backup = URL.createObjectURL(
    new Blob([JSON.stringify(store.serialize(), null, 2)], {
      type: "application/json",
    }),
  );
  const link = document.createElement("a");
  link.href = backup;
  link.download = `whap-customers-backup-${Date.now()}.json`;
  link.click();
  try {
    localStorage.removeItem(storageKey);
    localStorage.removeItem(legacyStorageKey);
    window.location.reload();
  } catch {
    $("customer-form-panel").hidden = false;
    $("connection-error").textContent =
      "The backup was requested, but this browser could not clear its saved customers. Check browser storage permissions.";
    $("connection-error").hidden = false;
  } finally {
    setTimeout(() => URL.revokeObjectURL(backup), 1000);
  }
});

function persist() {
  if (hosted) return;
  try {
    localStorage.setItem(storageKey, JSON.stringify(store.serialize()));
  } catch {
    if (!storageWarningShown) {
      const notice = document.createElement("p");
      notice.className = "inline-error";
      notice.setAttribute("role", "status");
      notice.textContent =
        "Browser storage is unavailable. Customers and drafts will last until this page closes.";
      $("customer-count").parentElement.after(notice);
      storageWarningShown = true;
    }
  }
}

const timeFormatter = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
});
const dateFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

function fileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "File";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function safeAttachmentUrl(value) {
  if (hosted) return hostedAttachmentUrl(value, location.origin);
  if (typeof value !== "string" || !value.startsWith("/api/attachments/"))
    return null;
  try {
    const url = new URL(value, location.origin);
    return url.origin === location.origin &&
      url.pathname.startsWith("/api/attachments/")
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function attachmentCard(attachment) {
  const url = safeAttachmentUrl(attachment.url);
  const card = document.createElement(url ? "a" : "div");
  card.className = "message-attachment";
  const name =
    typeof attachment.name === "string" ? attachment.name : "Attached file";
  if (url) {
    card.href = url;
    card.download = name;
    card.setAttribute("aria-label", `Download ${name}`);
  }
  const icon = document.createElement("span");
  icon.className = "attachment-file-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = "↓";
  const details = document.createElement("span");
  details.className = "attachment-details";
  const filename = document.createElement("span");
  filename.className = "attachment-name";
  filename.textContent = name;
  const size = document.createElement("span");
  size.className = "attachment-size";
  size.textContent = `${fileSize(attachment.size)} · ${hosted ? "Private test file" : "Local file"} · ${url ? "Download" : "Download unavailable"}`;
  details.append(filename, size);
  card.append(icon, details);
  return card;
}

async function request(path, options = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(path, {
      ...options,
      signal: controller.signal,
      cache: "no-store",
    });
    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error("The simulator returned an unreadable response.");
    }
    if (!response.ok)
      throw new Error(
        typeof data.error === "string"
          ? data.error
          : `Request failed (${response.status}).`,
      );
    return data;
  } catch (error) {
    if (error.name === "AbortError")
      throw new Error(
        "The simulator took too long to respond. Please try again.",
      );
    if (error instanceof TypeError)
      throw new Error(
        "Could not reach the local simulator. Check that it is running.",
      );
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function renderCustomers() {
  const currentIds = new Set(store.list().map((chat) => chat.id));
  for (const [id, row] of customerRows) {
    if (!currentIds.has(id)) {
      row.button.parentElement.remove();
      customerRows.delete(id);
    }
  }
  $("customer-count").textContent = String(store.list().length);
  $("reset-customers").disabled = store.list().some((chat) => chat.sending);
  for (const chat of store.list()) {
    let row = customerRows.get(chat.id);
    if (!row) {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "customer-button";
      const avatar = document.createElement("span");
      avatar.className = "customer-avatar";
      avatar.setAttribute("aria-hidden", "true");
      const details = document.createElement("span");
      details.className = "customer-details";
      const name = document.createElement("span");
      name.className = "customer-name";
      const phone = document.createElement("span");
      phone.className = "customer-phone";
      const preview = document.createElement("span");
      preview.className = "customer-preview";
      const indicator = document.createElement("span");
      indicator.className = "customer-indicator";
      details.append(name, phone, preview, indicator);
      button.append(avatar, details);
      item.append(button);
      button.addEventListener("click", () => selectChat(chat.id));
      customerList.append(item);
      row = { button, avatar, name, phone, preview, indicator };
      customerRows.set(chat.id, row);
    }
    row.button.classList.toggle("active", chat.id === store.activeId);
    if (chat.id === store.activeId)
      row.button.setAttribute("aria-current", "true");
    else row.button.removeAttribute("aria-current");
    row.button.setAttribute(
      "aria-label",
      `Chat as ${chat.name || chat.from}, +${chat.from}, to ${chat.to}`,
    );
    row.avatar.textContent = chat.name
      ? chat.name
          .split(/\s+/)
          .slice(0, 2)
          .map((part) => part[0])
          .join("")
          .toUpperCase()
      : chat.from.slice(-2);
    row.name.textContent = chat.name || `+${chat.from}`;
    row.phone.textContent = chat.name ? `+${chat.from}` : chat.to;
    row.button.title = `+${chat.from} → ${hostedClient?.leads.get(chat.to)?.campaignName ?? chat.to}`;
    const latest = chat.messages.at(-1);
    row.preview.textContent = chat.attachment
      ? `Draft file: ${chat.attachment.name}`
      : chat.draft
        ? `Draft: ${chat.draft}`
        : latest
          ? `${latest.direction === "received" ? "You: " : "Business: "}${latest.attachment?.name || latest.text}`
          : loadedChats.has(chat.id)
            ? "No messages yet"
            : "Open conversation";
    row.preview.classList.toggle(
      "draft",
      Boolean(chat.draft || chat.attachment),
    );
    row.indicator.textContent = chat.sending
      ? "Sending…"
      : chat.feedback?.error
        ? "Message not sent"
        : "";
    row.indicator.classList.toggle("error", Boolean(chat.feedback?.error));
    row.indicator.hidden = !row.indicator.textContent;
  }
}

function updateComposer() {
  const chat = store.active();
  if (!chat) return;
  if (messageInput.value !== chat.draft) messageInput.value = chat.draft;
  messageInput.style.height = "auto";
  messageInput.style.height = `${Math.min(messageInput.scrollHeight, 140)}px`;
  const captionTooLong = Boolean(
    chat.attachment && chat.draft.trim().length > MAX_CAPTION_LENGTH,
  );
  sendButton.disabled =
    chat.sending ||
    (!chat.draft.trim() && !chat.attachment) ||
    captionTooLong ||
    (hosted && (!hostedReady || !hostedClient.leads.get(chat.to)?.active));
  messageInput.disabled = hosted && !hostedClient.leads.get(chat.to)?.active;
  attachButton.disabled = messageInput.disabled;
  sendButton.classList.toggle("sending", chat.sending);
  sendButton.setAttribute(
    "aria-label",
    chat.sending ? "Sending message" : "Send message",
  );
  messageForm.setAttribute("aria-busy", String(chat.sending));
  messageInput.required = !chat.attachment;
  messageInput.placeholder = chat.attachment
    ? `Add a caption as ${chat.name || `+${chat.from}`} (optional)…`
    : `Message as ${chat.name || `+${chat.from}`}…`;
  const characterLimit = chat.attachment ? MAX_CAPTION_LENGTH : 4096;
  $("character-count").textContent = `${chat.draft.length} / ${characterLimit}`;
  $("character-count").hidden = !chat.attachment && chat.draft.length < 3500;
  $("character-count").classList.toggle("error", captionTooLong);
  $("pending-attachment").hidden = !chat.attachment;
  $("attachment-name").textContent = chat.attachment?.name || "";
  $("attachment-size").textContent = chat.attachment
    ? `${fileSize(chat.attachment.size)} · Ready to send`
    : "";
  $("attachment-help").hidden =
    !chat.attachment && !chat.attachmentReselectRequired;
  $("attachment-help").textContent = chat.attachment
    ? hosted
      ? "This PDF or image will be attached to the selected lead and queued for extraction. Unsent files are not saved after refresh."
      : "Stored locally. Durbash receives a file link; contents aren’t processed. Unsent files must be selected again after a refresh."
    : chat.attachmentReselectRequired
      ? "Your unsent file wasn’t saved after refresh. Please attach it again; your text draft is saved."
      : "";
  feedback.textContent =
    chat.feedback?.text ||
    (hosted && !hostedClient.leads.get(chat.to)?.active
      ? "Activate this campaign and lead in Durbash before sending a test message."
      : "");
  feedback.classList.toggle("error", Boolean(chat.feedback?.error));
  feedback.hidden = !feedback.textContent;
}

function renderMessages(chat, changed) {
  const fingerprint = JSON.stringify(chat.messages);
  if (!changed && fingerprint === historyFingerprint) {
    if (forceBottom.has(chat.id)) {
      scrollArea.scrollTop = scrollArea.scrollHeight;
      forceBottom.delete(chat.id);
    }
    return;
  }
  const nearBottom =
    scrollArea.scrollHeight - scrollArea.scrollTop - scrollArea.clientHeight <
    90;
  const oldScroll = scrollArea.scrollTop;
  const fragment = document.createDocumentFragment();
  for (const message of chat.messages) {
    const customer = message.direction === "received";
    const item = document.createElement("li");
    item.className = `message ${customer ? "customer" : "business"}`;
    const author = document.createElement("p");
    author.className = "message-author";
    author.textContent = customer ? "You · customer" : "Business";
    const bubble = document.createElement("div");
    bubble.className = "message-bubble";
    const body = document.createElement("p");
    body.className = "message-text";
    body.textContent =
      typeof message.text === "string" ? message.text : "[Unsupported message]";
    if (message.attachment && typeof message.attachment === "object")
      bubble.append(attachmentCard(message.attachment));
    if (body.textContent || !message.attachment) bubble.append(body);
    const date = new Date(message.timestamp);
    if (!Number.isNaN(date.getTime())) {
      const time = document.createElement("time");
      time.className = "message-time";
      time.dateTime = date.toISOString();
      time.textContent = timeFormatter.format(date);
      time.title = dateFormatter.format(date);
      bubble.append(time);
    }
    item.append(author, bubble);
    fragment.append(item);
  }
  messageList.replaceChildren(fragment);
  $("empty-state").hidden = chat.messages.length > 0;
  historyFingerprint = fingerprint;
  if (forceBottom.has(chat.id)) scrollArea.scrollTop = scrollArea.scrollHeight;
  else if (changed)
    scrollArea.scrollTop =
      scrollPositions.get(chat.id) ?? scrollArea.scrollHeight;
  else scrollArea.scrollTop = nearBottom ? scrollArea.scrollHeight : oldScroll;
  forceBottom.delete(chat.id);
}

function renderActive() {
  const chat = store.active();
  messageForm.hidden = !chat;
  document.querySelectorAll("[data-prompt]").forEach((button) => {
    button.disabled = !chat;
  });
  if (!chat) {
    visibleChatId = null;
    $("chat-title").textContent = hosted
      ? "Enable a test campaign to begin"
      : "Add a customer to begin";
    $("chat-phone").textContent = "";
    $("chat-account").textContent = "";
    messageList.replaceChildren();
    $("empty-state").hidden = false;
    scrollArea.setAttribute("aria-busy", "false");
    $("history-error").hidden = true;
    $("load-older").hidden = true;
    $("pending-attachment").hidden = true;
    feedback.hidden = true;
    return;
  }
  const changed = visibleChatId !== chat.id;
  visibleChatId = chat.id;
  $("chat-title").textContent = chat.name || `+${chat.from}`;
  $("chat-phone").textContent = `+${chat.from}`;
  $("chat-phone").hidden = !chat.name;
  $("chat-account").textContent =
    hostedClient?.leads.get(chat.to)?.campaignName ?? chat.to;
  $("load-older").hidden = !hosted || !historyCursors.get(chat.id);
  $("load-older").disabled = chat.historyLoading;
  messageInput.placeholder = `Message as ${chat.name || `+${chat.from}`}…`;
  messageInput.setAttribute(
    "aria-label",
    `Message as ${chat.name || chat.from}`,
  );
  $("history-error-text").textContent = chat.historyError;
  $("history-error").hidden = !chat.historyError;
  scrollArea.setAttribute("aria-busy", String(chat.historyLoading));
  renderMessages(chat, changed);
  updateComposer();
}

function selectChat(id) {
  const current = store.active();
  if (current) {
    store.setDraft(current.id, messageInput.value);
    scrollPositions.set(current.id, scrollArea.scrollTop);
  }
  store.select(id);
  persist();
  renderCustomers();
  renderActive();
  refreshHistory(id);
}

async function refreshHistory(
  id = store.activeId,
  { force = false, older = false } = {},
) {
  if (accessRevoked || !hostedReady) return;
  if (!force && historyRequests.has(id)) return historyRequests.get(id);
  const chat = store.list().find((entry) => entry.id === id);
  if (!chat) return;
  const ticket = store.beginHistory(id);
  if (id === store.activeId) renderActive();
  const work = (async () => {
    try {
      const query = new URLSearchParams({ from: chat.from, to: chat.to });
      const data = hosted
        ? await hostedClient.history(
            chat.to,
            older ? historyCursors.get(id) : undefined,
          )
        : await request(`/api/messages?${query}`);
      if (accessRevoked) return;
      if (hosted) data.messages = mergeHistory(chat.messages, data.messages);
      if (!Array.isArray(data.messages))
        throw new Error("The simulator returned an invalid message history.");
      if (store.finishHistory(ticket, { messages: data.messages })) {
        loadedChats.add(id);
        if (hosted) {
          if (older) olderLoaded.add(id);
          if (older || !olderLoaded.has(id))
            historyCursors.set(id, data.nextCursor);
        }
      }
    } catch (error) {
      store.finishHistory(ticket, { error: error.message });
    } finally {
      renderCustomers();
      if (id === store.activeId) renderActive();
    }
  })();
  historyRequests.set(id, work);
  try {
    await work;
  } finally {
    if (historyRequests.get(id) === work) historyRequests.delete(id);
  }
}

async function refreshStatus() {
  if (statusBusy || accessRevoked) return;
  statusBusy = true;
  try {
    if (hosted) {
      const state = await hostedClient.state();
      if (accessRevoked) return;
      syncHostedState(state);
      for (const result of await hostedClient.checkCommands()) {
        const chat = store.list().find((entry) => entry.to === result.leadId);
        if (chat && ["FAILED", "IGNORED"].includes(result.state)) {
          chat.feedback = { error: true, text: commandFeedback(result) };
        } else if (chat && result.state === "DONE") {
          chat.feedback = {
            error: false,
            text: "Test message processed. Review the conversation and lead in Durbash.",
          };
        }
      }
      renderCustomers();
      renderActive();
    } else {
      const status = await request("/api/status");
      if (!status.connected) throw new Error("Simulator is unavailable");
    }
    $("status-dot").className = "status-dot";
    $("status-text").textContent = "Simulator connected";
    $("status-text").removeAttribute("title");
  } catch (error) {
    $("status-dot").className = "status-dot offline";
    $("status-text").textContent = "Simulator unavailable";
    $("status-text").title = error.message;
  } finally {
    statusBusy = false;
  }
}

function closeCustomerForm() {
  $("customer-form-panel").hidden = true;
  $("new-customer-button").setAttribute("aria-expanded", "false");
  $("connection-error").hidden = true;
}
$("new-customer-button").addEventListener("click", () => {
  if (!$("customer-form-panel").hidden) {
    closeCustomerForm();
    return;
  }
  phoneInput.value = "";
  nameInput.value = "";
  accountInput.value = store.active()?.to ?? "whap-account";
  $("customer-form-panel").hidden = false;
  $("new-customer-button").setAttribute("aria-expanded", "true");
  phoneInput.focus();
});
$("cancel-customer-button").addEventListener("click", () => {
  closeCustomerForm();
  $("new-customer-button").focus();
});
$("connection-form").addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    closeCustomerForm();
    $("new-customer-button").focus();
  }
});
$("connection-form").addEventListener("submit", (event) => {
  event.preventDefault();
  try {
    const current = store.active();
    if (current) {
      store.setDraft(current.id, messageInput.value);
      scrollPositions.set(current.id, scrollArea.scrollTop);
    }
    const chat = store.add({
      from: phoneInput.value,
      to: accountInput.value,
      name: nameInput.value,
    });
    closeCustomerForm();
    persist();
    renderCustomers();
    renderActive();
    refreshHistory(chat.id);
    messageInput.focus();
  } catch (error) {
    $("connection-error").textContent = error.message;
    $("connection-error").hidden = false;
  }
});

function saveDraft() {
  if (!store.active()) return;
  store.setDraft(store.activeId, messageInput.value);
  persist();
  updateComposer();
  renderCustomers();
}
attachButton.addEventListener("click", () => {
  if (!store.active()) return;
  filePickerChatId = store.activeId;
  attachmentInput.value = "";
  attachmentInput.click();
});
attachmentInput.addEventListener("change", () => {
  const ownerId = filePickerChatId;
  filePickerChatId = null;
  const file = attachmentInput.files?.[0];
  attachmentInput.value = "";
  if (!ownerId || !file) return;
  const chat = store.list().find((entry) => entry.id === ownerId);
  if (!chat) return;
  try {
    store.setAttachment(ownerId, file);
  } catch (error) {
    chat.feedback = { text: error.message, error: true };
  }
  persist();
  renderCustomers();
  if (store.activeId === ownerId) updateComposer();
});
attachmentInput.addEventListener("cancel", () => {
  filePickerChatId = null;
});
$("remove-attachment").addEventListener("click", () => {
  if (!store.active()) return;
  store.removeAttachment(store.activeId);
  persist();
  renderCustomers();
  updateComposer();
  attachButton.focus();
});
messageInput.addEventListener("input", saveDraft);
messageInput.addEventListener("compositionstart", () => {
  composing = true;
});
messageInput.addEventListener("compositionend", () => {
  composing = false;
  saveDraft();
});
messageInput.addEventListener("keydown", (event) => {
  if (
    event.key === "Enter" &&
    !event.shiftKey &&
    !event.isComposing &&
    !composing &&
    event.keyCode !== 229
  ) {
    event.preventDefault();
    if (!sendButton.disabled) messageForm.requestSubmit();
  }
});
messageForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const chat = store.active();
  if (!chat) return;
  store.setDraft(chat.id, messageInput.value);
  if (chat.sending || (!chat.draft.trim() && !chat.attachment)) return;
  let ticket;
  try {
    ticket = store.beginSend(chat.id);
  } catch (error) {
    chat.feedback = { text: error.message, error: true };
    updateComposer();
    return;
  }
  clearTimeout(feedbackTimers.get(chat.id));
  renderCustomers();
  updateComposer();
  try {
    if (hosted) {
      const result = await hostedClient.send(ticket);
      if (accessRevoked) return;
      store.finishSend(ticket, { success: true });
      chat.feedback = {
        text: commandFeedback(result),
        error: ["FAILED", "IGNORED"].includes(result.state),
      };
      forceBottom.add(chat.id);
      refreshHistory(chat.id, { force: true });
      return;
    }
    let attachmentId = ticket.attachment?.id;
    if (ticket.attachment && !attachmentId) {
      const query = new URLSearchParams({ from: ticket.from, to: ticket.to });
      const upload = await request(`/api/attachments?${query}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-File-Name": encodeURIComponent(ticket.attachment.name),
          "X-File-Type": ticket.attachment.mimeType,
        },
        body: ticket.attachment.file,
      });
      attachmentId = upload.attachment?.id;
      if (typeof attachmentId !== "string" || !attachmentId)
        throw new Error("The simulator did not accept the file. Try again.");
      store.retainAttachmentUpload(ticket, attachmentId);
    }
    const result = await request(
      "/api/messages",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          from: ticket.from,
          to: ticket.to,
          text: ticket.text,
          ...(attachmentId ? { attachmentId } : {}),
        }),
      },
      attachmentId ? 140000 : 10000,
    );
    if (result.success !== true)
      throw new Error("The simulator did not accept the message.");
    store.finishSend(ticket, { success: true });
    forceBottom.add(chat.id);
    const acceptance = chat.feedback;
    feedbackTimers.set(
      chat.id,
      setTimeout(() => {
        if (chat.feedback === acceptance) {
          chat.feedback = null;
          if (store.activeId === chat.id) updateComposer();
        }
        feedbackTimers.delete(chat.id);
      }, 6500),
    );
    refreshHistory(chat.id, { force: true });
  } catch (error) {
    store.finishSend(ticket, { success: false, error: error.message });
  } finally {
    persist();
    renderCustomers();
    if (store.activeId === chat.id) {
      renderActive();
      if (document.activeElement === sendButton) messageInput.focus();
    }
  }
});
document.querySelectorAll("[data-prompt]").forEach((button) => {
  button.addEventListener("click", () => {
    messageInput.value = button.dataset.prompt;
    saveDraft();
    messageInput.focus();
  });
});
$("retry-history").addEventListener("click", () => {
  refreshHistory();
  refreshStatus();
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    refreshHistory();
    refreshStatus();
  }
});

function commandFeedback(result) {
  if (result.state === "FAILED")
    return `Test message was received, but processing failed. Check Daily work in Durbash. Reference: ${result.commandId}`;
  if (result.state === "IGNORED")
    return "No automated reply was sent for this test message. Check the lead’s active campaign and handover status in Durbash.";
  return result.state === "DONE"
    ? "Test message processed."
    : "Message saved. The agent is processing your test message…";
}

function revokeHostedAccess(status) {
  accessRevoked = true;
  hostedReady = false;
  store.reconcile([]);
  customerList.replaceChildren();
  customerRows.clear();
  messageList.replaceChildren();
  messageInput.value = "";
  $("hosted-campaign").replaceChildren();
  $("fictional-confirmation").checked = false;
  historyCursors.clear();
  olderLoaded.clear();
  document.querySelector(".workspace").hidden = true;
  $("access-notice").hidden = false;
  $("access-message").textContent =
    status === 403
      ? "Only the workspace Owner can use this simulator. Open Durbash to switch accounts."
      : "Your session has expired. Sign in to Durbash, then reopen Test with Whap.";
}

function syncHostedState(state) {
  const previousActive = store.activeId;
  store.reconcile(
    state.leads.map((lead) => ({
      from: lead.phone,
      to: lead.id,
      name: lead.name,
    })),
  );
  const select = $("hosted-campaign");
  const selected = select.value;
  const fingerprint = JSON.stringify(state.campaigns);
  if (select.dataset.fingerprint !== fingerprint) {
    select.replaceChildren();
    for (const campaign of state.campaigns) {
      const option = document.createElement("option");
      option.value = campaign.id;
      option.textContent = `${campaign.name}${campaign.enabled ? " · enabled; register current leads" : ""}`;
      select.append(option);
    }
    if ([...select.options].some((option) => option.value === selected))
      select.value = selected;
    select.dataset.fingerprint = fingerprint;
  }
  $("hosted-campaign-form").querySelector('button[type="submit"]').disabled =
    state.campaigns.length === 0;
  hostedReady = true;
  renderCustomers();
  renderActive();
  if (store.activeId !== previousActive) refreshHistory();
}

$("load-older").addEventListener("click", () =>
  refreshHistory(store.activeId, { older: true }),
);
$("refresh-customers").addEventListener("click", () => refreshStatus());
$("hosted-campaign-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!hosted || !$("fictional-confirmation").checked || accessRevoked) return;
  const button = event.currentTarget.querySelector('button[type="submit"]');
  const notice = $("hosted-campaign-feedback");
  button.disabled = true;
  try {
    await hostedClient.enable($("hosted-campaign").value);
    $("fictional-confirmation").checked = false;
    notice.textContent =
      "Current campaign leads are registered for simulation. Activate the campaign in Durbash to start chatting.";
    notice.hidden = false;
    await refreshStatus();
  } catch (error) {
    notice.textContent = error.message;
    notice.hidden = false;
  } finally {
    button.disabled = false;
  }
});

if (hosted) {
  document.title = "Whap · Durbash test chat";
  document.querySelector(".environment-badge").textContent =
    "Durbash simulator";
  document.querySelector(".brand").href = "/";
  $("setup-title").textContent = "Test leads";
  $("new-customer-button").hidden = true;
  $("reset-customers").hidden = true;
  $("hosted-controls").hidden = false;
  attachmentInput.accept =
    ".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg";
  document.querySelector(".sidebar-bottom p").textContent =
    "Fictional test conversations only. No messages are sent to WhatsApp.";
  document.querySelector(".chat-footer span").textContent =
    "Messages are saved in Durbash. AI replies and document extraction use your configured provider.";
}

persist();
renderCustomers();
renderActive();
refreshHistory();
refreshStatus();
setInterval(() => {
  if (!document.hidden) refreshHistory();
}, 2000);
setInterval(() => {
  if (!document.hidden) refreshStatus();
}, 5000);
