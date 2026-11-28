import { appendFileSync, writeFileSync } from "node:fs";
import { registerJob, spawnPty } from "../lib/pty";

const [logPath, cwd, command, resultPath] = process.argv.slice(2);
if (!logPath || !cwd || !command || !resultPath) {
  console.error("pty-host: expected <log> <cwd> <command> <result>");
  process.exit(1);
}

const queued: Uint8Array[] = [];
let headerDone = false;
const startedAt = Date.now();

const proc = spawnPty(command, cwd, (data) => {
  if (headerDone) {
    try { appendFileSync(logPath, Buffer.from(data)); } catch { /* ignore */ }
  } else {
    queued.push(data);
  }
});

const jobId = await registerJob(proc, logPath, {
  cwd,
  command,
  background: true,
  spawnMode: "shell",
});

writeFileSync(logPath,
  `Command: ${command}\n` +
  `Cwd: ${cwd}\n` +
  `JobId: ${jobId}\n` +
  `StartedAt: ${new Date(startedAt).toISOString()}\n` +
  `---\n`,
);
for (const chunk of queued) {
  try { appendFileSync(logPath, Buffer.from(chunk)); } catch { /* ignore */ }
}
headerDone = true;
writeFileSync(resultPath, JSON.stringify({ jobId, pid: proc.pid }));

// Holding this promise keeps the host (and its control socket) alive until the
// detached PTY exits. The parent CLI has already unref'd the host process.
await proc.exited;
