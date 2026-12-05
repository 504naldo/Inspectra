import express from "express";
import { createServer, type Server } from "node:http";
import net from "node:net";
import { buildHealthPayload } from "./health";
import { RuntimeLifecycle, startOwnedScheduler, type RuntimeConfig } from "./runtimeLifecycle";

export type BusinessApplication = {
  configureBusinessApp: (app: express.Express, server: Server) => Promise<void>;
  runScheduled: (shouldContinue: () => boolean) => Promise<void>;
  closeBusinessResources: () => Promise<void>;
};
export type DrainResult = { complete: boolean; reason: "complete" | "deadline" | "resource-error"; requests: number; work: number };

async function availablePort(): Promise<number> {
  for (let port = 3000; port < 3020; port++) {
    const available = await new Promise<boolean>(resolve => {
      const probe = net.createServer();
      probe.once("error", () => resolve(false));
      probe.listen(port, () => probe.close(() => resolve(true)));
    });
    if (available) return port;
  }
  throw new Error("No available development port");
}

/** Health-only dependencies are imported here; business/provider modules load on demand. */
export function createServerRuntime(options: {
  config: RuntimeConfig;
  databaseConfigured: boolean;
  loadBusiness: () => Promise<BusinessApplication>;
  port?: number;
  host?: string;
  schedulerTiming?: { initialMs: number; intervalMs: number };
}) {
  const lifecycle = new RuntimeLifecycle(options.config, options.databaseConfigured);
  const app = express();
  app.disable("x-powered-by");
  app.get("/health", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json(buildHealthPayload());
  });
  app.get("/ready", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.status(lifecycle.ready ? 200 : 503).json({ status: lifecycle.ready ? "ready" : "not_ready" });
  });
  // This gate precedes every OAuth, API, upload, static and fallback route.
  app.use(lifecycle.gate);
  const server = createServer(app);
  let business: BusinessApplication | undefined;
  let drainPromise: Promise<DrainResult> | undefined;
  let startCalled = false;

  async function start(): Promise<void> {
    if (startCalled) throw new Error("Runtime startup is single-use");
    startCalled = true;
    if (lifecycle.draining) return;
    await lifecycle.runOwned(async () => {
      if (!options.config.maintenance) {
        business = await options.loadBusiness();
        if (lifecycle.draining) return;
        await business.configureBusinessApp(app, server);
        if (lifecycle.draining) return;
      }
      const port = options.port ?? await availablePort();
      if (lifecycle.draining) return;
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, options.host ?? "0.0.0.0", () => {
          server.off("error", reject);
          resolve();
        });
      });
      if (lifecycle.draining) return;
      lifecycle.serve();
      if (business) startOwnedScheduler(lifecycle, business.runScheduled, options.schedulerTiming);
      const address = server.address();
      console.log("Server running on http://0.0.0.0:" + (typeof address === "object" ? address?.port : port) + "/");
    });
  }

  function drain(): Promise<DrainResult> {
    if (drainPromise) return drainPromise;
    lifecycle.beginDrain();
    drainPromise = new Promise<DrainResult>(resolve => {
      let finished = false;
      const finish = (reason: DrainResult["reason"]) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        lifecycle.stop();
        if (reason !== "complete") {
          server.closeAllConnections();
          if (server.listening) server.close();
        }
        const { requests, work } = lifecycle.snapshot();
        resolve({ complete: reason === "complete", reason, requests, work });
      };
      const timer = setTimeout(() => finish("deadline"), options.config.drainTimeoutMs);
      void (async () => {
        await lifecycle.waitForIdle();
        if (finished) return;
        await business?.closeBusinessResources();
        if (finished) return;
        if (server.listening) {
          await new Promise<void>((resolveClose, rejectClose) => {
            server.close(error => error ? rejectClose(error) : resolveClose());
            server.closeIdleConnections();
          });
        }
        finish("complete");
      })().catch(() => finish("resource-error"));
    });
    return drainPromise;
  }

  return { app, server, lifecycle, start, drain };
}
