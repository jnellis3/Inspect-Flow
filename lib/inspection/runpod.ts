// On-demand video engines on RunPod. Every 20 s: start a pod when jobs are waiting, replace a
// pod that never connects or goes silent, and terminate it once the queue has been empty for a
// few minutes. Pods run the worker image in remote mode and talk to the app over HTTPS, so you
// only pay for GPU time while a video is being made.
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { jobsDir } from "./server";
import { listJobs, workerToken } from "./worker-api";
import type { RunStatus } from "./types";

const API = "https://api.runpod.io/v2";
const TICK_MS = 20_000;
const IDLE_MS = 4 * 60_000;        // empty queue for this long → terminate the pod
const CONNECT_MS = 20 * 60_000;    // a new pod must reach the app within this (image pull + boot)
const SILENT_MS = 12 * 60_000;     // a running job with no status this long → requeue it
const CHECK_MS = 2 * 60_000;       // how often to confirm the pod still exists
const RETRY_MS = 2 * 60_000;       // back-off after RunPod refuses to create a pod

type Engine = { podId: string | null; createdAt: number; lastActive: number; lastChecked: number; failures: number; lastError: string | null; lastErrorAt: number };

const enginePath = () => join(jobsDir(), ".runpod.json");
async function readEngine(): Promise<Engine> {
  try { return JSON.parse(await readFile(enginePath(), "utf8")); }
  catch { return { podId: null, createdAt: 0, lastActive: 0, lastChecked: 0, failures: 0, lastError: null, lastErrorAt: 0 }; }
}
async function saveEngine(e: Engine) {
  await writeFile(`${enginePath()}.tmp`, JSON.stringify(e, null, 1));
  await rename(`${enginePath()}.tmp`, enginePath());
}

async function runpod(method: string, path: string, body?: unknown) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${process.env.RUNPOD_API_KEY}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  if (!response.ok) throw Object.assign(new Error(`RunPod ${method} ${path}: HTTP ${response.status}`), { status: response.status });
  return text ? JSON.parse(text) : null;
}

class NoCapacity extends Error {}

async function createPod(attempt: number) {
  // v2 accepts a single GPU type. Only consider configured models that fit this worker.
  const cloud = process.env.RUNPOD_CLOUD_TYPE || "SECURE";
  const minVcpuCountPerGpu = Number(process.env.RUNPOD_MIN_VCPU || 8);
  const minRamPerGpu = Number(process.env.RUNPOD_MIN_RAM_GB || 24);
  const types = (process.env.RUNPOD_GPU_TYPES?.trim() || "NVIDIA RTX A4000,NVIDIA RTX A4500,NVIDIA RTX A5000,NVIDIA RTX 4000 Ada Generation,NVIDIA GeForce RTX 3090")
    .split(",").map(s => s.trim()).filter(Boolean);
  const query = new URLSearchParams({
    include: "AVAILABILITY", product: "POD", cloud,
    minVcpuCountPerGpu: String(minVcpuCountPerGpu), minRamPerGpu: String(minRamPerGpu),
  });
  const catalog: { gpus: { id: string; availability: string }[] } = await runpod("GET", `/catalog/gpus?${query}`);
  const available = types.filter(id => catalog.gpus.some(g => g.id === id && g.availability !== "NONE"));
  if (!available.length) throw new NoCapacity("No matching GPU available");
  const id = available[attempt % available.length];
  const env: Record<string, string> = {
    APP_URL: process.env.WORKER_APP_URL || process.env.APP_ORIGIN || "",
    WORKER_TOKEN: await workerToken(),
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY || "",
    AGENT_MODEL: process.env.AGENT_MODEL || "anthropic/claude-sonnet-5.5",
    WHISPER_DEVICE: "cpu",
  };
  const pod = await runpod("POST", "/pods", {
    name: "inspect-flow-worker",
    image: process.env.WORKER_IMAGE || "ghcr.io/jnellis3/inspect-flow-worker:latest",
    gpu: { id, count: 1, minVcpuCountPerGpu, minRamPerGpu },
    cloud,
    disk: Number(process.env.RUNPOD_DISK_GB || 80),
    ports: [],
    env,
    entrypoint: ["node", "/opt/pipeline/worker.mjs"],
    cmd: [],
  });
  if (!pod?.id || pod.status === "QUEUED") throw new Error("RunPod did not return a worker");
  console.log(`runpod: started pod ${pod.id} ($${pod.cost}/h)`);
  return pod.id as string;
}

async function terminate(podId: string) {
  try { await runpod("DELETE", `/pods/${podId}`); console.log(`runpod: terminated pod ${podId}`); }
  catch (e) { if ((e as { status?: number }).status !== 404) throw e; }
}

