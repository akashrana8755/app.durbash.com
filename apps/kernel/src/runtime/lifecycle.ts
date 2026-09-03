export type RuntimeLifecycleState =
  "STARTING" | "READY" | "DRAINING" | "STOPPED" | "FAILED";

export interface RuntimeReadiness {
  readonly state: RuntimeLifecycleState;
  readonly live: boolean;
  readonly ready: boolean;
  readonly acceptingRequests: boolean;
}

const allowedTransitions: Readonly<
  Record<RuntimeLifecycleState, readonly RuntimeLifecycleState[]>
> = {
  STARTING: ["READY", "FAILED"],
  READY: ["DRAINING", "FAILED"],
  DRAINING: ["STOPPED", "FAILED"],
  STOPPED: [],
  FAILED: [],
};

export class RuntimeLifecycleTransitionError extends Error {
  readonly from: RuntimeLifecycleState;
  readonly to: RuntimeLifecycleState;

  constructor(from: RuntimeLifecycleState, to: RuntimeLifecycleState) {
    super(`Invalid runtime lifecycle transition: ${from} -> ${to}`);
    this.name = "RuntimeLifecycleTransitionError";
    this.from = from;
    this.to = to;
  }
}

/**
 * Process-local lifecycle gate used to remove an instance from readiness before
 * its HTTP server and workers begin draining.
 */
export class RuntimeLifecycle {
  #state: RuntimeLifecycleState = "STARTING";

  get state(): RuntimeLifecycleState {
    return this.#state;
  }

  readiness(): RuntimeReadiness {
    const live =
      this.#state === "STARTING" ||
      this.#state === "READY" ||
      this.#state === "DRAINING";
    const ready = this.#state === "READY";

    return {
      state: this.#state,
      live,
      ready,
      acceptingRequests: ready,
    };
  }

  markReady(): RuntimeReadiness {
    this.#transitionTo("READY");
    return this.readiness();
  }

  beginDrain(): RuntimeReadiness {
    this.#transitionTo("DRAINING");
    return this.readiness();
  }

  markStopped(): RuntimeReadiness {
    this.#transitionTo("STOPPED");
    return this.readiness();
  }

  markFailed(): RuntimeReadiness {
    this.#transitionTo("FAILED");
    return this.readiness();
  }

  #transitionTo(next: RuntimeLifecycleState): void {
    if (next === this.#state) {
      return;
    }

    if (!allowedTransitions[this.#state].includes(next)) {
      throw new RuntimeLifecycleTransitionError(this.#state, next);
    }

    this.#state = next;
  }
}
