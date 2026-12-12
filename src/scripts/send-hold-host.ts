import { drainHoldQueue } from "../lib/send-hold-drain";

/**
 * Detached drainer for one target's hold queue.
 *
 * Spawned by `talk` when a message is held for a busy session (and unref'd, so
 * the CLI exits immediately). Usage: send-hold-host <targetPid>
 */
const targetPid = Number(process.argv[2]);
if (!Number.isInteger(targetPid) || targetPid <= 0) {
  console.error("send-hold-host: expected a target session pid");
  process.exit(1);
}

const result = await drainHoldQueue(targetPid, {
  log: (line) => console.error(line),
});
console.error(`send-hold-host: ${JSON.stringify(result)}`);
