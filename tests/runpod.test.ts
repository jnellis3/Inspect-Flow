import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { tick } from "../lib/inspection/runpod";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "inspect-flow-dispatch-"));
  const original = process.env;
  process.env = { NODE_ENV: "test", JOBS_DIR: root, WORKER_TOKEN: "fixture", RUNPOD_GPU_TYPES: "first,second", RUNPOD_CLOUD_TYPE: "SECURE" };
  t.after(async () => { process.env = original; await rm(root, { recursive: true, force: true }); });
  const dir = join(root, randomUUID());
  await mkdir(dir);
  const status = join(dir, "status.json"), engine = join(root, ".runpod.json"), heartbeat = join(root, ".worker-heartbeat");
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  await writeFile(status, JSON.stringify({ state: "queued", queuedAt: new Date(now).toISOString() }));
  await writeFile(engine, JSON.stringify({ podId: null, createdAt: now - 86400000, lastActive: 0, lastChecked: 0, failures: 0, lastErrorAt: 0, lastError: null }));
  await writeFile(heartbeat, "");
  await utimes(heartbeat, new Date(now - 80000000), new Date(now - 80000000));
  return {
    status: async () => JSON.parse(await readFile(status, "utf8")),
    engine: async () => JSON.parse(await readFile(engine, "utf8")),
    advance: () => { now += 121000; },
    finish: async () => { await writeFile(status, JSON.stringify({ state: "done" })); },
  };
}

test("an old worker heartbeat cannot hide three consecutive network failures", async t => {
  const job = await fixture(t);
  const requests = t.mock.method(globalThis, "fetch", async () => { throw new TypeError("fetch failed"); });
  await tick();
  const note = (await job.status()).note;
  await tick(); // still in backoff
  for (let i = 0; i < 3; i++) { job.advance(); await tick(); }
  assert.equal((await job.status()).state, "failed");
  assert.equal(requests.mock.callCount(), 3);
  assert.doesNotMatch(note, /no cloud gpu/i);
  assert.equal((await job.status()).note, null);
});

test("v2 selects an available configured GPU, checks status and deletes the idle pod", async t => {
  const job = await fixture(t);
  const calls: string[] = [];
  let body: Record<string, unknown> = {};
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url);
    calls.push(init.method + " " + path.origin + path.pathname);
    if (path.pathname.endsWith("/catalog/gpus")) return Response.json({ gpus: [
      { id: "other", availability: "HIGH" }, { id: "first", availability: "NONE" }, { id: "second", availability: "LOW" },
    ] });
    if (init.method === "POST") body = JSON.parse(String(init.body));
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    return Response.json({ id: "fixture", status: "RUNNING", cost: 0.27 });
  });
  await tick();
  assert.equal((await job.engine()).podId, "fixture");
  await job.finish();
  job.advance(); job.advance();
  await tick();
  assert.deepEqual(calls, ["GET https://api.runpod.io/v2/catalog/gpus", "POST https://api.runpod.io/v2/pods",
    "GET https://api.runpod.io/v2/pods/fixture", "DELETE https://api.runpod.io/v2/pods/fixture"]);
  assert.deepEqual(body, {
    name: "inspect-flow-worker", cloud: "SECURE", image: "ghcr.io/jnellis3/inspect-flow-worker:latest",
    gpu: { id: "second", count: 1, minVcpuCountPerGpu: 8, minRamPerGpu: 24 },
    disk: 80, ports: [], env: { APP_URL: "", WORKER_TOKEN: "fixture", OPENROUTER_API_KEY: "", AGENT_MODEL: "anthropic/claude-sonnet-5.5", WHISPER_DEVICE: "cpu" }, entrypoint: ["node", "/opt/pipeline/worker.mjs"], cmd: [],
  });
  assert.equal((await job.engine()).podId, null);
});

test("no matching capacity never requests an unconfigured GPU", async t => {
  const job = await fixture(t);
  const requests = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ gpus: [{ id: "other", availability: "HIGH" }, { id: "first", availability: "NONE" }] }));
  await tick();
  assert.match((await job.status()).note, /No matching GPU/);
  assert.equal(requests.mock.callCount(), 1);
  assert.equal((await job.engine()).podId, null);
});
