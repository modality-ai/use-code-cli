import { fstatSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname } from "node:path";
import { MAC_APP_ID } from "../config/constants";
import { configuredAgent, createAppService } from "../lib/app-service";
import { installCliLink, planCliLink } from "../lib/cli-link";
import { loginPath } from "../lib/login-path";
import { shellQuote } from "../lib/shell-quote";
import { issueSession } from "../lib/web/auth";

/**
 * INFO: What a test build, which has another bundle id, says when it would use the user's real home folder. Null when
 * it may run.
 * REASON: It would take over the real settings, port and tunnel.
 */
export function testBuildNotice(appId: string, home = process.env.HOME, realHome = userInfo().homedir, program = process.execPath): string | null {
  const real = (path: string) => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  };
  if (appId === MAC_APP_ID || (home && real(home) !== real(realHome))) return null;
  const app = dirname(dirname(dirname(program)));
  return `This is a test build. It does not run on your real home folder, so nothing was started.\n\nQuit it and open it from a terminal with a test folder:\n\nmkdir -p /private/tmp/ucc-test && open --env HOME=/private/tmp/ucc-test ${shellQuote(app)}`;
}

/**
 * INFO: `__app <bundle id> <action>`, which the Mac app runs. It prints one JSON line, `{ state: "error", message }` on
 * a failure.
 * - `status | start [port] | stop | tunnel stop | login on|off | agent check | agent use <file> [<old agentBin>]`: the server
 *   state, `tunnel`, `startAtLogin`, `agentMissing` and the configured `agentBin`.
 *   A test build on the real home folder gets `{ state: "test-build", message }` instead.
 * - `cli plan | cli install [<old target>]`: the plan for the command line tool (src/lib/cli-link.ts).
 */
export async function runAppCommand([appId, verb, value, file, current]: string[]): Promise<number> {
  const print = (result: object) => console.log(JSON.stringify(result));
  try {
    if (!appId || !/^[A-Za-z0-9.-]+$/.test(appId)) throw new Error("A bundle id is required");
    // INFO: Stop stays possible, for a test server that an older build started on the real home folder.
    const notice = verb === "stop" ? null : testBuildNotice(appId);
    if (notice) {
      print({ state: "test-build", message: notice });
      return 1;
    }
    if (verb === "cli") {
      const options = { program: process.execPath, path: await loginPath() };
      print({ state: "cli", ...(value === "install" ? installCliLink(options, file) : planCliLink(options)) });
      return 0;
    }
    const service = createAppService(appId);
    const run = async () => {
      switch (verb) {
        case "status":
          return service.status();
        case "start": {
          const port = value === undefined ? undefined : Number(value);
          if (port !== undefined && !(Number.isInteger(port) && port > 0 && port < 65536)) throw new Error(`"${value}" is not a port`);
          return service.start(port);
        }
        case "stop":
          return service.stop();
        case "tunnel":
          if (value !== "stop") throw new Error(`Unknown action "tunnel ${value}"`);
          return service.stopTunnel();
        case "agent":
          if (value !== "use") return service.checkAgentAgain();
          if (!file) throw new Error("A file is required");
          return service.chooseAgent(file, current);
        case "login":
          await service.setStartAtLogin(value === "on");
          return service.status();
        default:
          throw new Error(`Unknown action "${verb}"`);
      }
    };
    const state = await run();
    print({ ...state, tunnel: await service.checkTunnel(state), startAtLogin: service.startsAtLogin(), agentMissing: await service.isAgentMissing(state, verb === "start"), agentBin: configuredAgent() });
    return 0;
  } catch (error) {
    print({ state: "error", message: (error as Error).message });
    return 1;
  }
}

/** INFO: Prints a session token for the app window, and only into a pipe, so it never lands on a screen or in a file. */
export async function printAppSession(): Promise<number> {
  const output = fstatSync(1);
  if (!output.isFIFO() && !output.isSocket()) {
    console.error("__app-session writes only to a pipe");
    return 1;
  }
  process.stdout.write(await issueSession());
  return 0;
}
