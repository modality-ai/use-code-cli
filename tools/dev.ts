import { spawn } from "node:child_process";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

// The client bundle is compiled, not transpiled on demand (Next.js-like): built
// on startup and rebuilt on every src/ change, so server-tree.json catches up with
// a page added or switched between server component and client entry.
const client = spawn(process.execPath, ["tools/watch-client.ts"], { cwd: root, stdio: "inherit" });
const css = spawn(process.execPath, ["tools/watch-css.ts"], { cwd: root, stdio: "inherit" });
const server = spawn(process.execPath, ["--hot", "src/runner/server.ts"], { cwd: root, stdio: "inherit", env: { ...process.env, PORT: process.env.PORT || "3000" } });

function cleanup() {
  client.kill();
  css.kill();
  server.kill();
  process.exit();
}
process.on("SIGINT", cleanup);
process.on("SIGTERM", cleanup);

client.on("exit", (code) => { if (code !== 0 && code !== null) console.error("watch-client exited", code); });
css.on("exit", (code) => { if (code !== 0 && code !== null) console.error("watch-css exited", code); });
server.on("exit", () => { cleanup(); });
