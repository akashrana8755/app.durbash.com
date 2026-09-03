/** Canonical property-reference grammar shared by context, evidence, and tools. */
export const PROPERTY_REFERENCE_PATTERN_SOURCE = String.raw`[A-Z]{2,8}-[0-9]{1,10}`;

export const PROPERTY_REFERENCE_JSON_SCHEMA_PATTERN = `^${PROPERTY_REFERENCE_PATTERN_SOURCE}$`;

const COMPLETE_PROPERTY_REFERENCE = new RegExp(
  PROPERTY_REFERENCE_JSON_SCHEMA_PATTERN,
  "u",
);

export function isPropertyReference(value: string): boolean {
  return COMPLETE_PROPERTY_REFERENCE.test(value);
}
