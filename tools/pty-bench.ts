#!/usr/bin/env bun
// Standalone PTY registry/spawn benchmark; not part of `bun test`.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import {
  getJob,
  listJobs,
  registerJob,
  spawnPty,
  subscribeJobStream,
  type PtyProc,
} from "../src/lib/pty";

function rawOption(name: string): number | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index < 0 ? undefined : Number(process.argv[index + 1]);
}

function option(name: string, fallback: number): number {
  const value = rawOption(name);
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

function positiveIntegerOption(name: string, fallback: number): number {
  const value = rawOption(name);
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`--${name} must be a positive integer`);
  }
  return value;
}

const JOBS = option("jobs", 100);
const MB = option("mb", 10);
const SPAWNS = option("spawns", 20);
const SUBSCRIBERS = positiveIntegerOption("subscribers", 1);
const BASELINE = process.argv.includes("--baseline");

const benchHome = mkdtempSync(join(tmpdir(), "pty-bench-"));
process.env.HOME = benchHome;

interface FakeJob {
  proc: PtyProc;
  exit: (code: number) => void;
}

function fakeJob(pid: number): FakeJob {
  let resolveExit!: (code: number) => void;
  const exited = new Promise<number>((resolve) => { resolveExit = resolve; });
  const proc = { pid, exitCode: null, exited } as unknown as PtyProc;
  return { proc, exit: (code) => resolveExit(code) };
}

function ms(value: number): string {
  return value.toFixed(2);
}

async function benchSpawn(label: string, fast: boolean): Promise<void> {
  const argv = ["true"];
  const spawn = () => fast
    ? spawnPty("true", benchHome, undefined, { fast: true, argv })
    : spawnPty("true", benchHome);
  await (await spawn()).exited; // shell startup warmup

  const start = performance.now();
  for (let i = 0; i < SPAWNS; i++) await (await spawn()).exited;
  const total = performance.now() - start;
  console.log(`  ${label.padEnd(16)} ${ms(total)} ms total | ${ms(total / SPAWNS)} ms/spawn`);
}

async function benchRegistry(): Promise<void> {
  const jobs = Array.from({ length: JOBS }, (_, i) => fakeJob(910000 + i));

  const startRegister = performance.now();
  let lastJobId = "";
  for (const job of jobs) {
    lastJobId = await registerJob(job.proc, undefined, { spawnMode: "shell", cwd: benchHome, command: "true" });
  }
  const registerMs = performance.now() - startRegister;

  const startExit = performance.now();
  for (const job of jobs) job.exit(0);
  // Reads force pending persistence work to land, so exit codes are visible.
  await listJobs();
  const exitMs = performance.now() - startExit;

  console.log(`register/exit (${JOBS} jobs)`);
  console.log(`  register total ${ms(registerMs)} ms | ${ms(registerMs / JOBS)} ms/job`);
  console.log(`  exit     total ${ms(exitMs)} ms | ${ms(exitMs / JOBS)} ms/job`);
  console.log(`  last job in memory: ${getJob(lastJobId) === undefined ? "evicted" : "present"}`);
}

interface OutputOptions {
  fast?: boolean;
  argv?: string[];
  batchOutput?: boolean;
}

async function benchOutput(label: string, opts: OutputOptions): Promise<void> {
  const bytes = MB * 1024 * 1024;
  const command = `head -c ${bytes} /dev/zero`;
  let received = 0;
  let callbacks = 0;

  const proc = spawnPty(command, benchHome, (data) => {
    received += data.length;
    callbacks += 1;
  }, opts);
  const start = performance.now();
  const code = await proc.exited;
  const elapsedMs = performance.now() - start;

  console.log(`  ${label.padEnd(16)} ${(bytes / 1024 / 1024 / (elapsedMs / 1000)).toFixed(2)} MB/s | ${ms(elapsedMs)} ms | ${callbacks} callbacks | ${received} bytes | exit ${code ?? "none"}`);
}

interface FanoutStats {
  frames: number;
  bytes: number;
  resets: number;
  latencies: number[];
  events: string[];
}

function percentile95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]!;
}

