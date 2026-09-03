export const CANARY_PREFIX = "__DURBASH_CANARY_";
export const CANARY_PATTERN = /__DURBASH_CANARY_[A-Za-z0-9._-]+_[0-9]{4}__/g;

export interface CanaryLeak {
  path: string;
  token: string;
}

function safeLabel(label: string): string {
  const result = label
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return result || "value";
}

export function createCanary(label = "value", sequence = 1): string {
  if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence > 9999) {
    throw new RangeError(
      "Canary sequence must be an integer from 0 through 9999",
    );
  }
  return `${CANARY_PREFIX}${safeLabel(label)}_${String(sequence).padStart(4, "0")}__`;
}

export function containsCanary(value: string): boolean {
  CANARY_PATTERN.lastIndex = 0;
  return CANARY_PATTERN.test(value);
}

function pointerSegment(value: string): string {
  return value.replace(/~/g, "~0").replace(/\//g, "~1");
}

export function collectCanaryLeaks(
  value: unknown,
  knownTokens: readonly string[] = [],
): CanaryLeak[] {
  const leaks: CanaryLeak[] = [];
  const seen = new WeakSet<object>();

  const visit = (current: unknown, path: string): void => {
    if (typeof current === "string") {
      const tokens = new Set(
        knownTokens.filter((token) => current.includes(token)),
      );
      CANARY_PATTERN.lastIndex = 0;
      for (const match of current.matchAll(CANARY_PATTERN))
        tokens.add(match[0]);
      for (const token of tokens) leaks.push({ path, token });
      return;
    }
    if (current === null || typeof current !== "object") return;
    if (seen.has(current)) return;
    seen.add(current);
    if (Array.isArray(current)) {
      current.forEach((item, index) => visit(item, `${path}/${index}`));
      return;
    }
    for (const [key, child] of Object.entries(current)) {
      visit(child, `${path}/${pointerSegment(key)}`);
    }
  };

  visit(value, "");
  return leaks.sort(
    (left, right) =>
      left.path.localeCompare(right.path) ||
      left.token.localeCompare(right.token),
  );
}

export function assertNoCanaryLeaks(
  value: unknown,
  knownTokens: readonly string[] = [],
): void {
  const leaks = collectCanaryLeaks(value, knownTokens);
  if (leaks.length > 0) {
    throw new Error(
      `Canary leak detected at ${leaks.map((leak) => leak.path || "/").join(", ")}`,
    );
  }
}

export class CanaryRegistry {
  readonly #tokens: string[] = [];
  readonly #namespace: string;

  constructor(namespace = "test") {
    this.#namespace = safeLabel(namespace);
  }

  issue(label = "value"): string {
    const token = createCanary(
      `${this.#namespace}.${safeLabel(label)}`,
      this.#tokens.length + 1,
    );
    this.#tokens.push(token);
    return token;
  }

  get tokens(): readonly string[] {
    return [...this.#tokens];
  }

  findLeaks(value: unknown): CanaryLeak[] {
    return collectCanaryLeaks(value, this.#tokens);
  }

  assertNoLeaks(value: unknown): void {
    assertNoCanaryLeaks(value, this.#tokens);
  }
}
