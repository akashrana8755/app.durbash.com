import { test } from "node:test";
import assert from "node:assert/strict";
import { checkPublicReadiness, uptimeTransition } from "./external-uptime.mjs";

test("a static sign-in/SPA page cannot pass backend readiness", async () => {
  const result = await checkPublicReadiness(
    "https://example.com/health/public",
    {
      fetch: async () =>
        new Response("<html>Sign in</html>", {
          headers: { "content-type": "text/html" },
        }),
    },
  );
  assert.equal(result.ok, false);
});
test("valid backend readiness succeeds, 503 and oversized JSON fail", async () => {
  for (const [response, expected] of [
    [
      new Response('{"status":"ready"}', {
        headers: { "content-type": "application/json" },
      }),
      true,
    ],
    [new Response('{"status":"not_ready"}', { status: 503 }), false],
    [
      new Response(
        JSON.stringify({ status: "ready", padding: "x".repeat(5000) }),
        { headers: { "content-type": "application/json" } },
      ),
      false,
    ],
  ]) {
    const result = await checkPublicReadiness(
      "https://example.com/health/public",
      { fetch: async () => response },
    );
    assert.equal(result.ok, expected);
  }
});
test("three failures alert, transient failure does not, recovery clears", () => {
  const failure = { ok: false, durationMs: 5 };
  const first = uptimeTransition(undefined, failure);
  assert.equal(first.report.ok, true);
  const second = uptimeTransition(first.state, failure);
  assert.equal(second.report.ok, true);
  const third = uptimeTransition(second.state, failure);
  assert.equal(third.report.ok, false);
  const recovery = uptimeTransition(third.state, { ok: true, durationMs: 5 });
  assert.equal(recovery.report.ok, true);
  assert.equal(recovery.state.failures, 0);
});
test("network error text and credentials never become report data", async () => {
  const result = await checkPublicReadiness(
    "https://example.com/health/public",
    {
      fetch: async () => {
        throw new Error("secret customer prompt");
      },
    },
  );
  assert.equal(JSON.stringify(result).includes("secret"), false);
  await assert.rejects(
    checkPublicReadiness("https://secret@example.com/health/public"),
  );
  await assert.rejects(
    checkPublicReadiness("https://example.com/?token=secret"),
  );
});
