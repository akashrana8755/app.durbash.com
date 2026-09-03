const sensitiveKeyPattern =
  /authorization|cookie|token|secret|password|api[-_]?key|database[-_]?url|prompt|message[-_]?text|tool[-_]?arguments|tool[-_]?result/i;

export const REDACTED = "[REDACTED]";

export function redact(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(redact);
  }

  if (value instanceof Error) {
    return {
      name: value.name,
      message: REDACTED,
    };
  }

  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [
        key,
        sensitiveKeyPattern.test(key) ? REDACTED : redact(nested),
      ]),
    );
  }

  return value;
}

export function containsCanary(value: unknown, canary: string): boolean {
  return JSON.stringify(value).includes(canary);
}
