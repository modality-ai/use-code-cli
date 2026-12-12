import { appendFileSync, writeFileSync } from "node:fs";
import {
  getFinalScreen,
  registerJob,
  spawnPty,
  whenJobFinalized,
} from "../lib/pty";
import { writeFinalScreenSidecar } from "../lib/pty-final-frame";

const argv = process.argv.slice(2);
// <log> <cwd> <command> <result> [kind] [--watch-screen]
const watchScreen = argv.includes("--watch-screen");
const positional = argv.filter((arg) => arg !== "--watch-screen");
const [logPath, cwd, command, resultPath, kind] = positional;
if (!logPath || !cwd || !command || !resultPath) {
  console.error("pty-host: expected <log> <cwd> <command> <result> [kind] [--watch-screen]");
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
  watchScreen,
  owner: "cli",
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
// The result file is the durable startup record; the newline on stderr is the
// readiness signal the spawning CLI waits for (it watches the pipe instead of
// polling the file, so startup costs no sleep quantum). Written after the
// result file so a reader that sees the line can always read the result.
writeFileSync(resultPath, JSON.stringify({ jobId, pid: proc.pid }));
try { process.stderr.write("ready\n"); } catch { /* parent gone */ }

// Holding this promise keeps the host (and its control socket) alive until the
// detached PTY exits. The parent CLI has already unref'd the host process.
const exitCode = await proc.exited;
flushPending();

// Let the exit finalize (final frame capture, journal exit update) land before
// this process disappears, then persist the frame beside the log so the web
// screen route can still serve it after the host is gone.
await whenJobFinalized(jobId);
if (watchScreen) {
  const screen = getFinalScreen(jobId);
  if (screen !== null) {
    writeFinalScreenSidecar(logPath, { screen, at: Date.now(), exitCode });
  }
}
