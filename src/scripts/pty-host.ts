import { appendFileSync, writeFileSync } from "node:fs";
import { registerJob, spawnPty } from "../lib/pty";

const [logPath, cwd, command, resultPath, kind] = process.argv.slice(2);
if (!logPath || !cwd || !command || !resultPath) {
  console.error("pty-host: expected <log> <cwd> <command> <result>");
  process.exit(1);
}

const queued: Uint8Array[] = [];
const pending: Uint8Array[] = [];
let headerDone = false;
let flushScheduled = false;
const startedAt = Date.now();

function flushPending(): void {
  if (pending.length === 0) return;
  const chunks = pending.splice(0, pending.length);
  try { appendFileSync(logPath!, Buffer.concat(chunks)); } catch { /* ignore */ }
}

function scheduleFlush(): void {
  if (flushScheduled) return;
  flushScheduled = true;
  queueMicrotask(() => {
    flushScheduled = false;
    flushPending();
  });
}

const proc = spawnPty(command, cwd, (data) => {
  if (headerDone) {
    pending.push(data);
    scheduleFlush();
  } else {
    queued.push(data);
  }
});

const jobId = await registerJob(proc, logPath, {
  cwd,
  command,
  background: true,
  spawnMode: "shell",
  kind: kind || undefined,
});

writeFileSync(logPath,
  `Command: ${command}\n` +
  `Cwd: ${cwd}\n` +
  `JobId: ${jobId}\n` +
  `StartedAt: ${new Date(startedAt).toISOString()}\n` +
  `---\n`,
);
for (const chunk of queued) {
  try { appendFileSync(logPath, chunk); } catch { /* ignore */ }
}
headerDone = true;
writeFileSync(resultPath, JSON.stringify({ jobId, pid: proc.pid }));

// Holding this promise keeps the host (and its control socket) alive until the
// detached PTY exits. The parent CLI has already unref'd the host process.
await proc.exited;
flushPending();
