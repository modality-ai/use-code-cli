/**
 * The one place that runs `use-cdp-cli`. Every caller (see's screenshot, the
 * picker's eval/tab/get calls, the automatic connect) goes through runCdpCli,
 * so the binary name, `--json`, PATH handling and timeouts live here only.
 */

export const CDP_BIN = "use-cdp-cli";

export interface CdpCliOutput {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export interface CdpCliOptions {
  /** Kill the process after this many ms (e.g. a connect waiting on Chrome's "Allow" dialog). */
  timeoutMs?: number;
}

/**
 * Run `use-cdp-cli <args> --json` and collect its output. Throws when the
 * binary can't be spawned (not on PATH); callers turn that into their own error.
 */
export async function runCdpCli(args: string[], options: CdpCliOptions = {}): Promise<CdpCliOutput> {
  // env: the current PATH; without it Bun resolves the binary on the PATH it started with.
  // PORT is dropped: it is this server's HTTP port, but use-cdp-cli reads PORT as the
  // browser's CDP port, so `connect` would target http://localhost:3000 and fail.
  const { PORT: _serverPort, ...env } = process.env;
  const proc = Bun.spawn([CDP_BIN, ...args, "--json"], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    env,
  });
  const collect = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]).then(
    ([stdout, stderr, exitCode]): CdpCliOutput => ({
      stdout,
      stderr,
      exitCode,
    }),
  );
  if (options.timeoutMs === undefined) return collect;
  // On timeout, stop waiting on the pipes too: a child the CLI left behind can
  // hold them open long after the CLI itself is killed.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<CdpCliOutput>((resolve) => {
    timer = setTimeout(() => {
      proc.kill();
      resolve({
        stdout: "",
        stderr: `${CDP_BIN} ${args[0] ?? ""} timed out after ${options.timeoutMs} ms`,
        exitCode: null,
      });
    }, options.timeoutMs);
  });
  try {
    return await Promise.race([collect, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/** How long the automatic connect may wait (it can sit on Chrome's "Allow" dialog). */
export const AUTO_CONNECT_TIMEOUT_MS = 30_000;

/**
 * `use-cdp-cli connect` (no `--auto`): true when it reports a live connection.
 * A running browser with remote debugging on is attached to directly, where
 * `--auto` only knows how to toggle Chrome's own remote-debugging setting and
 * fails ("Chrome is running, but remote debugging is turned off") on a browser
 * that is already exposing CDP. Repeated calls are cheap: a live session is
 * reused with no new dialog.
 */
export async function connectAuto(timeoutMs = AUTO_CONNECT_TIMEOUT_MS): Promise<boolean> {
  let out: CdpCliOutput;
  try {
    out = await runCdpCli(["connect"], { timeoutMs });
  } catch {
    try {
      // `connect` threw (not just failed): bring the browser window forward, then
      // try the connection once more before giving up.
      await runCdpCli(["show"], { timeoutMs });
      out = await runCdpCli(["connect"], { timeoutMs });
    } catch {
      return false; // CLI missing from PATH
    }
  }
  try {
    return (JSON.parse(out.stdout) as { success?: unknown }).success === true;
  } catch {
    return out.exitCode === 0;
  }
}
