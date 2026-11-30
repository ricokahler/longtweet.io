// Graceful shutdown for the local server: stop taking new work, let the work
// in flight finish, close what is left, and release the data directory lock
// last, so a tool waiting for the lock never runs while the server still
// writes.

/** Counts work in flight and says when there is none. */
export class Drain {
  #active = 0;
  #waiters: Array<() => void> = [];

  get active(): number {
    return this.#active;
  }

  /** Counts `work` as in flight until it settles; returns it unchanged. */
  track<T>(work: Promise<T>): Promise<T> {
    this.#active += 1;
    const done = () => {
      this.#active -= 1;
      if (this.#active === 0) for (const resolve of this.#waiters.splice(0)) resolve();
    };
    work.then(done, done);
    return work;
  }

  /** Resolves once nothing is in flight. */
  idle(): Promise<void> {
    if (this.#active === 0) return Promise.resolve();
    return new Promise((resolve) => this.#waiters.push(resolve));
  }
}

export interface ShutdownSteps {
  /** Stop accepting requests and starting scheduled work. */
  stopNewWork: () => void | Promise<void>;
  drain: Drain;
  /** Whatever is left to close (dev tooling), after the work drained. */
  closeRest?: () => void | Promise<void>;
  /** Releases the data directory lock. Runs last. */
  release: () => void;
  exit: (code: number) => void;
  log?: (message: string) => void;
}

/**
 * Returns the signal handler. The first signal shuts down in order; a
 * second one while draining gives up waiting (the lock is still released
 * before exiting).
 */
export function createShutdown(steps: ShutdownSteps): () => Promise<void> {
  let started = false;
  return async () => {
    if (started) {
      steps.log?.('Stopping now, without waiting for work in flight.');
      steps.release();
      steps.exit(1);
      return;
    }
    started = true;
    await steps.stopNewWork();
    if (steps.drain.active > 0) {
      steps.log?.(`Waiting for ${steps.drain.active} request(s) and job(s) to finish...`);
    }
    await steps.drain.idle();
    try {
      await steps.closeRest?.();
    } finally {
      steps.release();
    }
    steps.exit(0);
  };
}
