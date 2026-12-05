import { AsyncResource } from "node:async_hooks";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { createServerRuntime } from "./_core/serverRuntime";
import {
  ownedPromiseAll, readRuntimeConfig, RuntimeLifecycle, startOwnedScheduler,
  trackHttpHandler, trackRuntimeWork, type RuntimeConfig,
} from "./_core/runtimeLifecycle";
import { ownMysqlClient, ownTransactions } from "./db/runtimeOwnership";
import { publicProcedure, router } from "./_core/trpc";
import { createContext } from "./_core/context";
import { sdk } from "./_core/sdk";

vi.mock("./_core/sdk", () => ({ sdk: { authenticateRequest: vi.fn() } }));

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
const config = (overrides: Partial<RuntimeConfig> = {}): RuntimeConfig =>
  ({ maintenance: false, schedulerEnabled: false, drainTimeoutMs: 200, ...overrides });
const runtimes: ReturnType<typeof createServerRuntime>[] = [];
const releases: (() => void)[] = [];
function runtime(options: Parameters<typeof createServerRuntime>[0]) {
  const instance = createServerRuntime({ ...options, host: "127.0.0.1", port: 0 });
  runtimes.push(instance);
  return instance;
}
function url(instance: ReturnType<typeof createServerRuntime>, path = "/") {
  return "http://127.0.0.1:" + (instance.server.address() as AddressInfo).port + path;
}
const turn = () => new Promise<void>(resolve => setImmediate(resolve));

beforeEach(() => { vi.mocked(sdk.authenticateRequest).mockResolvedValue(null as never); });
afterEach(async () => {
  vi.useRealTimers();
  releases.splice(0).forEach(release => release());
  await Promise.all(runtimes.splice(0).map(instance => instance.drain()));
  vi.restoreAllMocks();
});

describe("explicit runtime flags", () => {
  it("keeps the existing normal/scheduler defaults and rejects ambiguous pause values", () => {
    expect(readRuntimeConfig({})).toEqual({ maintenance: false, schedulerEnabled: true, drainTimeoutMs: 30000 });
    expect(readRuntimeConfig({ INSPECTRA_MAINTENANCE_MODE: "true", INSPECTRA_AUTO_SCHEDULER_ENABLED: "false" }))
      .toMatchObject({ maintenance: true, schedulerEnabled: false });
    for (const key of ["INSPECTRA_MAINTENANCE_MODE", "INSPECTRA_AUTO_SCHEDULER_ENABLED"]) {
      for (const value of ["", "TRUE", " false", "0", "1", "off"])
        expect(() => readRuntimeConfig({ [key]: value })).toThrow(key);
    }
    for (const value of ["0", "999", "120001", "1000.0", "1e3", " 1000", ""])
      expect(() => readRuntimeConfig({ INSPECTRA_DRAIN_TIMEOUT_MS: value })).toThrow("INSPECTRA_DRAIN_TIMEOUT_MS");
  });
});

