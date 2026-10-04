import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadTestConfig } from "../testing/test-environment.js";
import { listenForLoanWork } from "./postgres-loan-queue-notifications.js";

const config = loadTestConfig();
const writer = new pg.Client({
  connectionString: config.database.migrationUrl!,
});

describe("PostgreSQL loan queue wake hints", () => {
  beforeAll(() => writer.connect());
  afterAll(() => writer.end());

  it("wakes only the matching workspace and ignores other notification channels", async () => {
    const first = randomUUID(),
      second = randomUUID();
    const wakeFirst = vi.fn(),
      wakeSecond = vi.fn(),
      errors = vi.fn();
    const closeFirst = await listenForLoanWork(
      config.database.url,
      first,
      wakeFirst,
      errors,
    );
    const closeSecond = await listenForLoanWork(
      config.database.url,
      second,
      wakeSecond,
      errors,
    );
    try {
      await writer.query("SELECT pg_notify('irrelevant_channel',$1)", [first]);
      await writer.query("SELECT pg_notify('loan_inbound_ready',$1)", [
        randomUUID(),
      ]);
      await writer.query("SELECT pg_notify('loan_inbound_ready',$1)", [second]);
      await writer.query("SELECT pg_notify('loan_inbound_ready',$1)", [first]);
      await vi.waitFor(() => {
        expect(wakeFirst).toHaveBeenCalledTimes(1);
        expect(wakeSecond).toHaveBeenCalledTimes(1);
      });
      expect(errors).not.toHaveBeenCalled();
      await closeFirst();
      await writer.query("SELECT pg_notify('loan_inbound_ready',$1)", [first]);
      await writer.query("SELECT pg_notify('loan_inbound_ready',$1)", [second]);
      await vi.waitFor(() => expect(wakeSecond).toHaveBeenCalledTimes(2));
      expect(wakeFirst).toHaveBeenCalledTimes(1);
    } finally {
      await closeFirst();
      await closeSecond();
    }
  });
});
