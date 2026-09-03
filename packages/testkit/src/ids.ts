const MAX_SEQUENCE = 0xffff_ffff_ffffn;

function toSequence(value: number | bigint): bigint {
  if (
    typeof value === "number" &&
    (!Number.isSafeInteger(value) || value < 0)
  ) {
    throw new RangeError("ID sequence must be a non-negative safe integer");
  }
  const result = BigInt(value);
  if (result < 0n || result > MAX_SEQUENCE) {
    throw new RangeError(
      `ID sequence must be between 0 and ${MAX_SEQUENCE.toString()}`,
    );
  }
  return result;
}

export interface IdGenerator {
  nextId(): string;
}

/**
 * Produces valid UUID-shaped identifiers with stable version/variant bits.
 * The final 48 bits are a monotonically increasing sequence.
 */
export class SequenceIdGenerator implements IdGenerator {
  #nextSequence: bigint;

  constructor(startAt: number | bigint = 1) {
    this.#nextSequence = toSequence(startAt);
  }

  nextId(): string {
    if (this.#nextSequence > MAX_SEQUENCE) {
      throw new RangeError("SequenceIdGenerator exhausted its 48-bit sequence");
    }
    const suffix = this.#nextSequence.toString(16).padStart(12, "0");
    this.#nextSequence += 1n;
    return `00000000-0000-7000-8000-${suffix}`;
  }

  next(): string {
    return this.nextId();
  }

  generate(): string {
    return this.nextId();
  }

  peek(): string {
    const current = this.#nextSequence;
    const result = this.nextId();
    this.#nextSequence = current;
    return result;
  }

  reset(startAt: number | bigint = 1): void {
    this.#nextSequence = toSequence(startAt);
  }
}