async function benchSubscriberFanout(label: string): Promise<void> {
  const bytes = MB * 1024 * 1024;
  const readyPath = join(benchHome, "fanout-ready");
  const command = `stty -echo; printf ready > ${readyPath}; read -r go; head -c ${bytes} /dev/zero`;
  const proc = spawnPty(command, benchHome, undefined, {
    fast: true,
    argv: ["bash", "-c", command],
    batchOutput: true,
  });
  const jobId = await registerJob(proc, undefined, {
    spawnMode: "fast",
    cwd: benchHome,
    command,
  });
  const controlPath = getJob(jobId)?.control?.path;
  if (!controlPath) throw new Error("PTY control socket unavailable for fan-out benchmark");

  const stats: FanoutStats[] = Array.from({ length: SUBSCRIBERS }, () => ({
    frames: 0,
    bytes: 0,
    resets: 0,
    latencies: [],
    events: [],
  }));
  let start = 0;
  const handles = stats.map((stat) => subscribeJobStream(controlPath, 0, (event) => {
    stat.frames++;
    if (event.kind === "frame") {
      stat.bytes += event.frame.data.length;
      if (event.frame.reset) stat.resets++;
      if (start > 0 && (event.frame.data.length > 0 || event.frame.reset)) {
        stat.latencies.push(performance.now() - start);
      }
      return;
    }
    stat.events.push(event.kind);
  }));

  let code: number | null = null;
  let elapsedMs = 0;
  try {
    for (let i = 0; i < 500 && !existsSync(readyPath); i++) await Bun.sleep(2);
    if (!existsSync(readyPath)) throw new Error("PTY fan-out worker did not become ready");
    start = performance.now();
    proc.terminal.write("go\n");
    code = await proc.exited;
    elapsedMs = performance.now() - start;
    // Output can outlive the process's exit event; give the socket a turn to deliver it.
    await new Promise((resolve) => setTimeout(resolve, 25));
  } finally {
    for (const handle of handles) handle.close();
  }

  const totalBytes = stats.reduce((sum, stat) => sum + stat.bytes, 0);
  const totalFrames = stats.reduce((sum, stat) => sum + stat.frames, 0);
  const totalResets = stats.reduce((sum, stat) => sum + stat.resets, 0);
  const totalEvents = stats.reduce((sum, stat) => sum + stat.events.length, 0);
  const aggregate = totalBytes / 1024 / 1024 / (elapsedMs / 1000);
  console.log(`  ${label.padEnd(16)} aggregate ${aggregate.toFixed(2)} MB/s (${SUBSCRIBERS} subscribers) | ${ms(elapsedMs)} ms | ${totalFrames} frames | ${totalBytes} bytes | ${totalResets} resets | ${totalEvents} events | exit ${code ?? "none"}`);
  stats.forEach((stat, index) => {
    const rate = stat.bytes / 1024 / 1024 / (elapsedMs / 1000);
    console.log(`    subscriber ${index + 1}: ${rate.toFixed(2)} MB/s | ${stat.frames} frames | ${stat.bytes} bytes | ${stat.resets} resets | p95 ${ms(percentile95(stat.latencies))} ms | ${stat.events.join(",") || "none"}`);
  });
}

try {
  console.log(`PTY micro-benchmark: ${JOBS} jobs, ${SPAWNS} spawns, ${MB} MB output`);
  console.log("spawn latency");
  await benchSpawn("shell", false);
  if (!BASELINE) await benchSpawn("fast", true);
  await benchRegistry();
  console.log(`output throughput (${MB} MB via PTY)`);
  await benchOutput(BASELINE ? "shell(unbatched)" : "shell+batched", { batchOutput: !BASELINE });
  if (!BASELINE) {
    await benchOutput("shell+unbatch", { batchOutput: false });
    await benchOutput("fast+batched", { fast: true, argv: ["head", "-c", String(MB * 1024 * 1024), "/dev/zero"], batchOutput: true });
    await benchOutput("fast+unbatch", { fast: true, argv: ["head", "-c", String(MB * 1024 * 1024), "/dev/zero"], batchOutput: false });
  }
  if (SUBSCRIBERS > 1) await benchSubscriberFanout("subscribe+fanout");
} finally {
  // Land any queued writes before removing the temporary HOME.
  await listJobs();
  rmSync(benchHome, { recursive: true, force: true });
}
