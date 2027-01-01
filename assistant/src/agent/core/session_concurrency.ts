export type ConcurrencyPriority = "foreground" | "background";
export interface ConcurrencyStats {
  maxConcurrent: number; maxBackground: number; activeForeground: number; activeBackground: number;
  activeTotal: number; queuedForeground: number; queuedBackground: number;
}

/** Strict per-session FIFO + bounded cross-session concurrency reserving >=1 dedicated foreground slot. */
export class SessionConcurrencyController {
  private readonly maxConcurrent: number;
  private readonly maxBackground: number;
  private activeForeground = 0;
  private activeBackground = 0;
  private readonly sessionQueues = new Map<string, Promise<unknown>>();
  private readonly fgWaiters: Array<() => void> = [];
  private readonly bgWaiters: Array<() => void> = [];

  constructor(maxConcurrent = 3) {
    this.maxConcurrent = Math.max(2, Math.floor(maxConcurrent));
    this.maxBackground = Math.max(1, this.maxConcurrent - 1);
  }

  public getStats(): ConcurrencyStats {
    return {
      maxConcurrent: this.maxConcurrent, maxBackground: this.maxBackground,
      activeForeground: this.activeForeground, activeBackground: this.activeBackground,
      activeTotal: this.activeForeground + this.activeBackground,
      queuedForeground: this.fgWaiters.length, queuedBackground: this.bgWaiters.length,
    };
  }

  public hasPending(id: string) { return this.sessionQueues.has(id); }

  public async waitForSessionIdle(sessionId: string): Promise<void> {
    let tail: Promise<unknown> | undefined;
    while ((tail = this.sessionQueues.get(sessionId))) await tail.catch(() => undefined);
  }

  public async waitForAllIdle(timeoutMs = 5000): Promise<boolean> {
    if (!this.sessionQueues.size) return true;
    const timeout = Promise.withResolvers<boolean>();
    const timer = setTimeout(() => timeout.resolve(false), Math.max(100, timeoutMs));
    timer.unref?.();
    try {
      while (this.sessionQueues.size > 0) {
        const idle = Promise.allSettled(this.sessionQueues.values()).then(() => true);
        if (!await Promise.race([idle, timeout.promise])) return false;
      }
      return true;
    } finally {
      clearTimeout(timer);
    }
  }

  public runInSession<T>(sessionId: string, priority: ConcurrencyPriority, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionQueues.get(sessionId) ?? Promise.resolve();
    const task = prev.catch(() => undefined).then(async () => {
      await this.acquire(priority);
      try { return await fn(); } finally { this.release(priority); }
    });
    const tail = task.then(() => undefined, () => undefined).finally(() => { if (this.sessionQueues.get(sessionId) === tail) this.sessionQueues.delete(sessionId); });
    this.sessionQueues.set(sessionId, tail);
    return task;
  }

  private canAcquire(p: ConcurrencyPriority): boolean {
    return this.activeForeground + this.activeBackground < this.maxConcurrent && (p === "foreground" || this.activeBackground < this.maxBackground);
  }

  private acquire(p: ConcurrencyPriority): Promise<void> {
    if (this.canAcquire(p)) { if (p === "foreground") this.activeForeground += 1; else this.activeBackground += 1; return Promise.resolve(); }
    return new Promise<void>((resolve) => (p === "foreground" ? this.fgWaiters : this.bgWaiters).push(resolve));
  }

  private release(p: ConcurrencyPriority): void {
    if (p === "foreground") this.activeForeground = Math.max(0, this.activeForeground - 1);
    else this.activeBackground = Math.max(0, this.activeBackground - 1);
    if (this.fgWaiters.length && this.canAcquire("foreground")) { this.activeForeground += 1; this.fgWaiters.shift()!(); }
    else if (this.bgWaiters.length && this.canAcquire("background")) { this.activeBackground += 1; this.bgWaiters.shift()!(); }
  }
}
