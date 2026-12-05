import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";

// This exercises the actual image entrypoint. It does not prove Railway's
// teardown settings, a global writer freeze, or production database readiness.
const [image, reportPath = "container-lifecycle-report.json", revision] = process.argv.slice(2);
assert(image, "Usage: node scripts/smokeContainerLifecycle.mjs IMAGE [REPORT] [REVISION]");
const exec = promisify(execFile);
const NODE_VERSION = "v22.23.5";
const APP_DEADLINE_MS = 30_000;
const HOST_GRACE_SECONDS = 35;
const MAINTENANCE_OBSERVATION_MS = 125_000;
const PUBLIC_BUILD_MARKERS = {
  VITE_GOOGLE_CLIENT_ID: "container-smoke-client-id.invalid",
  VITE_GOOGLE_MAPS_API_KEY: "container-smoke-maps-public-key",
  VITE_INSPECTRA_WEBSITE_URL: "https://website.container-smoke.invalid",
  VITE_ANALYTICS_ENDPOINT: "https://analytics.container-smoke.invalid",
  VITE_ANALYTICS_WEBSITE_ID: "container-smoke-analytics-site",
};
assert(HOST_GRACE_SECONDS * 1000 > APP_DEADLINE_MS);
const containers = new Set();
const report = {
  schema: 1,
  startedAt: new Date().toISOString(),
  image,
  revision: revision ?? null,
  appDeadlineMs: APP_DEADLINE_MS,
  hostGraceSeconds: HOST_GRACE_SECONDS,
  network: "none",
  cases: [],
};
// Host CLI settings are not forwarded into any container. Every container
// variable is either a reviewed image default or an explicit synthetic value.
const dockerEnv = Object.fromEntries(
  ["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "XDG_RUNTIME_DIR", "TMPDIR"]
    .filter(name => process.env[name] !== undefined)
    .map(name => [name, process.env[name]])
);
async function docker(args, timeout = 20_000) {
  const { stdout, stderr } = await exec("docker", args, {
    env: dockerEnv, encoding: "utf8", timeout, killSignal: "SIGKILL", maxBuffer: 2 * 1024 * 1024,
  });
  // docker logs preserves the application's stdout/stderr streams separately.
  return (args[0] === "logs" ? stdout + stderr : stdout).trim();
}
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const sha256 = value => createHash("sha256").update(value).digest("hex");
const isolation = [
  "--network", "none", "--read-only", "--cap-drop", "ALL",
  "--security-opt", "no-new-privileges", "--pids-limit", "64",
  "--memory", "1g", "--cpus", "2",
  "--tmpfs", "/tmp:rw,nosuid,noexec,size=64m",
];
async function inspect(id) {
  return JSON.parse(await docker(["inspect", id]))[0];
}
async function inside(id, code, args = []) {
  return JSON.parse(await docker(["exec", id, "/usr/local/bin/node", "--input-type=module", "-e", code, ...args]));
}
async function launch(env) {
  const id = await docker([
    "run", "--detach", ...isolation, "--stop-timeout", String(HOST_GRACE_SECONDS),
    ...Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]), image,
  ]);
  assert.match(id, /^[a-f0-9]{64}$/);
  containers.add(id);
  return id;
}
async function request(id, path, method = "GET") {
  return inside(id, String.raw`
    import { createHash } from 'node:crypto';
    const response = await fetch('http://127.0.0.1:3000' + process.argv[1], {
      method: process.argv[2], signal: AbortSignal.timeout(5000),
    });
    const body = await response.text();
    console.log(JSON.stringify({ status: response.status,
      type: response.headers.get('content-type'), bytes: Buffer.byteLength(body),
      body: body.length < 8192 ? body : null,
      sha256: createHash('sha256').update(body).digest('hex') }));
  `, [path, method]);
}
async function waitForHealth(id) {
  const deadline = performance.now() + 30_000;
  while (performance.now() < deadline) {
    assert.equal((await inspect(id)).State.Running, true, "Application exited during startup");
    try {
      const response = await request(id, "/health");
      if (response.status === 200 && JSON.parse(response.body).status === "ok") return;
    } catch {}
    await sleep(250);
  }
  throw new Error("Application did not expose liveness within 30 seconds");
}
async function verifyProcess(id, extraEnvNames) {
  const details = await inspect(id);
  assert.equal(details.Path, "/usr/local/bin/node");
  assert.deepEqual(details.Args, ["dist/index.js"]);
  assert.equal(details.HostConfig.NetworkMode, "none");
  assert.equal(details.HostConfig.ReadonlyRootfs, true);
  assert.equal(details.HostConfig.Init ?? false, false, "Node must be PID 1 without an init wrapper");
  assert.equal(details.Config.StopTimeout, HOST_GRACE_SECONDS);
  assert.equal(Object.keys(details.NetworkSettings.Ports ?? {}).filter(key => details.NetworkSettings.Ports[key]).length, 0);
  const state = await inside(id, String.raw`
    import { readFileSync } from 'node:fs';
    const envNames = readFileSync('/proc/1/environ', 'utf8').split('\0').filter(Boolean).map(x => x.split('=')[0]).sort();
    console.log(JSON.stringify({ version: process.version, uid: process.getuid(),
      command: readFileSync('/proc/1/cmdline', 'utf8').split('\0').filter(Boolean), envNames }));
  `);
  assert.equal(state.version, NODE_VERSION);
  assert.equal(state.uid, 1000);
  assert.deepEqual(state.command, ["/usr/local/bin/node", "dist/index.js"]);
  const allowed = new Set(["PATH", "NODE_VERSION", "YARN_VERSION", "NODE_ENV", "PORT", "HOME", "HOSTNAME", ...extraEnvNames]);
  assert.deepEqual(state.envNames.filter(name => !allowed.has(name)), []);
  return { nodeVersion: state.version, uid: state.uid, pid1: state.command, environmentNames: state.envNames };
}
async function stopCleanly(id) {
  const began = performance.now();
  await docker(["stop", "--time", String(HOST_GRACE_SECONDS), id], (HOST_GRACE_SECONDS + 5) * 1000);
  const elapsedMs = Math.round(performance.now() - began);
  const state = (await inspect(id)).State;
  const output = await docker(["logs", id]);
  assert.equal(state.Running, false);
  assert.equal(state.OOMKilled, false);
  assert.equal(state.ExitCode, 0, "SIGTERM must reach Node and complete its own drain");
  assert(elapsedMs < HOST_GRACE_SECONDS * 1000, "Container exhausted the host grace interval");
  const drains = output.split("\n").filter(line => line.startsWith("[Runtime] Drain "));
  assert.equal(drains.length, 1);
  const drain = JSON.parse(drains[0].slice("[Runtime] Drain ".length));
  assert.deepEqual(drain, { complete: true, reason: "complete", requests: 0, work: 0 });
  return { signal: "SIGTERM", exitCode: state.ExitCode, elapsedMs, drain, logsSha256: sha256(output) };
}
async function sourceFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) files.push(...await sourceFiles(path));
    else if (entry.isFile()) files.push({ path, sha256: sha256(await readFile(path)) });
    else throw new Error(`Unexpected non-file runtime asset: ${path}`);
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}
try {
  const config = (await inspect(image)).Config;
  assert.deepEqual(config.Entrypoint, ["/usr/local/bin/node", "dist/index.js"]);
  assert.deepEqual(config.Cmd ?? [], []);
  assert.equal(config.WorkingDir, "/app");
  assert.equal(config.User, "node");
  assert.equal(config.StopSignal, "SIGTERM");
  if (revision) assert.equal(config.Labels["org.opencontainers.image.revision"], revision);
  report.imageId = (await inspect(image)).Id;
  report.entrypoint = config.Entrypoint;

  const inventory = JSON.parse(await docker([
    "run", "--rm", ...isolation, "--entrypoint", "/usr/local/bin/node", image,
    "--input-type=module", "-e", String.raw`
      import { readFileSync, readdirSync, existsSync } from 'node:fs';
      import { createHash } from 'node:crypto';
      function files(dir) { return readdirSync(dir, {withFileTypes:true}).flatMap(e => {
        const path = dir + '/' + e.name;
        if (e.isDirectory()) return files(path);
        if (!e.isFile()) throw new Error('Unexpected runtime asset type');
        return [{path, sha256:createHash('sha256').update(readFileSync(path)).digest('hex')}];
      }); }
      for (const name of ['express','mysql2','pdfkit','vite','@vitejs/plugin-react','@tailwindcss/vite','vite-plugin-pwa']) import.meta.resolve(name);
      if (existsSync('.env') || existsSync('client') || existsSync('server')) throw new Error('Unexpected runtime source or environment file');
      const inventory = ['dist','drizzle/migrations','assets'].flatMap(files).sort((a,b)=>a.path.localeCompare(b.path));
      const clientJs = inventory.filter(x => x.path.startsWith('dist/public/') && x.path.endsWith('.js')).map(x => readFileSync(x.path,'utf8')).join('\n');
      const html = readFileSync('dist/public/index.html','utf8');
      const markers = Object.entries(JSON.parse(process.argv[1])).map(([name,value]) => ({
        name, present: (name.startsWith('VITE_ANALYTICS_') ? html : clientJs).includes(value),
      }));
      console.log(JSON.stringify({nodeVersion:process.version, files:inventory, publicBuildMarkers:markers}));
    `,
    JSON.stringify(PUBLIC_BUILD_MARKERS),
  ]));
  assert.equal(inventory.nodeVersion, NODE_VERSION);
  assert.equal(inventory.publicBuildMarkers.length, 5);
  // Map.tsx currently has no importer and is removed by tree shaking. Its
  // public ARG is supplied for future use, but no runtime code is added just
  // to make a sentinel appear in the browser bundle.
  report.publicBuildArguments = inventory.publicBuildMarkers.map(marker => ({
    ...marker, requiredInBundle: marker.name !== "VITE_GOOGLE_MAPS_API_KEY",
  }));
  assert(report.publicBuildArguments.every(marker => marker.present || !marker.requiredInBundle),
    "A reachable public build argument was lost from the compiled client");
  for (const directory of ["drizzle/migrations", "assets"]) {
    assert.deepEqual(inventory.files.filter(file => file.path.startsWith(directory + "/")), await sourceFiles(directory));
  }
  assert(inventory.files.some(file => /^dist\/businessApp-.+\.js$/.test(file.path)), "Missing split business entry");
  assert(inventory.files.some(file => file.path === "dist/index.js"));
  assert(inventory.files.some(file => file.path === "dist/public/index.html"));
  report.runtimeFiles = inventory.files;

  const shared = {
    INSPECTRA_AUTO_SCHEDULER_ENABLED: "false",
    INSPECTRA_DRAIN_TIMEOUT_MS: String(APP_DEADLINE_MS),
    EMAIL_AUTOMATION_ENABLED: "false",
  };
  // Deliberately enable the scheduler here: maintenance itself must prevent
  // business initialization and scheduled work past the 120-second boundary.
  const maintenanceEnv = { ...shared, INSPECTRA_MAINTENANCE_MODE: "true", INSPECTRA_AUTO_SCHEDULER_ENABLED: "true" };
  const maintenance = await launch(maintenanceEnv);
  await waitForHealth(maintenance);
  const processProof = await verifyProcess(maintenance, Object.keys(maintenanceEnv));
  const initialHealth = JSON.parse((await request(maintenance, "/health")).body);
  for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
    for (const path of ["/", "/api/trpc", "/api/upload", "/api/oauth/google"]) {
      assert.equal((await request(maintenance, path, method)).status, 503, `${method} ${path} bypassed maintenance`);
    }
  }
  assert.equal((await request(maintenance, "/ready")).status, 503);
  console.log("Observing maintenance beyond the scheduler's 120-second initial delay...");
  const observationStart = performance.now();
  while (performance.now() - observationStart < MAINTENANCE_OBSERVATION_MS) {
    await sleep(Math.min(5000, MAINTENANCE_OBSERVATION_MS - (performance.now() - observationStart)));
    assert.equal((await request(maintenance, "/health")).status, 200);
    assert.equal((await request(maintenance, "/ready")).status, 503);
  }
  const finalHealth = JSON.parse((await request(maintenance, "/health")).body);
  assert(finalHealth.uptime - initialHealth.uptime >= 125);
  const maintenanceLogs = await docker(["logs", maintenance]);
  assert(!/\[Migrations\]|\[scheduler\]|\[Runtime\] Scheduled operation/i.test(maintenanceLogs), "Maintenance loaded business work");
  report.cases.push({ name: "maintenance", process: processProof,
    observedSeconds: finalHealth.uptime - initialHealth.uptime,
    health: 200, readiness: 503, schedulerConfigured: true, businessMethodsRejected: 28,
    shutdown: await stopCleanly(maintenance) });

  const normalEnv = {
    ...shared, INSPECTRA_MAINTENANCE_MODE: "false",
    APP_URL: "http://127.0.0.1:3000",
    JWT_SECRET: "disposable-container-smoke-only-secret-32-characters",
  };
  const normal = await launch(normalEnv);
  await waitForHealth(normal);
  const normalProof = await verifyProcess(normal, Object.keys(normalEnv));
  const readiness = await request(normal, "/ready");
  assert.equal(readiness.status, 503);
  assert.equal(JSON.parse(readiness.body).status, "not_ready");
  const page = await request(normal, "/");
  assert.equal(page.status, 200);
  assert(page.body?.includes('<div id="root">'));
  const assetPath = page.body.match(/src="(\/assets\/[^"?#]+\.js)"/)?.[1];
  assert(assetPath, "Built UI did not reference a bundled JavaScript asset");
  const asset = await request(normal, assetPath);
  assert.equal(asset.status, 200);
  assert(asset.bytes > 0 && /javascript/.test(asset.type));
  report.cases.push({ name: "normal_without_database", process: normalProof,
    health: 200, readiness: 503, ui: 200, clientAsset: { path: assetPath, sha256: asset.sha256 },
    shutdown: await stopCleanly(normal) });

  for (const [flag, value] of [
    ["INSPECTRA_MAINTENANCE_MODE", "TRUE"],
    ["INSPECTRA_AUTO_SCHEDULER_ENABLED", "FALSE"],
    ["INSPECTRA_DRAIN_TIMEOUT_MS", "0"],
    ["INSPECTRA_DRAIN_TIMEOUT_MS", "120001"],
  ]) {
    const id = await launch({ ...maintenanceEnv, [flag]: value });
    const exitCode = Number(await docker(["wait", id], 10_000));
    const state = (await inspect(id)).State;
    assert(exitCode !== 0 && exitCode !== 137 && exitCode !== 143, "Invalid config did not fail itself");
    assert.equal(state.Running, false);
    assert.equal(state.OOMKilled, false);
    const output = await docker(["logs", id]);
    assert(output.includes(`${flag} must be`), "Configuration failure was unrelated to the tested flag");
    assert(!output.includes("Server running on"));
    report.cases.push({ name: "invalid_flag", flag, value, exitCode, logsSha256: sha256(output) });
  }
  report.passed = true;
  console.log("PASS: exact image, runtime files, direct Node PID 1/SIGTERM, 125-second maintenance, normal UI/readiness, and strict flags");
} catch (error) {
  report.passed = false;
  report.failure = String(error?.stack ?? error);
  for (const id of containers) {
    try {
      const details = await inspect(id);
      const output = await docker(["logs", id]);
      (report.failureContainers ??= []).push({ id, state: details.State, logs: output.slice(-20_000) });
    } catch {}
  }
  process.exitCode = 1;
  console.error(report.failure);
} finally {
  // Never leave a failed case's process running in the disposable CI runner.
  for (const id of containers) {
    try { await docker(["rm", "--force", id]); }
    catch { report.cleanupFailed = true; report.passed = false; process.exitCode = 1; }
  }
  report.finishedAt = new Date().toISOString();
  await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
}