describe("business admission and real HTTP lifetimes", () => {
  it("maintenance serves only safe probes, blocks every method before body parsing or business initialization", async () => {
    const loadBusiness = vi.fn();
    const instance = runtime({ config: config({ maintenance: true, schedulerEnabled: true }),
      databaseConfigured: true, loadBusiness });
    await instance.start();
    expect(loadBusiness).not.toHaveBeenCalled();
    expect((await fetch(url(instance, "/health"))).status).toBe(200);
    const ready = await fetch(url(instance, "/ready"));
    expect(ready.status).toBe(503);
    expect(await ready.json()).toEqual({ status: "not_ready" });
    for (const path of ["/", "/api/oauth/callback?code=synthetic", "/api/trpc/job.create", "/api/upload", "/assets/test.js"]) {
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"]) {
        const response = await fetch(url(instance, path), { method });
        expect(response.status).toBe(503);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(response.headers.get("set-cookie")).toBeNull();
        await response.arrayBuffer();
      }
    }
    // Even malformed multipart input never reaches an upload/body handler.
    expect((await fetch(url(instance, "/api/upload"), { method: "POST",
      headers: { "Content-Type": "multipart/form-data" }, body: "synthetic-invalid" })).status).toBe(503);
    expect((await instance.drain()).complete).toBe(true);
  });

  it("normal initialization remains available while readiness distinguishes a missing database", async () => {
    const instance = runtime({ config: config(), databaseConfigured: false,
      loadBusiness: async () => ({
        configureBusinessApp: async app => { app.get("/", (_req, res) => res.status(200).send("synthetic-ui")); },
        runScheduled: vi.fn(), closeBusinessResources: vi.fn(),
      }) });
    await instance.start();
    expect((await fetch(url(instance))).status).toBe(200);
    expect((await fetch(url(instance, "/health"))).status).toBe(200);
    expect((await fetch(url(instance, "/ready"))).status).toBe(503);
  });

  it("holds a disconnected raw handler and its detached child through drain, rejecting new work", async () => {
    const entered = deferred(), body = deferred(), child = deferred();
    releases.push(() => body.resolve(), () => child.resolve());
    let childFinished = false;
    const closeResources = vi.fn();
    const instance = runtime({ config: config({ drainTimeoutMs: 1000 }), databaseConfigured: true,
      loadBusiness: async () => ({
        configureBusinessApp: async app => {
          app.use(express.json());
          app.post("/business", trackHttpHandler(async (_req, res) => {
            entered.resolve();
            await body.promise;
            void trackRuntimeWork(async () => { await child.promise; childFinished = true; });
            if (!res.destroyed) res.json({ ok: true });
          }));
        },
        runScheduled: vi.fn(), closeBusinessResources: closeResources,
      }) });
    await instance.start();
    expect((await fetch(url(instance, "/ready"))).status).toBe(200);
    const request = http.request(url(instance, "/business"), { method: "POST",
      headers: { "Content-Type": "application/json" } });
    request.on("error", () => {});
    request.end('{"synthetic":true}');
    await entered.promise;
    request.destroy();
    await vi.waitFor(() => expect(instance.lifecycle.snapshot().requests).toBe(0), { interval: 5, timeout: 1000 });
    const draining = instance.drain();
    expect(instance.drain()).toBe(draining);
    expect((await fetch(url(instance, "/ready"))).status).toBe(503);
    expect((await fetch(url(instance, "/api/oauth/callback"))).status).toBe(503);
    expect(closeResources).not.toHaveBeenCalled();
    body.resolve();
    await turn();
    expect(childFinished).toBe(false);
    expect(closeResources).not.toHaveBeenCalled();
    child.resolve();
    expect(await draining).toMatchObject({ complete: true, requests: 0, work: 0 });
    expect(childFinished).toBe(true);
    expect(closeResources).toHaveBeenCalledTimes(1);
  });

  it("owns actual tRPC resolver completion after the adapter loses its client", async () => {
    const entered = deferred(), finish = deferred();
    releases.push(() => finish.resolve());
    let completed = false;
    const api = router({ slow: publicProcedure.query(async () => {
      entered.resolve(); await finish.promise; completed = true; return { ok: true };
    }) });
    const instance = runtime({ config: config({ drainTimeoutMs: 1000 }), databaseConfigured: true,
      loadBusiness: async () => ({
        configureBusinessApp: async app => { app.use("/api/trpc", createExpressMiddleware({ router: api, createContext })); },
        runScheduled: vi.fn(), closeBusinessResources: vi.fn(),
      }) });
    await instance.start();
    const request = http.get(url(instance, "/api/trpc/slow"));
    request.on("error", () => {});
    await entered.promise;
    request.destroy();
    await vi.waitFor(() => expect(instance.lifecycle.snapshot().requests).toBe(0), { interval: 5, timeout: 1000 });
    let drained = false;
    const draining = instance.drain().then(result => { drained = true; return result; });
    await turn();
    expect(drained).toBe(false);
    expect(completed).toBe(false);
    finish.resolve();
    expect((await draining).complete).toBe(true);
    expect(completed).toBe(true);
  });

  it("does not start a late procedure after its disconnected context settles during drain", async () => {
    const entered = deferred(), authentication = deferred<null>();
    releases.push(() => authentication.resolve(null));
    vi.mocked(sdk.authenticateRequest).mockImplementation(async () => {
      entered.resolve(); return await authentication.promise as never;
    });
    const operation = vi.fn(() => ({ ok: true }));
    const api = router({ slow: publicProcedure.query(operation) });
    const instance = runtime({ config: config({ drainTimeoutMs: 1000 }), databaseConfigured: true,
      loadBusiness: async () => ({
        configureBusinessApp: async app => { app.use("/api/trpc", createExpressMiddleware({ router: api, createContext })); },
        runScheduled: vi.fn(), closeBusinessResources: vi.fn(),
      }) });
    await instance.start();
    const request = http.get(url(instance, "/api/trpc/slow"));
    request.on("error", () => {});
    await entered.promise;
    request.destroy();
    await vi.waitFor(() => expect(instance.lifecycle.snapshot().requests).toBe(0), { interval: 5, timeout: 1000 });
    const draining = instance.drain();
    authentication.resolve(null);
    expect((await draining).complete).toBe(true);
    await turn();
    expect(operation).not.toHaveBeenCalled();
  });

  it("reports an incomplete deadline instead of treating socket closure as completion", async () => {
    const entered = deferred(), finish = deferred();
    releases.push(() => finish.resolve());
    const instance = runtime({ config: config({ drainTimeoutMs: 30 }), databaseConfigured: true,
      loadBusiness: async () => ({
        configureBusinessApp: async app => {
          app.get("/slow", trackHttpHandler(async () => { entered.resolve(); await finish.promise; }));
        },
        runScheduled: vi.fn(), closeBusinessResources: vi.fn(),
      }) });
    await instance.start();
    const request = http.get(url(instance, "/slow"));
    request.on("error", () => {});
    await entered.promise;
    request.destroy();
    const result = await instance.drain();
    expect(result.complete).toBe(false);
    expect(result.reason).toBe("deadline");
    expect(result.work).toBeGreaterThan(0);
    expect(instance.lifecycle.serve()).toBe(false);
    finish.resolve();
  });

  it("cannot open a listener or schedule work after drain starts during initialization", async () => {
    const entered = deferred(), finish = deferred();
    releases.push(() => finish.resolve());
    const scheduled = vi.fn();
    const instance = runtime({ config: config({ schedulerEnabled: true, drainTimeoutMs: 1000 }), databaseConfigured: true,
      loadBusiness: async () => ({
        configureBusinessApp: async () => { entered.resolve(); await finish.promise; },
        runScheduled: scheduled, closeBusinessResources: vi.fn(),
      }) });
    const starting = instance.start();
    await entered.promise;
    const draining = instance.drain();
    finish.resolve();
    await starting;
    expect((await draining).complete).toBe(true);
    expect(instance.server.listening).toBe(false);
    expect(scheduled).not.toHaveBeenCalled();
  });
});

