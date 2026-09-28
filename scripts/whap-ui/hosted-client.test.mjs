import assert from "node:assert/strict";
import test from "node:test";
import {
  HostedWhapClient,
  hostedAttachmentUrl,
  mergeHistory,
} from "./public/hosted-client.mjs";
import { ChatStore } from "./public/chat-state.mjs";

const lead = {
  id: "lead-a",
  name: "Fictional customer",
  phone: "+919000000001",
  campaignName: "Test home loan",
  active: true,
};
const state = { enabled: true, campaigns: [], leads: [lead] };
const session = { user: { principalId: "owner-a", role: "OWNER" } };
const reply = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
function fixture(handler) {
  const calls = [];
  const revoked = [];
  const client = new HostedWhapClient({
    onAccessRevoked: (status) => revoked.push(status),
    fetcher: async (path, options) => {
      calls.push({ path, options });
      return handler(path, options);
    },
  });
  return { client, calls, revoked };
}
const ticket = { to: "lead-a", text: "I would like a home loan." };

test("hosted API uses staff cookies and CSRF, never bearer credentials or submitted phone numbers", async () => {
  const { client, calls } = fixture((path, options) => {
    if (path.endsWith("session")) return reply(session);
    if (path.endsWith("state")) return reply(state);
    const body = JSON.parse(options.body);
    return reply({
      commandId: body.commandId,
      state: "PENDING",
      errorCode: null,
    });
  });
  await client.state();
  await client.send(ticket);
  const send = calls.at(-1);
  assert.equal(send.path, "/api/v1/loan-whap/messages");
  assert.equal(send.options.credentials, "same-origin");
  assert.equal(send.options.headers["X-Durbash-CSRF"], "1");
  assert.equal(send.options.headers.Authorization, undefined);
  assert.deepEqual(Object.keys(JSON.parse(send.options.body)).sort(), [
    "commandId",
    "leadId",
    "text",
  ]);
});

test("an ambiguous send retries the same command while a later identical message gets a new command", async () => {
  const ids = [];
  const { client } = fixture((path, options) => {
    const body = JSON.parse(options.body);
    ids.push(body.commandId);
    if (ids.length === 1) throw new TypeError("Connection interrupted");
    return reply({ commandId: body.commandId, state: "PENDING" });
  });
  client.leads.set(lead.id, lead);
  await assert.rejects(client.send(ticket));
  await client.send(ticket);
  await client.send(ticket);
  assert.equal(ids[0], ids[1]);
  assert.notEqual(ids[1], ids[2]);
});

test("documents are sent atomically as bounded supported file bytes", async () => {
  const { client, calls } = fixture((path, options) =>
    reply({ commandId: JSON.parse(options.body).commandId, state: "PENDING" }),
  );
  client.leads.set(lead.id, lead);
  const file = new File(["%PDF-1.7 sample"], "fictional.pdf", {
    type: "application/pdf",
  });
  await client.send({ ...ticket, attachment: { file } });
  const body = JSON.parse(calls[0].options.body);
  assert.deepEqual(body.attachment, {
    fileName: "fictional.pdf",
    mimeType: "application/pdf",
    dataBase64: Buffer.from("%PDF-1.7 sample").toString("base64"),
  });
  assert.equal(client.pending.get(lead.id).body, null);
  await assert.rejects(
    client.send({
      ...ticket,
      attachment: { file: new File(["x"], "file.html", { type: "text/html" }) },
    }),
    /PDF, PNG or JPEG/,
  );
});

test("inactive leads cannot send and registration makes the fictional-data declaration explicit", async () => {
  const { client, calls } = fixture(() => reply(state));
  client.leads.set(lead.id, { ...lead, active: false });
  await assert.rejects(client.send(ticket), /Activate/);
  assert.equal(calls.length, 0);
  await client.enable("test-campaign");
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    fictionalTestData: true,
  });
});

test("auth expiry clears private state and prevents later API requests", async () => {
  const { client, calls, revoked } = fixture(() => reply({}, 401));
  client.leads.set(lead.id, lead);
  client.pending.set(lead.id, { text: "private draft" });
  await assert.rejects(client.state());
  assert.deepEqual(revoked, [401]);
  assert.equal(client.leads.size, 0);
  assert.equal(client.pending.size, 0);
  await assert.rejects(client.state());
  assert.equal(calls.length, 1);
});

test("account switches revoke the old browser conversation state", async () => {
  let principalId = "owner-a";
  const { client, revoked } = fixture((path) =>
    reply(
      path.endsWith("session")
        ? { user: { principalId, role: "OWNER" } }
        : state,
    ),
  );
  await client.state();
  principalId = "owner-b";
  await assert.rejects(client.state(), /account changed/);
  assert.deepEqual(revoked, [403]);
});

test("history pages translate customer direction and deduplicate overlaps", async () => {
  const { client, calls } = fixture(() =>
    reply({
      messages: [
        {
          id: "m2",
          direction: "inbound",
          text: "Hello",
          at: "2026-09-28T00:00:02Z",
        },
      ],
      nextCursor: "before-m2",
    }),
  );
  const page = await client.history("lead-a", "older cursor");
  assert.match(calls[0].path, /leadId=lead-a&limit=50&before=older\+cursor/);
  assert.equal(page.messages[0].direction, "received");
  assert.equal(page.nextCursor, "before-m2");
  const older = { id: "m1", timestamp: "2026-09-28T00:00:01Z" };
  assert.deepEqual(
    mergeHistory([older, page.messages[0]], page.messages).map(
      (item) => item.id,
    ),
    ["m1", "m2"],
  );
});

test("download links cannot navigate to other origins or APIs", () => {
  const origin = "https://app.durbash.com";
  assert.equal(
    hostedAttachmentUrl(
      "/api/v1/loan-documents/11111111-2222-4333-8444-555555555555/download",
      origin,
    ),
    `${origin}/api/v1/loan-documents/11111111-2222-4333-8444-555555555555/download`,
  );
  for (const value of [
    "https://other.example/file",
    "//other.example/api/v1/loan-whap/a",
    "/api/v1/loan-whap/../loan-team",
    "javascript:alert(1)",
    "/api/attachments/abc",
  ])
    assert.equal(hostedAttachmentUrl(value, origin), null);
});

test("authoritative lead refresh preserves current drafts and removes inaccessible chats", () => {
  const store = new ChatStore({
    defaults: [
      { from: "919000000001", to: "lead-a", name: "Test A" },
      { from: "919000000002", to: "lead-b", name: "Test B" },
    ],
  });
  const first = store.list()[0];
  const removed = store.list()[1];
  store.setDraft(first.id, "Keep current draft");
  const ticket = store.beginHistory(removed.id);
  store.reconcile([
    { from: first.from, to: first.to, name: "Updated test name" },
  ]);
  assert.equal(store.active().draft, "Keep current draft");
  assert.equal(store.active().name, "Updated test name");
  assert.equal(
    store.finishHistory(ticket, { messages: [{ text: "private" }] }),
    false,
  );
  store.reconcile([]);
  assert.equal(store.active(), null);
});
