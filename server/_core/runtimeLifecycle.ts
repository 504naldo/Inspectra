import { AsyncLocalStorage } from "node:async_hooks";
import type { NextFunction, Request, RequestHandler, Response } from "express";

export type RuntimeConfig = {
  maintenance: boolean;
  schedulerEnabled: boolean;
  drainTimeoutMs: number;
};

function booleanFlag(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const value = env[name];
  if (value === undefined) return fallback;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(name + " must be exactly true or false when set");
}

export function readRuntimeConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  const value = env.INSPECTRA_DRAIN_TIMEOUT_MS;
  if (value !== undefined && (!/^[1-9][0-9]*$/.test(value) || Number(value) < 1000 || Number(value) > 120_000))
    throw new Error("INSPECTRA_DRAIN_TIMEOUT_MS must be an integer from 1000 to 120000");
  return {
    maintenance: booleanFlag(env, "INSPECTRA_MAINTENANCE_MODE", false),
    schedulerEnabled: booleanFlag(env, "INSPECTRA_AUTO_SCHEDULER_ENABLED", true),
    drainTimeoutMs: value === undefined ? 30_000 : Number(value),
  };
}

type State = "starting" | "serving" | "maintenance" | "draining" | "stopped";
type Scope = { owner: RuntimeLifecycle; open: boolean; pending: number };
const context = new AsyncLocalStorage<Scope>();

/** Process-local ownership. A socket closing never settles its resolver or child tasks. */
export class RuntimeLifecycle {
  private state: State;
  private requests = 0;
  private work = 0;
  private idleListeners = new Set<() => void>();
  private drainListeners = new Set<() => void>();

  constructor(readonly config: RuntimeConfig, private readonly databaseConfigured: boolean) {
    this.state = config.maintenance ? "maintenance" : "starting";
  }

  get accepting(): boolean { return this.state === "serving"; }
  get ready(): boolean { return this.accepting && this.databaseConfigured; }
  get schedulerAllowed(): boolean { return this.accepting && this.config.schedulerEnabled; }
  get draining(): boolean { return this.state === "draining" || this.state === "stopped"; }

  snapshot() { return { state: this.state, requests: this.requests, work: this.work }; }

  serve(): boolean {
    if (this.state !== "starting") return false;
    this.state = "serving";
    return true;
  }

  onDrain(listener: () => void): () => void {
    this.drainListeners.add(listener);
    if (this.draining) listener();
    return () => this.drainListeners.delete(listener);
  }

  beginDrain(): void {
    if (this.draining) return;
    this.state = "draining";
    this.drainListeners.forEach(listener => listener());
    this.notifyIdle();
  }

  stop(): void { this.state = "stopped"; }

  private notifyIdle(): void {
    if (this.requests || this.work) return;
    this.idleListeners.forEach(listener => listener());
    this.idleListeners.clear();
  }

  waitForIdle(): Promise<void> {
    if (!this.requests && !this.work) return Promise.resolve();
    return new Promise(resolve => this.idleListeners.add(resolve));
  }

  private tracked<T>(scope: Scope, action: () => T | PromiseLike<T>, closeScope = false): Promise<T> {
    // An adapter continuation queued after a closed request must not resurrect it.
    if (this.state === "stopped" || (!scope.open && scope.pending === 0))
      return Promise.reject(new Error("Runtime operation scope is closed"));
    scope.pending++;
    this.work++;
    return new Promise<T>((resolve, reject) => {
      const release = () => {
        if (closeScope) scope.open = false;
        scope.pending--;
        this.work--;
        this.notifyIdle();
      };
      let result: T | PromiseLike<T>;
      try { result = action(); }
      catch (error) { release(); reject(error); return; }
      Promise.resolve(result).then(
        value => { release(); resolve(value); },
        error => { release(); reject(error); },
      );
    });
  }

  /** A root startup/scheduled operation; children inherit ownership through awaits. */
  runOwned<T>(action: () => T | PromiseLike<T>): Promise<T> {
    if (this.draining) return Promise.reject(new Error("Runtime is draining"));
    const scope: Scope = { owner: this, open: true, pending: 0 };
    return context.run(scope, () => this.tracked(scope, action, true));
  }

  trackCurrent<T>(scope: Scope, action: () => T | PromiseLike<T>): Promise<T> {
    return this.tracked(scope, action);
  }

  readonly gate: RequestHandler = (_req, res, next) => {
    if (!this.accepting) {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Retry-After", "30");
      res.setHeader("Connection", "close");
      res.status(503).json({ error: "Service temporarily unavailable" });
      return;
    }
    const scope: Scope = { owner: this, open: true, pending: 0 };
    this.requests++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      scope.open = false;
      this.requests--;
      this.notifyIdle();
    };
    res.once("finish", release);
    res.once("close", release);
    context.run(scope, next);
  };
}

/** Track actual promise lifetime, including detached work and failed-batch siblings. */
export function trackRuntimeWork<T>(action: () => T | PromiseLike<T>): Promise<T> {
  const scope = context.getStore();
  if (scope) return scope.owner.trackCurrent(scope, action);
  try { return Promise.resolve(action()); }
  catch (error) { return Promise.reject(error); }
}

export function ownedPromiseAll<T extends readonly unknown[] | []>(
  values: T,
): Promise<{ -readonly [P in keyof T]: Awaited<T[P]> }>;
export function ownedPromiseAll<T>(values: Iterable<T | PromiseLike<T>>): Promise<Awaited<T>[]>;
export function ownedPromiseAll(values: Iterable<unknown>): Promise<unknown[]> {
  if (!context.getStore()) return Promise.all(values);
  // Keep the existing fail-fast result, but retain each complete child branch,
  // including any sequential awaits after a sibling has already rejected.
  return Promise.all(Array.from(values, value => trackRuntimeWork(() => value)));
}

/** For raw async OAuth/upload handlers. tRPC also owns context and procedure next(). */
export function trackHttpHandler(
  handler: (req: Request, res: Response, next: NextFunction) => unknown | PromiseLike<unknown>,
): RequestHandler {
  return (req, res, next) => {
    void trackRuntimeWork(() => handler(req, res, next)).catch(next);
  };
}

export function startOwnedScheduler(
  lifecycle: RuntimeLifecycle,
  run: (shouldContinue: () => boolean) => Promise<void>,
  timing = { initialMs: 120_000, intervalMs: 24 * 60 * 60 * 1000 },
): () => void {
  let first: ReturnType<typeof setTimeout> | undefined;
  let interval: ReturnType<typeof setInterval> | undefined;
  let running = false;
  const stop = () => {
    if (first) clearTimeout(first);
    if (interval) clearInterval(interval);
    first = undefined;
    interval = undefined;
  };
  const once = () => {
    if (!lifecycle.schedulerAllowed || running) return;
    running = true;
    void lifecycle.runOwned(() => run(() => lifecycle.schedulerAllowed))
      .catch(() => console.error("[Runtime] Scheduled operation failed"))
      .finally(() => { running = false; });
  };
  lifecycle.onDrain(stop);
  if (lifecycle.schedulerAllowed) {
    first = setTimeout(() => {
      first = undefined;
      if (!lifecycle.schedulerAllowed) return;
      once();
      if (!lifecycle.schedulerAllowed) return;
      interval = setInterval(once, timing.intervalMs);
    }, timing.initialMs);
  }
  return stop;
}
