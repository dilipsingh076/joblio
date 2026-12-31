/**
 * Tiny shared semaphore for global concurrency limits in hosted mode.
 *
 * In local mode (`HOSTED` unset) every default limit is large enough not to
 * constrain single-user runs. In hosted mode (`HOSTED=1`) limits prevent one
 * user's long batch or reply scan from starving other users.
 */

export class Semaphore {
  private activeCount = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly maxOrGetter: number | (() => number)) {}

  get limit(): number {
    const raw = typeof this.maxOrGetter === "function" ? this.maxOrGetter() : this.maxOrGetter;
    return Number.isInteger(raw) && raw >= 1 ? raw : 1;
  }

  get active(): number {
    return this.activeCount;
  }

  get waiting(): number {
    return this.waiters.length;
  }

  acquire(): Promise<() => void> {
    return new Promise((resolve) => {
      const grant = () => {
        this.activeCount++;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          this.activeCount--;
          this.drain();
        });
      };

      if (this.activeCount < this.limit) {
        grant();
      } else {
        this.waiters.push(grant);
      }
    });
  }

  private drain(): void {
    while (this.activeCount < this.limit && this.waiters.length > 0) {
      const next = this.waiters.shift()!;
      next();
    }
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    const release = await this.acquire();
    try {
      return await task();
    } finally {
      release();
    }
  }
}

const LOCAL_UNBOUNDED = 100;

function readPositiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : fallback;
}

export function maxConcurrentBatches(env: NodeJS.ProcessEnv = process.env): number {
  return env.HOSTED === "1" ? readPositiveInt(env, "MAX_CONCURRENT_BATCHES", 2) : LOCAL_UNBOUNDED;
}

export function maxConcurrentSends(env: NodeJS.ProcessEnv = process.env): number {
  return env.HOSTED === "1" ? readPositiveInt(env, "MAX_CONCURRENT_SENDS", 3) : LOCAL_UNBOUNDED;
}

export function maxConcurrentReplyScans(env: NodeJS.ProcessEnv = process.env): number {
  return env.HOSTED === "1" ? readPositiveInt(env, "MAX_CONCURRENT_REPLY_SCANS", 2) : LOCAL_UNBOUNDED;
}

export const batchSemaphore = new Semaphore(() => maxConcurrentBatches());
export const sendSemaphore = new Semaphore(() => maxConcurrentSends());
export const replyScanSemaphore = new Semaphore(() => maxConcurrentReplyScans());

export function withBatchSlot<T>(task: () => Promise<T>): Promise<T> {
  return batchSemaphore.run(task);
}

export function withSendSlot<T>(task: () => Promise<T>): Promise<T> {
  return sendSemaphore.run(task);
}

export function withReplyScanSlot<T>(task: () => Promise<T>): Promise<T> {
  return replyScanSemaphore.run(task);
}
