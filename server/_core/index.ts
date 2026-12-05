import { createServerRuntime } from "./serverRuntime";
import { readRuntimeConfig } from "./runtimeLifecycle";

const config = readRuntimeConfig();
const port = process.env.PORT === undefined ? undefined : Number(process.env.PORT);
if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535))
  throw new Error("PORT must be an integer from 1 to 65535");

const runtime = createServerRuntime({
  config,
  databaseConfigured: !!process.env.DATABASE_URL,
  port,
  loadBusiness: () => import("./businessApp"),
});
let startupFailed = false;
let shutdown: Promise<void> | undefined;
function stop(): Promise<void> {
  if (!shutdown) shutdown = runtime.drain().then(result => {
    console.log("[Runtime] Drain " + JSON.stringify(result));
    process.exit(result.complete && !startupFailed ? 0 : 1);
  });
  return shutdown;
}
// Installed before any awaited business import or database preflight.
process.on("SIGTERM", () => { void stop(); });
process.on("SIGINT", () => { void stop(); });
void runtime.start().catch(error => {
  startupFailed = true;
  console.error(error);
  void stop();
});
