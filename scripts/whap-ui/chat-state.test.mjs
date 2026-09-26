import assert from "node:assert/strict";
import test from "node:test";
import { ChatStore } from "./public/chat-state.mjs";

const customerA = { from: "919000000001", to: "whap-account", name: "Priya" };
const customerB = { from: "919000000002", to: "whap-account", name: "Arjun" };
const idOf = ({ from, to }) => JSON.stringify([from, to]);
const makeStore = () => new ChatStore({ defaults: [customerA, customerB] });

test("an explicitly empty saved workspace stays empty even when legacy or demo customers exist", () => {
  const store = new ChatStore({
    saved: { version: 1, activeId: null, chats: [] },
    legacy: customerA,
    defaults: [customerB],
  });
  assert.equal(store.active(), null);
  assert.deepEqual(store.list(), []);
  assert.deepEqual(store.serialize(), {
    version: 1,
    activeId: null,
    chats: [],
  });
  const added = store.add({
    from: "919000000101",
    to: "whap-account",
    name: "Rahul Test",
  });
  assert.equal(store.active(), added);
  assert.equal(store.list().length, 1);
});

test("migrates the old selected customer while adding and deduplicating defaults", () => {
  const store = new ChatStore({
    legacy: { from: `+${customerB.from}`, to: customerB.to },
    defaults: [customerA, customerB],
  });
  assert.equal(store.list().length, 2);
  assert.equal(store.active().from, customerB.from);
  assert.equal(store.active().to, customerB.to);
  assert.equal(store.active().name, customerB.name);
});

test("valid saved chats, active selection and per-chat drafts survive serialization", () => {
  const original = makeStore();
  original.setDraft(idOf(customerA), "First draft");
  original.setDraft(idOf(customerB), "Second draft");
  original.select(idOf(customerB));
  original.beginSend(idOf(customerA));
  original.beginHistory(idOf(customerB));
  const persisted = JSON.parse(JSON.stringify(original.serialize()));
  assert.deepEqual(Object.keys(persisted.chats[0]).sort(), [
    "draft",
    "from",
    "name",
    "to",
  ]);
  const restored = new ChatStore({
    saved: persisted,
    defaults: [{ from: "919000000003", to: "other" }],
  });
  assert.equal(restored.list().length, 2);
  assert.equal(restored.activeId, idOf(customerB));
  assert.equal(restored.list()[0].draft, "First draft");
  assert.equal(restored.list()[1].draft, "Second draft");
  assert.equal(restored.list()[0].sending, false);
  assert.equal(restored.list()[1].historyLoading, false);
  assert.deepEqual(restored.list()[0].messages, []);
});

test("corrupt storage falls back to defaults and bad restored entries are discarded safely", () => {
  for (const saved of [
    null,
    [],
    "broken",
    { version: 2, chats: [customerB] },
    { version: 1, chats: {} },
  ]) {
    const store = new ChatStore({ saved, defaults: [customerA] });
    assert.equal(store.activeId, idOf(customerA));
  }
  const store = new ChatStore({
    saved: {
      version: 1,
      activeId: "missing",
      chats: [
        null,
        {},
        { from: 919000000001, to: "bot" },
        { ...customerA, to: "../unsafe/path" },
        { ...customerA, name: { invalid: true }, draft: { invalid: true } },
        { ...customerB, name: "n".repeat(80), draft: "d".repeat(5000) },
      ],
    },
  });
  assert.equal(store.list().length, 2);
  assert.equal(store.activeId, idOf(customerA));
  assert.equal(store.active().name, "");
  assert.equal(store.active().draft, "");
  assert.equal(store.list()[1].name.length, 60);
  assert.equal(store.list()[1].draft.length, 4096);
});

test("normalizes duplicate pairs and preserves their history and draft when re-added", () => {
  const store = new ChatStore({
    saved: {
      version: 1,
      chats: [
        { ...customerA, draft: "keep me" },
        {
          ...customerA,
          from: ` +${customerA.from} `,
          name: "Unwanted rename",
          draft: "replace me",
        },
      ],
    },
  });
  const original = store.active();
  assert.equal(original.name, customerA.name);
  const ticket = store.beginHistory(original.id);
  store.finishHistory(ticket, { messages: [{ id: "message-a" }] });
  const selected = store.add({
    ...customerA,
    from: `+${customerA.from}`,
    name: "Updated name",
  });
  assert.equal(store.list().length, 1);
  assert.equal(selected, original);
  assert.equal(selected.draft, "keep me");
  assert.deepEqual(selected.messages, [{ id: "message-a" }]);
  assert.equal(selected.name, "Updated name");
  store.add({ ...customerA, name: " " });
  assert.equal(selected.name, "Updated name");
});

test("same customer on separate accounts has independent identity, drafts and history", () => {
  const store = makeStore();
  const alternate = store.add({ ...customerA, to: "another-account" });
  store.setDraft(idOf(customerA), "Default account draft");
  store.setDraft(alternate.id, "Alternate account draft");
  const ticket = store.beginHistory(alternate.id);
  store.finishHistory(ticket, { messages: [{ id: "alternate-message" }] });
  assert.notEqual(alternate.id, idOf(customerA));
  const first = store.select(idOf(customerA));
  assert.equal(first.draft, "Default account draft");
  assert.deepEqual(first.messages, []);
  assert.equal(alternate.draft, "Alternate account draft");
});