async function note(jobId: string, status: RunStatus, patch: Partial<RunStatus>) {
  const path = join(jobsDir(), jobId, "status.json");
  await writeFile(`${path}.tmp`, JSON.stringify({ ...status, ...patch }, null, 1));
  await rename(`${path}.tmp`, path);
}

async function heartbeatAt() {
  try { return (await stat(join(jobsDir(), ".worker-heartbeat"))).mtimeMs; } catch { return 0; }
}

export async function tick() {
  await mkdir(jobsDir(), { recursive: true });
  const now = Date.now();
  const jobs = await listJobs();
  const engine = await readEngine();
  const heartbeat = await heartbeatAt();

  // A running job whose worker went silent goes back to the queue; its pod is presumed dead.
  for (const j of jobs.filter(x => x.status.state === "running")) {
    const last = Date.parse(String(j.status.updatedAt ?? j.status.startedAt ?? 0));
    if (now - last > SILENT_MS) {
      await note(j.id, j.status, { state: "queued", note: "The video engine stopped responding; restarting on a fresh one.", queuedAt: new Date().toISOString() });
      if (engine.podId) { await terminate(engine.podId); engine.podId = null; }
      engine.failures += 1;
      engine.lastErrorAt = now;
      engine.lastError = "Worker stopped responding";
    }
  }
  const fresh = await listJobs();
  const queued = fresh.filter(j => j.status.state === "queued");
  const busy = queued.length > 0 || fresh.some(j => j.status.state === "running");
  if (busy) engine.lastActive = now;

  if (engine.podId) {
    if (now - engine.lastChecked > CHECK_MS) {
      engine.lastChecked = now;
      let gone = false;
      try {
        const pod = await runpod("GET", `/pods/${engine.podId}`);
        gone = pod.status === "TERMINATED";
        if (["ERROR", "EXITED"].includes(pod.status)) {
          await terminate(engine.podId);
          gone = true;
        }
      } catch (e) {
        if ((e as { status?: number }).status === 404) gone = true;
        else throw e;
      }
      if (gone) {
        engine.podId = null;
        if (busy) {
          engine.failures += 1;
          engine.lastError = "The cloud video engine exited.";
          engine.lastErrorAt = now;
        }
      }
    }
    if (engine.podId && busy && now - Math.max(heartbeat, engine.createdAt) > CONNECT_MS) {
      await terminate(engine.podId);
      engine.podId = null;
      engine.failures += 1;
      engine.lastError = "The cloud video engine did not respond.";
      engine.lastErrorAt = now;
    } else if (engine.podId && !busy && now - engine.lastActive > IDLE_MS) {
      await terminate(engine.podId);
      engine.podId = null;
    }
  }

  if (!engine.podId && queued.length) {
    if (engine.failures < 3 && now - engine.lastErrorAt > RETRY_MS) {
      try {
        engine.podId = await createPod(engine.failures);
        engine.createdAt = engine.lastActive = engine.lastChecked = now;
        await saveEngine(engine);
      } catch (e) {
        engine.failures += 1;
        engine.lastError = String((e as Error).message).slice(0, 300);
        engine.lastErrorAt = now;
        console.error("runpod:", engine.lastError);
        const message = e instanceof NoCapacity ? "No matching GPU is available." : "The video engine could not start.";
        if (engine.failures < 3) {
          for (const j of queued) await note(j.id, j.status, { note: message + " Retrying in two minutes." });
        }
      }
      if (engine.podId) {
        for (const j of queued) await note(j.id, j.status, { note: "Starting a cloud video engine. This usually takes 2–6 minutes." });
      }
    }
    if (!engine.podId && engine.failures >= 3) {
      for (const j of queued) await note(j.id, j.status, {
        state: "failed", note: null, error: "The video engine failed to start after three attempts. Your uploads are saved. Try again later.",
        finishedAt: new Date().toISOString(),
      });
      engine.failures = engine.lastErrorAt = 0;
    }
  }
  // Only a worker that claimed work on the current pod can clear startup failures.
  if (engine.podId && heartbeat > engine.createdAt && fresh.some(j => j.status.state === "running")) engine.failures = 0;
  await saveEngine(engine);
}

let started = false;
export function startDispatcher() {
  if (started || process.env.WORKER_MODE !== "runpod") return;
  if (!process.env.RUNPOD_API_KEY) { console.warn("WORKER_MODE=runpod but RUNPOD_API_KEY is not set; jobs will wait."); return; }
  started = true;
  let running = false;
  console.log("runpod: dispatcher started");
  setInterval(async () => {
    if (running) return;
    running = true;
    try { await tick(); } catch (e) { console.error("runpod dispatcher:", e); } finally { running = false; }
  }, TICK_MS);
}
