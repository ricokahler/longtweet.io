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

  /** Counts `work` as in flight until it settles; returns its result. */
  async track<T>(work: () => T | Promise<T>): Promise<T> {
    this.#active += 1;
    try {
      return await work();
    } finally {
      this.#active -= 1;
      if (this.#active === 0) for (const resolve of this.#waiters.splice(0)) resolve();
    }
  }

  /** Resolves once nothing is in flight. */
  idle(): Promise<void> {
    if (this.#active === 0) return Promise.resolve();
    return new Promise((resolve) => this.#waiters.push(resolve));
  }
}

/**
 * The app's fetch, counting each request as in flight from the moment it
 * arrives until the app has produced its response: the work a request does
 * finishes even when its client went away, and it is counted until then.
 */
export function trackFetch<A extends unknown[]>(
  fetch: (...args: A) => Response | Promise<Response>,
  drain: Drain,
): (...args: A) => Promise<Response> {
  return (...args: A) => drain.track(() => fetch(...args));
}

export interface ShutdownSteps {
  /** Stop accepting requests and starting scheduled work. */
  stopNewWork: () => void | Promise<void>;
  drain: Drain;
  /** Whatever is left to close (dev tooling), after the work drained. */
  closeRest?: () => void | Promise<void>;
  /** Releases the data directory lock. Runs last. */
  release: () => void;
  /**
   * Ends the process. On the paths that give up waiting, the lock is left
   * to the process's exit handler, which releases it after the last line of
   * JavaScript has run.
   */
  exit: (code: number) => void;
  /** How long to wait for work in flight before giving up (and exiting with 1). */
  drainTimeoutMs?: number;
  log?: (message: string) => void;
}

export const DEFAULT_DRAIN_TIMEOUT_MS = 120_000;

/**
 * Returns the signal handler. The first signal shuts down in order; a
 * second one while draining, or work that is still in flight after the
 * timeout, ends the process at once with exit code 1.
 */
export function createShutdown(steps: ShutdownSteps): () => Promise<void> {
  let started = false;
  let finished = false;
  const giveUp = (why: string) => {
    if (finished) return;
    finished = true;
    steps.log?.(`${why} ${steps.drain.active} request(s) or job(s) still running; exiting.`);
    steps.exit(1);
  };
  return async () => {
    if (started) {
      giveUp('Stopping at once:');
      return;
    }
    started = true;
    await steps.stopNewWork();
    if (steps.drain.active > 0) {
      steps.log?.(`Waiting for ${steps.drain.active} request(s) or job(s) to finish...`);
    }
    const timeoutMs = steps.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
    });
    const outcome = await Promise.race([steps.drain.idle().then(() => 'idle' as const), timedOut]);
    clearTimeout(timer);
    if (outcome === 'timeout') {
      giveUp(`Gave up waiting after ${timeoutMs} ms:`);
      return;
    }
    if (finished) return;
    try {
      await steps.closeRest?.();
    } finally {
      steps.release();
    }
    finished = true;
    steps.exit(0);
  };
}