describe("whole-task and database ownership", () => {
  it("preserves fail-fast batches but drains the complete sibling, including its later query", async () => {
    const first = deferred(), second = deferred();
    const calls: string[] = [];
    const client = ownMysqlClient({
      execute: async (stage: string) => { calls.push(stage); await (stage === "one" ? first.promise : second.promise); return stage; },
    });
    const lifecycle = new RuntimeLifecycle(config(), true);
    lifecycle.serve();
    const failed = lifecycle.runOwned(() => ownedPromiseAll([
      Promise.reject(new Error("synthetic failure")),
      (async () => { await client.execute("one"); return await client.execute("two"); })(),
    ]));
    await expect(failed).rejects.toThrow("synthetic failure");
    lifecycle.beginDrain();
    let idle = false;
    const drained = lifecycle.waitForIdle().then(() => { idle = true; });
    first.resolve();
    await turn();
    expect(calls).toEqual(["one", "two"]);
    expect(idle).toBe(false);
    second.resolve();
    await drained;
    expect(lifecycle.snapshot().work).toBe(0);
  });

  it("owns pooled and acquired-client promises plus the whole transaction without altering results", async () => {
    const finish = deferred<string>();
    const connection = { execute: vi.fn(() => finish.promise) };
    const pool = ownMysqlClient({ getConnection: async () => connection });
    const lifecycle = new RuntimeLifecycle(config(), true);
    lifecycle.serve();
    const database = ownTransactions({ transaction: async (fn: (value: typeof connection) => Promise<string>) => fn(await pool.getConnection()) });
    const operation = lifecycle.runOwned(() => database.transaction(conn => conn.execute()));
    await turn();
    lifecycle.beginDrain();
    let idle = false;
    const drained = lifecycle.waitForIdle().then(() => { idle = true; });
    expect(idle).toBe(false);
    finish.resolve("same-result");
    expect(await operation).toBe("same-result");
    await drained;
    expect(connection.execute).toBeTypeOf("function");
  });

  it("rejects stale inherited scopes instead of starting unowned late work", async () => {
    const lifecycle = new RuntimeLifecycle(config(), true);
    const action = vi.fn();
    let later!: () => Promise<unknown>;
    await lifecycle.runOwned(async () => {
      later = AsyncResource.bind(() => trackRuntimeWork(action));
    });
    lifecycle.beginDrain();
    await lifecycle.waitForIdle();
    await expect(later()).rejects.toThrow("scope is closed");
    expect(action).not.toHaveBeenCalled();
  });
});

