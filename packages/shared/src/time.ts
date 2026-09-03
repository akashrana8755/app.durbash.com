export interface Clock {
  now(): Date;
}

export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
}

export interface RandomSource {
  next(): number;
}

export class SystemRandomSource implements RandomSource {
  next(): number {
    return Math.random();
  }
}
