import assert from "node:assert/strict";
import test from "node:test";
import { ChatStore, MAX_ATTACHMENT_BYTES } from "./public/chat-state.mjs";

const customerA = { from: "919000000001", to: "whap-account", name: "Priya" };
const customerB = { from: "919000000002", to: "whap-account", name: "Arjun" };
const idOf = ({ from, to }) => JSON.stringify([from, to]);
const makeStore = () => new ChatStore({ defaults: [customerA, customerB] });
const makeFile = (name = "sample.txt") =>
  new File(["Synthetic attachment fixture"], name, { type: "text/plain" });

test("file-only send belongs to the original customer across chat switches", () => {
  const store = makeStore();
  const origin = store.active();
  const file = makeFile();
  store.setAttachment(origin.id, file);
  const ticket = store.beginSend(origin.id);
  assert.equal(ticket.text, "");
  assert.equal(ticket.attachment.file, file);
  assert.equal(Object.isFrozen(ticket.attachment), true);
  const other = store.select(idOf(customerB));
  store.setDraft(other.id, "Other customer caption");
  store.setAttachment(other.id, makeFile("other.txt"));
  assert.equal(store.retainAttachmentUpload(ticket, "uploaded-a"), true);
  store.finishSend(ticket, { success: true });
  assert.equal(origin.attachment, null);
  assert.equal(other.attachment.name, "other.txt");
  assert.equal(other.draft, "Other customer caption");
  assert.equal(other.feedback, null);
  assert.equal(store.activeId, other.id);
});

test("successful upload is retained for retry after message sending fails", () => {
  const store = makeStore();
  const chat = store.active();
  store.setDraft(chat.id, "Original caption");
  store.setAttachment(chat.id, makeFile());
  const first = store.beginSend(chat.id);
  store.retainAttachmentUpload(first, "already-uploaded");
  store.finishSend(first, { success: false, error: "Offline" });
  assert.equal(chat.attachment.id, "already-uploaded");
  assert.equal(chat.draft, "Original caption");
  const retry = store.beginSend(chat.id);
  assert.equal(retry.attachment.id, "already-uploaded");
  store.finishSend(retry, { success: true });
  assert.equal(chat.attachment, null);
  assert.equal(chat.draft, "");
});

test("replacing a file or removing and re-adding the same file preserves new attachment and caption", () => {
  for (const replace of [
    (store, id) => store.setAttachment(id, makeFile("new.txt")),
    (store, id, file) => {
      store.removeAttachment(id);
      store.setAttachment(id, file);
    },
  ]) {
    const store = makeStore();
    const chat = store.active();
    const file = makeFile();
    store.setDraft(chat.id, "Keep this caption");
    store.setAttachment(chat.id, file);
    const ticket = store.beginSend(chat.id);
    replace(store, chat.id, file);
    const nextAttachment = chat.attachment;
    assert.equal(store.retainAttachmentUpload(ticket, "stale-upload"), false);
    store.finishSend(ticket, { success: true });
    assert.equal(chat.attachment, nextAttachment);
    assert.equal(chat.attachment.id, null);
    assert.equal(chat.draft, "Keep this caption");
  }
});

test("editing caption during a file send preserves edited draft while clearing only the sent file", () => {
  const store = makeStore();
  const chat = store.active();
  store.setAttachment(chat.id, makeFile());
  store.setDraft(chat.id, "original");
  const ticket = store.beginSend(chat.id);
  store.setDraft(chat.id, "temporary");
  store.setDraft(chat.id, "original");
  store.finishSend(ticket, { success: true });
  assert.equal(chat.draft, "original");
  assert.equal(chat.attachment, null);
});

test("reload preserves caption and reselect hint but never file bytes, metadata, or upload IDs", () => {
  const store = makeStore();
  const chat = store.active();
  store.setAttachment(chat.id, makeFile("PRIVATE-FILENAME.txt"));
  store.setDraft(chat.id, "saved caption");
  const ticket = store.beginSend(chat.id);
  store.retainAttachmentUpload(ticket, "PRIVATE-UPLOAD-ID");
  const serialized = JSON.stringify(store.serialize());
  assert.equal(serialized.includes("PRIVATE"), false);
  assert.equal(serialized.includes("Synthetic attachment fixture"), false);
  assert.equal(serialized.includes("mimeType"), false);
  const restored = new ChatStore({ saved: JSON.parse(serialized) });
  assert.equal(restored.active().attachment, null);
  assert.equal(restored.active().draft, "saved caption");
  assert.equal(restored.active().attachmentReselectRequired, true);
  assert.equal(restored.serialize().chats[0].hasPendingAttachment, true);
  restored.setAttachment(restored.activeId, makeFile());
  assert.equal(restored.active().attachmentReselectRequired, false);
  restored.removeAttachment(restored.activeId);
  assert.equal("hasPendingAttachment" in restored.serialize().chats[0], false);
});

test("validates empty and oversized files without replacing a valid pending attachment", () => {
  const store = makeStore();
  const chat = store.active();
  store.setAttachment(chat.id, makeFile());
  const existing = chat.attachment;
  assert.throws(
    () => store.setAttachment(chat.id, new File([], "empty.txt")),
    /empty/,
  );
  assert.throws(
    () =>
      store.setAttachment(
        chat.id,
        new File([new Uint8Array(MAX_ATTACHMENT_BYTES + 1)], "large.bin"),
      ),
    /10 MiB/,
  );
  assert.throws(
    () => store.setAttachment(chat.id, { name: "fake", size: 1 }),
    /Choose a file/,
  );
  assert.equal(chat.attachment, existing);
  store.setAttachment(
    chat.id,
    new File([new Uint8Array(MAX_ATTACHMENT_BYTES)], "limit.bin"),
  );
  assert.equal(chat.attachment.size, MAX_ATTACHMENT_BYTES);
});

test("caption limit applies only to attachment sends and does not truncate drafts", () => {
  const store = makeStore();
  const chat = store.active();
  store.setDraft(chat.id, "a".repeat(3001));
  store.setAttachment(chat.id, makeFile());
  assert.throws(() => store.beginSend(chat.id), /3,000/);
  assert.equal(chat.draft.length, 3001);
  assert.equal(chat.sending, false);
  store.removeAttachment(chat.id);
  const textTicket = store.beginSend(chat.id);
  assert.equal(textTicket.text.length, 3001);
  store.finishSend(textTicket, { success: true });
  store.setDraft(chat.id, "a".repeat(3000));
  store.setAttachment(chat.id, makeFile());
  assert.equal(store.beginSend(chat.id).text.length, 3000);
});

test("stale upload completion cannot overwrite a newer send or changed file", () => {
  const store = makeStore();
  const chat = store.active();
  store.setAttachment(chat.id, makeFile());
  const first = store.beginSend(chat.id);
  store.finishSend(first, { success: false });
  const second = store.beginSend(chat.id);
  assert.equal(store.retainAttachmentUpload(first, "stale"), false);
  assert.equal(chat.attachment.id, null);
  assert.equal(store.retainAttachmentUpload(second, "current"), true);
  assert.equal(chat.attachment.id, "current");
  store.removeAttachment(chat.id);
  assert.equal(store.retainAttachmentUpload(second, "late"), false);
  assert.equal(chat.attachment, null);
});
