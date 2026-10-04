/** A bounded, continuously replenished worker. Database claims own durability;
 * this class only limits work inside one process and drains it on shutdown. */
export class LoanJobWorker {
  private readonly runs = new Set<Promise<void>>();
  private timer?: ReturnType<typeof setInterval>;
  private stopping = false;
  private completed = 0;
  private errors = 0;
  constructor(
    private readonly options: {
      concurrency: number;
      pollMs: number;
      runOne: () => Promise<boolean>;
      onError?: () => void;
    },
  ) {
    if (
      !Number.isInteger(options.concurrency) ||
      options.concurrency < 1 ||
      options.concurrency > 32 ||
      !Number.isInteger(options.pollMs) ||
      options.pollMs < 100
    )
      throw new Error("Invalid loan worker configuration");
  }
  start(): void {
    if (this.timer || this.stopping) return;
    this.timer = setInterval(() => this.wake(), this.options.pollMs);
    this.timer.unref();
    this.wake();
  }
  wake(): void {
    if (this.stopping) return;
    while (this.runs.size < this.options.concurrency) {
      const run = Promise.resolve()
        .then(async () => {
          try {
            while (!this.stopping && (await this.options.runOne()))
              this.completed++;
          } catch {
            this.errors++;
            try {
              this.options.onError?.();
            } catch {
              // An observer failure must not turn an isolated job failure into an
              // unhandled rejection or prevent the next polling recovery.
            }
          }
        })
        .finally(() => this.runs.delete(run));
      this.runs.add(run);
    }
  }
  snapshot() {
    return {
      concurrency: this.options.concurrency,
      active: this.runs.size,
      completed: this.completed,
      errors: this.errors,
    };
  }
  async close(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    await Promise.allSettled([...this.runs]);
  }
}