test("late send completion updates its originating chat after switching customer", () => {
  const store = makeStore();
  store.setDraft(idOf(customerA), "  Send A  ");
  const request = store.beginSend(idOf(customerA));
  assert.equal(Object.isFrozen(request), true);
  assert.equal(request.text, "Send A");
  assert.equal(request.originalDraft, "  Send A  ");
  const other = store.select(idOf(customerB));
  store.setDraft(other.id, "Keep B");
  store.finishSend(request, { success: true });
  assert.equal(store.activeId, other.id);
  assert.equal(other.draft, "Keep B");
  assert.equal(other.feedback, null);
  const sent = store.list()[0];
  assert.equal(sent.draft, "");
  assert.equal(sent.sending, false);
  assert.equal(sent.feedback.error, false);
});

test("draft edits during sending, including changing away and back, are never cleared", () => {
  for (const edits of [["new text"], ["temporary text", "original"]]) {
    const store = makeStore();
    const id = store.activeId;
    store.setDraft(id, "original");
    const request = store.beginSend(id);
    for (const edit of edits) store.setDraft(id, edit);
    store.finishSend(request, { success: true });
    assert.equal(store.active().draft, edits.at(-1));
  }
  const store = makeStore();
  store.setDraft(store.activeId, "unchanged");
  const request = store.beginSend(store.activeId);
  store.setDraft(store.activeId, "unchanged");
  store.finishSend(request, { success: true });
  assert.equal(store.active().draft, "");
});

test("send failure keeps the correct draft and chat-local error when another chat is active", () => {
  const store = makeStore();
  store.setDraft(idOf(customerA), "retry this");
  const request = store.beginSend(idOf(customerA));
  store.select(idOf(customerB));
  store.setDraft(idOf(customerB), "other draft");
  store.finishSend(request, {
    success: false,
    error: new Error("Simulator unavailable"),
  });
  assert.equal(store.active().draft, "other draft");
  assert.equal(store.active().feedback, null);
  const failed = store.select(idOf(customerA));
  assert.equal(failed.draft, "retry this");
  assert.equal(failed.sending, false);
  assert.deepEqual(failed.feedback, {
    text: "Simulator unavailable",
    error: true,
  });
});

test("duplicate and stale send results cannot clear a new request or its draft", () => {
  const store = makeStore();
  const id = store.activeId;
  assert.equal(store.finishSend({ chatId: id }, { success: true }), false);
  assert.throws(() => store.beginSend(id), /Write a message/);
  store.setDraft(id, "first");
  const first = store.beginSend(id);
  assert.throws(() => store.beginSend(id), /still sending/);
  store.finishSend(first, { success: true });
  store.setDraft(id, "second");
  const second = store.beginSend(id);
  assert.equal(store.finishSend(first, { success: true }), false);
  assert.equal(store.active().sending, true);
  assert.equal(store.active().draft, "second");
  assert.equal(store.finishSend(second, { success: true }), true);
  assert.equal(store.active().draft, "");
  assert.equal(store.finishSend(second, { success: false }), false);
  assert.equal(store.active().feedback.error, false);
});

test("out-of-order history cannot overwrite newer data or loading state", () => {
  const store = makeStore();
  const id = store.activeId;
  assert.equal(store.finishHistory({ chatId: id }, { messages: [] }), false);
  const older = store.beginHistory(id);
  const newer = store.beginHistory(id);
  assert.equal(
    store.finishHistory(older, { messages: [{ id: "old" }] }),
    false,
  );
  assert.equal(store.active().historyLoading, true);
  assert.equal(store.finishHistory(newer, { messages: [{ id: "new" }] }), true);
  assert.equal(store.finishHistory(older, { error: "late error" }), false);
  assert.deepEqual(store.active().messages, [{ id: "new" }]);
  assert.equal(store.active().historyLoading, false);
  assert.equal(store.active().historyError, "");
});

test("history results are scoped to their original chat; errors preserve previous messages", () => {
  const store = makeStore();
  const ticketA = store.beginHistory(idOf(customerA));
  const other = store.select(idOf(customerB));
  const ticketB = store.beginHistory(other.id);
  store.finishHistory(ticketA, { messages: [{ id: "a" }] });
  assert.deepEqual(other.messages, []);
  assert.equal(other.historyLoading, true);
  store.finishHistory(ticketB, { messages: [{ id: "b" }] });
  const failed = store.beginHistory(other.id);
  store.finishHistory(failed, { error: "Network unavailable" });
  assert.deepEqual(other.messages, [{ id: "b" }]);
  assert.equal(other.historyLoading, false);
  assert.equal(other.historyError, "Network unavailable");
  assert.equal(store.list()[0].historyError, "");
});

test("validates additions and limits saved or newly added chats to 100", () => {
  const store = new ChatStore();
  assert.equal(store.active(), null);
  for (const from of [
    "0123456789",
    "123",
    "1234567890123456",
    "+123abc45678",
  ]) {
    assert.throws(() => store.add({ from, to: "bot" }), /customer number/);
  }
  assert.throws(() => store.select("unknown"), /existing customer/);
  const many = Array.from({ length: 105 }, (_, i) => ({
    from: String(919000000000 + i),
    to: "bot",
  }));
  const restored = new ChatStore({ saved: { version: 1, chats: many } });
  assert.equal(restored.list().length, 100);
  assert.throws(() => restored.add(many[104]), /100 customer chats/);
  assert.equal(restored.add(many[0]).id, idOf(many[0]));
});
