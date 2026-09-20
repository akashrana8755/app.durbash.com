import { describe, expect, it } from "vitest";
import {
  importCampaignAudience,
  normalizeIndianPhone,
} from "./campaigns-utils";
import type { Contact } from "./types";

const existing: Contact[] = [
  {
    id: "allowed",
    name: "Anita",
    phone: "+91 98765 43210",
    city: "Pune",
    language: "English",
    group: "Customers",
    owner: "Priya",
    consent: "Opted in",
  },
  {
    id: "blocked",
    name: "Ravi",
    phone: "+919876543211",
    city: "Pune",
    language: "Hindi",
    group: "Customers",
    owner: "Priya",
    consent: "Opted out",
  },
];

describe("campaign audience imports", () => {
  it("normalizes Indian mobile formats and rejects invalid numbers", () => {
    expect(normalizeIndianPhone("(098765) 43210")).toBe("+919876543210");
    expect(normalizeIndianPhone("+91-98765-43210")).toBe("+919876543210");
    expect(normalizeIndianPhone("+1 987 654 3210")).toBeNull();
    expect(normalizeIndianPhone("1234567890")).toBeNull();
  });
  it("deduplicates imports, matches CRM records and respects existing opt-outs", () => {
    const result = importCampaignAudience(
      "name,phone,consent\nAnita,9876543210,yes\nDuplicate,+919876543210,yes\nRavi,9876543211,yes\nNew,9876543212,yes\nNo consent,9876543213,\nBad,12345,yes",
      existing,
      "Priya",
      () => "new-contact",
    );
    expect(result).toMatchObject({
      total: 6,
      duplicates: 1,
      matched: 1,
      invalid: 1,
      excludedConsent: 2,
      eligibleIds: ["allowed", "new-contact"],
    });
    expect(result.contacts).toHaveLength(1);
  });
  it("handles quoted commas, BOM and CRLF", () => {
    const result = importCampaignAudience(
      '\uFEFFname,phone,consent,city\r\n"Anita, S",9876543212,opted in,"Pune, Maharashtra"',
      [],
      "Priya",
      () => "new",
    );
    expect(result.contacts[0]?.name).toBe("Anita, S");
    expect(result.contacts[0]?.city).toBe("Pune, Maharashtra");
  });
  it("requires a consent column and rejects malformed quotes", () => {
    expect(() =>
      importCampaignAudience(
        "name,phone\nNew,9876543212",
        [],
        "Priya",
        () => "new",
      ),
    ).toThrow("consent columns");
    expect(() =>
      importCampaignAudience(
        'name,phone,consent\n"New,9876543212,yes',
        [],
        "Priya",
        () => "new",
      ),
    ).toThrow("unclosed");
  });
  it("never promotes unknown CRM consent from an import", () => {
    const result = importCampaignAudience(
      "name,phone,consent\nAnita,9876543210,yes",
      [{ ...existing[0]!, consent: "Unknown" }],
      "Priya",
      () => "new",
    );
    expect(result.eligibleIds).toEqual([]);
    expect(result.excludedConsent).toBe(1);
  });
});
