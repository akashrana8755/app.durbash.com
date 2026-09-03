import { CANARY_PATTERN } from "./canary.js";

export type CanonicalPrimitive = null | boolean | number | string;
export type CanonicalValue =
  CanonicalPrimitive | CanonicalValue[] | { [key: string]: CanonicalValue };

export interface CanonicalNormalizerOptions {
  redactSensitive?: boolean;
  redactCanaries?: boolean;
  sensitiveKeyPattern?: RegExp;
  redactionText?: string;
  canaryRedactionText?: string;
  normalizeIds?: boolean;
  normalizeTimestamps?: boolean;
  dropKeys?: readonly string[];
}

const DEFAULT_SENSITIVE_KEY_PATTERN =
  /(?:authorization|cookie|password|passwd|secret|api[-_]?key|access[-_]?token|refresh[-_]?token|private[-_]?key|client[-_]?secret)/i;
const UUID_PATTERN =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi;
const ISO_TIMESTAMP_PATTERN =
  /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z\b/g;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;

export class CanonicalizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CanonicalizationError";
  }
}

function sortByCanonical(left: CanonicalValue, right: CanonicalValue): number {
  return JSON.stringify(left).localeCompare(JSON.stringify(right));
}

export function normalizeCanonical(
  value: unknown,
  options: CanonicalNormalizerOptions = {},
): CanonicalValue {
  const redactSensitive = options.redactSensitive ?? true;
  const redactCanaries = options.redactCanaries ?? true;
  const sensitiveKeyPattern =
    options.sensitiveKeyPattern ?? DEFAULT_SENSITIVE_KEY_PATTERN;
  const redactionText = options.redactionText ?? "[REDACTED]";
  const canaryRedactionText =
    options.canaryRedactionText ?? "[REDACTED_CANARY]";
  const dropped = new Set(options.dropKeys ?? []);
  const seen = new WeakSet<object>();
  const uuidMap = new Map<string, string>();

  const normalizeString = (input: string): string => {
    let result = redactCanaries
      ? input.replace(CANARY_PATTERN, canaryRedactionText)
      : input;
    if (redactSensitive)
      result = result.replace(BEARER_PATTERN, `Bearer ${redactionText}`);
    if (options.normalizeIds) {
      result = result.replace(UUID_PATTERN, (match) => {
        const key = match.toLowerCase();
        const existing = uuidMap.get(key);
        if (existing !== undefined) return existing;
        const replacement = `<uuid:${uuidMap.size + 1}>`;
        uuidMap.set(key, replacement);
        return replacement;
      });
    }
    if (options.normalizeTimestamps)
      result = result.replace(ISO_TIMESTAMP_PATTERN, "<timestamp>");
    return result;
  };

  const visit = (
    current: unknown,
    path: string,
  ): CanonicalValue | undefined => {
    if (
      current === undefined ||
      typeof current === "function" ||
      typeof current === "symbol"
    )
      return undefined;
    if (
      current === null ||
      typeof current === "boolean" ||
      typeof current === "string"
    ) {
      return typeof current === "string" ? normalizeString(current) : current;
    }
    if (typeof current === "number") {
      if (Number.isNaN(current)) return "<NaN>";
      if (current === Number.POSITIVE_INFINITY) return "<Infinity>";
      if (current === Number.NEGATIVE_INFINITY) return "<-Infinity>";
      return Object.is(current, -0) ? 0 : current;
    }
    if (typeof current === "bigint") return current.toString();
    if (current instanceof Date) {
      if (!Number.isFinite(current.getTime()))
        throw new CanonicalizationError(`Invalid Date at ${path || "/"}`);
      return options.normalizeTimestamps
        ? "<timestamp>"
        : current.toISOString();
    }
    if (current instanceof RegExp) return current.toString();
    if (current instanceof Uint8Array) {
      return [...current]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
    }
    if (current instanceof Error) {
      const result: Record<string, CanonicalValue> = {
        message: normalizeString(current.message),
        name: current.name,
      };
      const cause = visit(current.cause, `${path}/cause`);
      if (cause !== undefined) result["cause"] = cause;
      return result;
    }
    if (seen.has(current))
      throw new CanonicalizationError(`Circular reference at ${path || "/"}`);
    seen.add(current);
    try {
      if (Array.isArray(current)) {
        return current.map(
          (item, index) => visit(item, `${path}/${index}`) ?? null,
        );
      }
      if (current instanceof Set) {
        return [...current]
          .map((item, index) => visit(item, `${path}/${index}`) ?? null)
          .sort(sortByCanonical);
      }
      if (current instanceof Map) {
        const entries = [...current.entries()].map(
          ([key, item], index) =>
            [
              visit(key, `${path}/${index}/0`) ?? null,
              visit(item, `${path}/${index}/1`) ?? null,
            ] satisfies CanonicalValue[],
        );
        return entries.sort((left, right) => sortByCanonical(left, right));
      }
      const object = current as Record<string, unknown>;
      const result: Record<string, CanonicalValue> = {};
      for (const key of Object.keys(object).sort()) {
        if (dropped.has(key)) continue;
        if (redactSensitive && sensitiveKeyPattern.test(key)) {
          sensitiveKeyPattern.lastIndex = 0;
          result[key] = redactionText;
          continue;
        }
        sensitiveKeyPattern.lastIndex = 0;
        const normalized = visit(object[key], `${path}/${key}`);
        if (normalized !== undefined) result[key] = normalized;
      }
      return result;
    } finally {
      seen.delete(current);
    }
  };

  return visit(value, "") ?? null;
}

export function canonicalStringify(
  value: unknown,
  options: CanonicalNormalizerOptions = {},
  space = 0,
): string {
  return JSON.stringify(normalizeCanonical(value, options), null, space);
}

export const canonicalize = normalizeCanonical;
export const stableStringify = canonicalStringify;
