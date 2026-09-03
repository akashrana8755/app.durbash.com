export type RandomSeed = number | string;

export interface RandomSource {
  next(): number;
}

function fnv1a(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function normalizeSeed(seed: RandomSeed): number {
  if (typeof seed === "string") {
    return fnv1a(seed) || 0x6d2b79f5;
  }
  if (!Number.isSafeInteger(seed)) {
    throw new RangeError("Random seed must be a safe integer or string");
  }
  return seed >>> 0 || 0x6d2b79f5;
}

/** A small xorshift32 source whose sequence is stable across JS runtimes. */
export class SeededRandomSource implements RandomSource {
  readonly initialSeed: RandomSeed;
  #state: number;

  constructor(seed: RandomSeed = 1) {
    this.initialSeed = seed;
    this.#state = normalizeSeed(seed);
  }

  next(): number {
    let state = this.#state;
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    this.#state = state >>> 0;
    return this.#state / 0x1_0000_0000;
  }

  random(): number {
    return this.next();
  }

  nextInt(minInclusive: number, maxExclusive: number): number {
    if (
      !Number.isSafeInteger(minInclusive) ||
      !Number.isSafeInteger(maxExclusive) ||
      maxExclusive <= minInclusive
    ) {
      throw new RangeError(
        "nextInt requires safe integer bounds with maxExclusive > minInclusive",
      );
    }
    return (
      minInclusive + Math.floor(this.next() * (maxExclusive - minInclusive))
    );
  }

  nextBoolean(probability = 0.5): boolean {
    if (!Number.isFinite(probability) || probability < 0 || probability > 1) {
      throw new RangeError("Probability must be between 0 and 1");
    }
    return this.next() < probability;
  }

  pick<T>(values: readonly T[]): T {
    if (values.length === 0) {
      throw new RangeError("Cannot pick from an empty collection");
    }
    return values[this.nextInt(0, values.length)] as T;
  }

  shuffle<T>(values: readonly T[]): T[] {
    const result = [...values];
    for (let index = result.length - 1; index > 0; index -= 1) {
      const swapWith = this.nextInt(0, index + 1);
      [result[index], result[swapWith]] = [
        result[swapWith] as T,
        result[index] as T,
      ];
    }
    return result;
  }

  reset(): void {
    this.#state = normalizeSeed(this.initialSeed);
  }
}
