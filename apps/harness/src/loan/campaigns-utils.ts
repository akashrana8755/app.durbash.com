import type { Contact } from "./types";

export interface AudienceImport {
  contacts: Contact[];
  eligibleIds: string[];
  total: number;
  duplicates: number;
  excludedConsent: number;
  invalid: number;
  matched: number;
}

export function normalizeIndianPhone(value: string): string | null {
  let digits = value.replace(/[\s()+.-]/g, "");
  if (digits.length === 13 && digits.startsWith("091"))
    digits = digits.slice(1);
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  return /^[6-9]\d{9}$/.test(digits) ? `+91${digits}` : null;
}

function parseCSV(source: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const input = source.replace(/^\uFEFF/, "");
  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (char === '"') {
      if (quoted && input[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = !quoted;
    } else if (char === "," && !quoted) {
      row.push(field.trim());
      field = "";
    } else if ((char === "\n" || char === "\r") && !quoted) {
      if (char === "\r" && input[i + 1] === "\n") i++;
      row.push(field.trim());
      if (row.some(Boolean)) rows.push(row);
      row = [];
      field = "";
    } else field += char;
  }
  if (quoted)
    throw new Error(
      "The CSV has an unclosed quoted field. Please check the file and try again.",
    );
  row.push(field.trim());
  if (row.some(Boolean)) rows.push(row);
  return rows;
}

export function importCampaignAudience(
  source: string,
  existing: Contact[],
  owner: string,
  idFactory: () => string,
): AudienceImport {
  const rows = parseCSV(source);
  const headers = (rows.shift() ?? []).map((header) =>
    header.toLowerCase().replace(/[\s_-]/g, ""),
  );
  const column = (names: string[]) =>
    headers.findIndex((header) => names.includes(header));
  const nameCol = column(["name", "fullname", "customername"]);
  const phoneCol = column(["phone", "phonenumber", "mobile", "mobilenumber"]);
  const consentCol = column(["consent", "whatsappconsent", "optin"]);
  const cityCol = column(["city"]);
  const languageCol = column(["language"]);
  if (nameCol < 0 || phoneCol < 0 || consentCol < 0)
    throw new Error(
      "Include name, phone and consent columns. Only explicit consent values (opted in, yes, true or 1) are eligible.",
    );
  if (rows.length > 2000)
    throw new Error(
      "This demo supports up to 2,000 rows per import. Please upload a smaller CSV.",
    );
  const byPhone = new Map(
    existing.map((contact) => [normalizeIndianPhone(contact.phone), contact]),
  );
  const seen = new Set<string>();
  const result: AudienceImport = {
    contacts: [],
    eligibleIds: [],
    total: rows.length,
    duplicates: 0,
    excludedConsent: 0,
    invalid: 0,
    matched: 0,
  };
  for (const row of rows) {
    const phone = normalizeIndianPhone(row[phoneCol] ?? "");
    const name = row[nameCol]?.trim();
    if (!phone || !name) {
      result.invalid++;
      continue;
    }
    if (seen.has(phone)) {
      result.duplicates++;
      continue;
    }
    seen.add(phone);
    const matched = byPhone.get(phone);
    const consent = (row[consentCol] ?? "").toLowerCase().trim();
    if (
      !["opted in", "opted-in", "optedin", "yes", "true", "1"].includes(
        consent,
      ) ||
      (matched && matched.consent !== "Opted in")
    ) {
      result.excludedConsent++;
      continue;
    }
    if (matched) {
      result.matched++;
      result.eligibleIds.push(matched.id);
      continue;
    }
    const contact: Contact = {
      id: idFactory(),
      name,
      phone,
      city: row[cityCol] || "Not specified",
      language: row[languageCol] || "English",
      group: "Campaign import",
      consent: "Opted in",
      owner,
    };
    result.contacts.push(contact);
    result.eligibleIds.push(contact.id);
  }
  return result;
}