describe("owned scheduler", () => {
  it("keeps maintenance and explicit scheduler pause off past the former startup delay", async () => {
    vi.useFakeTimers();
    for (const settings of [config({ maintenance: true, schedulerEnabled: true }), config({ schedulerEnabled: false })]) {
      const lifecycle = new RuntimeLifecycle(settings, true);
      lifecycle.serve();
      const run = vi.fn(async () => {});
      startOwnedScheduler(lifecycle, run);
      await vi.advanceTimersByTimeAsync(2 * 24 * 60 * 60 * 1000);
      expect(run).not.toHaveBeenCalled();
      lifecycle.beginDrain();
    }
  });

  it("waits for the current pass, prevents overlap, and cancels future passes", async () => {
    vi.useFakeTimers();
    const finish = deferred();
    const lifecycle = new RuntimeLifecycle(config({ schedulerEnabled: true }), true);
    lifecycle.serve();
    let continuation: (() => boolean) | undefined;
    const run = vi.fn(async (shouldContinue: () => boolean) => { continuation = shouldContinue; await finish.promise; });
    startOwnedScheduler(lifecycle, run, { initialMs: 10, intervalMs: 20 });
    await vi.advanceTimersByTimeAsync(70);
    expect(run).toHaveBeenCalledTimes(1);
    lifecycle.beginDrain();
    expect(continuation?.()).toBe(false);
    expect(lifecycle.snapshot().work).toBe(1);
    finish.resolve();
    await lifecycle.waitForIdle();
    await vi.advanceTimersByTimeAsync(100);
    expect(run).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not arm an interval when the first pass synchronously initiates drain", async () => {
    vi.useFakeTimers();
    const lifecycle = new RuntimeLifecycle(config({ schedulerEnabled: true }), true);
    lifecycle.serve();
    startOwnedScheduler(lifecycle, async () => { lifecycle.beginDrain(); }, { initialMs: 1, intervalMs: 10 });
    await vi.advanceTimersByTimeAsync(100);
    expect(vi.getTimerCount()).toBe(0);
    expect(lifecycle.snapshot().work).toBe(0);
  });
});
