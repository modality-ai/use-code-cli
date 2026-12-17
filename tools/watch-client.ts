/**
 * Dev-only client rebuild loop (started by tools/dev.ts): rebuilds public/dist
 * whenever a source under src/ changes, so a page added, renamed, or flipped
 * between server component and client entry is served from a current
 * server-tree.json instead of failing with "rebuild the client".
 * Builds never overlap: a change during a build queues exactly one more.
 */
import { watch } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";

const DEBOUNCE_MS = 150;

/** Whether a changed path under src/ can change the client build; a null name (unknown) counts. */
export function isClientSourceChange(file: string | null): boolean {
  if (file === null) return true;
  const path = file.replaceAll("\\", "/");
  if (!/\.tsx?$/.test(path) || path.endsWith(".d.ts")) return false;
  return !/(^|\/)__tests__\//.test(path) && !/\.test\.tsx?$/.test(path);
}

/**
 * Debounced, serialized rebuilds: trigger() schedules a build after `delayMs`
 * of quiet; triggers that arrive while a build runs coalesce into one rerun.
 */
export function createRebuildLoop(build: () => Promise<unknown>, delayMs = DEBOUNCE_MS): { trigger: () => void; idle: () => Promise<void> } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let pending = false;

  const run = (): void => {
    timer = undefined;
    if (running) {
      pending = true;
      return;
    }
    running = (async () => {
      try {
        // Not `await build()`: a synchronous throw would clear `running` before it
        // is assigned, leaving a settled promise there that blocks every later run.
        await Promise.resolve().then(build);
      } catch (error) {
        console.error("[watch-client] build failed:", error);
      }
      running = undefined;
      if (pending) {
        pending = false;
        run();
      }
    })();
  };

  return {
    trigger() {
      if (timer) clearTimeout(timer);
      timer = setTimeout(run, delayMs);
    },
    async idle() {
      while (timer || running) {
        if (running) await running;
        else await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    },
  };
}

let activeBuild: ChildProcess | undefined;

function buildClientDev(root: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["run", "build:client:dev"], { cwd: root, stdio: "inherit" });
    activeBuild = child;
    child.on("error", reject);
    child.on("exit", (code) => {
      activeBuild = undefined;
      if (code === 0) resolve();
      else reject(new Error(`build:client:dev exited ${code}`));
    });
  });
}

function stop(): void {
  activeBuild?.kill();
  process.exit();
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..");
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const loop = createRebuildLoop(() => buildClientDev(root));
  watch(join(root, "src"), { recursive: true }, (_event, file) => {
    if (isClientSourceChange(file)) loop.trigger();
  });
  console.log("[watch-client] watching src/ for client rebuilds");
  loop.trigger();
}
