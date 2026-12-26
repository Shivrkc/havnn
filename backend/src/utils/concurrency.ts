export const DEFAULT_DOCKER_CLEANUP_CONCURRENCY = 4;

export interface ConcurrencyLimiter {
  run<T>(fn: () => Promise<T>): Promise<T>;
  getActiveCount(): number;
}

/**
 * Creates a shared semaphore limiting concurrent async executions across callers.
 */
export function createConcurrencyLimiter(limit: number): ConcurrencyLimiter {
  const maxConcurrent = Math.max(1, Math.floor(limit) || 1);
  let active = 0;
  const waiters: Array<() => void> = [];

  const acquire = (): Promise<void> => {
    if (active < maxConcurrent) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      waiters.push(() => {
        active += 1;
        resolve();
      });
    });
  };

  const release = () => {
    active = Math.max(0, active - 1);
    const next = waiters.shift();
    if (next) {
      next();
    }
  };

  return {
    async run<T>(fn: () => Promise<T>): Promise<T> {
      await acquire();
      try {
        return await fn();
      } finally {
        release();
      }
    },
    getActiveCount(): number {
      return active;
    },
  };
}

/**
 * Shared global limiter so concurrent project deletions and reconciler cleanups
 * share one bounded pool of 4 concurrent Docker cleanup operations.
 */
export const dockerCleanupLimiter = createConcurrencyLimiter(DEFAULT_DOCKER_CLEANUP_CONCURRENCY);

/**
 * Runs an async task over `items` with a bounded worker pool so at most `limit`
 * tasks execute concurrently (optionally sharing a global limiter).
 * Individual rejections are captured per item without aborting remaining tasks.
 */
export async function runWithConcurrencyLimit<T, R = void>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
  sharedLimiter?: ConcurrencyLimiter
): Promise<Array<PromiseSettledResult<R>>> {
  if (items.length === 0) {
    return [];
  }

  const boundedLimit = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let nextIndex = 0;

  const executeItem = (item: T, index: number) =>
    sharedLimiter ? sharedLimiter.run(() => worker(item, index)) : worker(item, index);

  const runWorker = async () => {
    while (true) {
      const current = nextIndex++;
      if (current >= items.length) {
        return;
      }
      try {
        const value = await executeItem(items[current], current);
        results[current] = { status: "fulfilled", value };
      } catch (reason) {
        results[current] = { status: "rejected", reason };
      }
    }
  };

  await Promise.all(Array.from({ length: boundedLimit }, () => runWorker()));
  return results;
}
