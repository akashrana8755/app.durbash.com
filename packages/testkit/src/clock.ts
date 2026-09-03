export type ClockInstant = Date | number | string;

export interface Clock {
  now(): Date;
}

const DEFAULT_INSTANT = "2000-01-01T00:00:00.000Z";

function epochMilliseconds(value: ClockInstant): number {
  const result =
    value instanceof Date
      ? value.getTime()
      : typeof value === "number"
        ? value
        : Date.parse(value);
  if (!Number.isFinite(result)) {
    throw new RangeError(`Invalid clock instant: ${String(value)}`);
  }
  return result;
}

export class FakeClock implements Clock {
  #epochMilliseconds: number;

  constructor(initial: ClockInstant = DEFAULT_INSTANT) {
    this.#epochMilliseconds = epochMilliseconds(initial);
  }

  now(): Date {
    return new Date(this.#epochMilliseconds);
  }

  nowMs(): number {
    return this.#epochMilliseconds;
  }

  nowIso(): string {
    return this.now().toISOString();
  }

  set(instant: ClockInstant): Date {
    this.#epochMilliseconds = epochMilliseconds(instant);
    return this.now();
  }

  advanceBy(milliseconds: number): Date {
    if (!Number.isFinite(milliseconds) || milliseconds < 0) {
      throw new RangeError(
        "FakeClock can only advance by a finite, non-negative duration",
      );
    }
    this.#epochMilliseconds += milliseconds;
    return this.now();
  }

  advanceTo(instant: ClockInstant): Date {
    const target = epochMilliseconds(instant);
    if (target < this.#epochMilliseconds) {
      throw new RangeError("FakeClock cannot advance backwards");
    }
    this.#epochMilliseconds = target;
    return this.now();
  }

  tick(milliseconds = 1): Date {
    return this.advanceBy(milliseconds);
  }

  async sleep(milliseconds: number): Promise<void> {
    this.advanceBy(milliseconds);
  }
}
