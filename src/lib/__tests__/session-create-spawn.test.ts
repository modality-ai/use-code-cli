import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectRunArgs } from "../project-run";
import { encodeProjectDir } from "../sessions";
import { agentHelpFailure, buildSpawnCommand, runAgentHelp, spawnSession } from "../session-create-spawn";
import type { PtyProc } from "../pty";
import { inTurn } from "./named-cases";
import { scopedEnv } from "../testing/scoped-env";

const testEnv = scopedEnv();

const originalHome = process.env.HOME;
const testHome = join(tmpdir(), `use-code-cli-spawn-agent-bin-${process.pid}`);
const projectTarget = "/tmp/proj";
const dirName = encodeProjectDir(projectTarget);

function setupProjectConfig(agentBin?: string) {
  mkdirSync(join(testHome, ".use-code-cli"), { recursive: true });
  const map = agentBin === undefined ? {} : { [dirName]: { agentBin } };
  writeFileSync(join(testHome, ".use-code-cli", "projects.json"), JSON.stringify(map));
  testEnv.set("HOME", testHome);
}

function setupUserConfig(agentBin: string) {
  writeFileSync(join(testHome, ".use-code-cli", "config.json"), JSON.stringify({ agentBin }));
}

const tearDown = () => {
  rmSync(testHome, { recursive: true, force: true });
  if (originalHome === undefined) testEnv.unset("HOME");
  else testEnv.set("HOME", originalHome);
};
afterEach(tearDown);

describe("buildSpawnCommand", () => {
  it("the command quotes what needs it and leaves a safe agent name for aliases", () => inTurn({
    "builds equivalent command with safe quoting": () => {
      const cmd = buildSpawnCommand({ name: "a'b", id: "id-1", claudeBin: "claude" });
      expect(cmd).toBe("claude --name 'a'\\''b' --session-id 'id-1'");
    },
    "quotes a claude binary path containing spaces": () => {
      const cmd = buildSpawnCommand({ name: "demo", id: "id-1", claudeBin: "/w/my tools/claude" });
      expect(cmd).toBe("'/w/my tools/claude' --name 'demo' --session-id 'id-1'");
    },
    "leaves a safe agent name unquoted so login-shell aliases expand": () => {
      const cmd = buildSpawnCommand({ name: "demo", id: "id-1", claudeBin: "open-yolo" });
      expect(cmd).toBe("open-yolo --name 'demo' --session-id 'id-1'");
    },
    "still quotes an agent name containing shell metacharacters": () => {
      const cmd = buildSpawnCommand({ name: "demo", id: "id-1", claudeBin: "open-yolo; echo pwned" });
      expect(cmd).toBe("'open-yolo; echo pwned' --name 'demo' --session-id 'id-1'");
    },
    "appends a quoted --resume using the session id": () => {
      const cmd = buildSpawnCommand({ name: "demo", id: "id'x", claudeBin: "claude", resume: true });
      expect(cmd).toBe("claude --name 'demo' --resume 'id'\\''x'");
    },
  }, tearDown));

  it("args go verbatim after the managed flags; blank ones add nothing", () => inTurn({
    "appends args verbatim after the managed flags": () => {
      expect(buildSpawnCommand({ name: "demo", id: "id-1", claudeBin: "claude", args: "James" })).toBe(
        "claude --name 'demo' --session-id 'id-1' James",
      );
      // INFO: The caller quotes a prompt that has spaces, so it stays one shell word.
      expect(
        buildSpawnCommand({ name: "demo", id: "id-1", claudeBin: "claude", args: "'James Bond' --model opus" }),
      ).toBe("claude --name 'demo' --session-id 'id-1' 'James Bond' --model opus");
    },
    "trims args and appends nothing for blank ones": () => {
      expect(buildSpawnCommand({ name: "demo", id: "id-1", claudeBin: "claude", args: "  --model opus  " })).toBe(
        "claude --name 'demo' --session-id 'id-1' --model opus",
      );
      expect(buildSpawnCommand({ name: "demo", id: "id-1", claudeBin: "claude", args: "   " })).toBe(
        "claude --name 'demo' --session-id 'id-1'",
      );
      expect(buildSpawnCommand({ name: "demo", id: "id-1", claudeBin: "claude" })).toBe(
        "claude --name 'demo' --session-id 'id-1'",
      );
    },
    "puts args after the resume flag too": () => {
      expect(buildSpawnCommand({ name: "demo", id: "id-1", claudeBin: "claude", resume: true, args: "James" })).toBe(
        "claude --name 'demo' --resume 'id-1' James",
      );
    },
  }, tearDown));
});

describe("spawnSession", () => {
  it("missing claude returns failure", async () => {
    setupProjectConfig();

    const res = await spawnSession({
      projectTarget,
      name: "demo",
      id: "id-1",
      which: () => null,
    });

    expect(res.success).toBe(false);
    expect(res.message).toContain("claude");
  });

  it("which agent binary: explicit, then the project's, then the machine-wide one, then claude", () => inTurn({
    "uses the stored project agentBin even when a machine-wide one is set": async () => {
      setupProjectConfig("/custom/claude");
      setupUserConfig("/tmp/global-agent");
      let seen: ProjectRunArgs;

      const res = await spawnSession({
        projectTarget,
        name: "demo",
        id: "id-1",
        projectRun: async (args) => {
          seen = args;
          return { success: true, data: { log: "/tmp/log", jobId: "job-1", pid: 123 } };
        },
      });

      expect(res.success).toBe(true);
      expect(seen!.cmd).toBe("/custom/claude --name 'demo' --session-id 'id-1'");
    },
    "quotes a quoted agentBin override once, not twice": async () => {
      setupProjectConfig();
      let seen: ProjectRunArgs;

      await spawnSession({
        projectTarget,
        name: "demo",
        id: "id-1",
        agentBin: "'/w/my tools/claude'",
        projectRun: async (args) => {
          seen = args;
          return { success: true, data: { log: "/tmp/log", jobId: "job-1", pid: 123 } };
        },
      });

      expect(seen!.cmd).toBe("'/w/my tools/claude' --name 'demo' --session-id 'id-1'");
    },
    "uses the machine-wide agentBin when the stored project agentBin is blank": async () => {
      setupProjectConfig("   ");
      setupUserConfig("/tmp/global-agent");
      let seen: ProjectRunArgs;

      await spawnSession({
        projectTarget,
        name: "demo",
        id: "id-1",
        projectRun: async (args) => {
          seen = args;
          return { success: true, data: { log: "/tmp/log" } };
        },
      });

      expect(seen!.cmd).toContain("/tmp/global-agent --name");
    },
    "uses an explicit agentBin override over the project config": async () => {
      setupProjectConfig("/custom/claude");
      setupUserConfig("/tmp/global-agent");
      let seen: ProjectRunArgs;

      const res = await spawnSession({
        projectTarget,
        name: "demo",
        id: "id-1",
        agentBin: " /override/claude ",
        projectRun: async (args) => {
          seen = args;
          return { success: true, data: { log: "/tmp/log" } };
        },
      });

      expect(res.success).toBe(true);
      expect(seen!.cmd).toBe("/override/claude --name 'demo' --session-id 'id-1'");
    },
    "uses the resolver when agentBin is absent or blank": async () => {
      setupProjectConfig("/custom/claude");
      setupUserConfig("/tmp/global-agent");
      const cmds: string[] = [];

      for (const agentBin of [undefined, "   "] as Array<string | undefined>) {
        await spawnSession({
          projectTarget,
          name: "demo",
          id: "id-1",
          ...(agentBin !== undefined ? { agentBin } : {}),
          projectRun: async (args) => {
            cmds.push(args.cmd ?? "");
            return { success: true, data: { log: "/tmp/log" } };
          },
        });
      }

      expect(cmds).toEqual([
        "/custom/claude --name 'demo' --session-id 'id-1'",
        "/custom/claude --name 'demo' --session-id 'id-1'",
      ]);
    },
    "falls back to which when neither a project nor a machine-wide agentBin is usable": async () => {
      setupProjectConfig("   ");
      let seen: ProjectRunArgs;

      await spawnSession({
        projectTarget,
        name: "demo",
        id: "id-1",
        which: () => "/opt/bin/claude",
        projectRun: async (args) => {
          seen = args;
          return { success: true, data: { log: "/tmp/log" } };
        },
      });

      expect(seen!.cmd).toContain("/opt/bin/claude --name");
    },
  }, tearDown));

  it("expands a leading ~ in a stored or explicit agentBin", async () => {
    setupProjectConfig("~/bin/claude");
    const cmds: string[] = [];
    for (const agentBin of [undefined, "'~/my tools/claude'"]) {
      await spawnSession({
        projectTarget,
        name: "demo",
        id: "id-1",
        agentBin,
        projectRun: async (args) => {
          cmds.push(args.cmd!);
          return { success: true, data: {} };
        },
      });
    }

    expect(cmds).toEqual([
      `${testHome}/bin/claude --name 'demo' --session-id 'id-1'`,
      `'${testHome}/my tools/claude' --name 'demo' --session-id 'id-1'`,
    ]);
  });

  it("maps project-run detach result", async () => {
    setupProjectConfig("claude");

    const res = await spawnSession({
      projectTarget,
      name: "demo",
      id: "id-1",
      projectRun: async () => ({
        success: true,
        data: { log: "/tmp/log", jobId: "job-1", pid: 123 },
      }),
    });

    expect(res.success).toBe(true);
    expect(res.logPath).toBe("/tmp/log");
    expect(res.jobId).toBe("job-1");
    expect(res.pid).toBe(123);
    expect(res.command).toContain("--name");
    expect(res.command).not.toContain("--bg");
  });

  it("the launched command carries the resume id and safe quoting", () => inTurn({
    "passes resume through to the launched command": async () => {
      setupProjectConfig("claude");
      let seen: ProjectRunArgs;

      const res = await spawnSession({
        projectTarget,
        name: "demo",
        id: "existing-id",
        resume: true,
        projectRun: async (args) => {
          seen = args;
          return { success: true, data: { log: "/tmp/log" } };
        },
      });

      expect(res.success).toBe(true);
      expect(seen!.cmd).toBe("claude --name 'demo' --resume 'existing-id'");
    },
    "safe quoting in launched command": async () => {
      setupProjectConfig("claude");
      let seen: ProjectRunArgs;

      await spawnSession({
        projectTarget,
        name: "n a'me",
        id: "id'x",
        projectRun: async (args) => {
          seen = args;
          return { success: true, data: { log: "l", jobId: "j", pid: 1 } };
        },
      });

      expect(seen!.cmd).toContain("'n a'\\''me'");
      expect(seen!.cmd).toContain("'id'\\''x'");
      expect(seen!.detach).toBe(true);
      expect(seen!.detachOwner).toBe("cli");
    },
  }, tearDown));

  it("the job is tagged as a session, or as a resumed one", () => inTurn({
    "tags the detached job as a session so it is exempt from the live cap": async () => {
      setupProjectConfig("claude");
      let seen: ProjectRunArgs;

      await spawnSession({
        projectTarget,
        name: "demo",
        id: "id-1",
        projectRun: async (args) => {
          seen = args;
          return { success: true, data: { log: "/tmp/log" } };
        },
      });

      expect(seen!.kind).toBe("session");
    },
    "tags a resumed session as session-resume": async () => {
      setupProjectConfig("claude");
      let seen: ProjectRunArgs;

      await spawnSession({
        projectTarget,
        name: "demo",
        id: "id-1",
        resume: true,
        projectRun: async (args) => {
          seen = args;
          return { success: true, data: { log: "/tmp/log" } };
        },
      });

      expect(seen!.kind).toBe("session-resume");
    },
  }, tearDown));
});

describe("runAgentHelp", () => {
  // INFO: The pid 4242 is made up; only the timeout path would use it.
  const fakeProc = (exited: Promise<void>, exitCode: number | null = 0) =>
    ({ pid: 4242, exited, exitCode, terminal: {} }) as unknown as PtyProc;

  it("runs `<bin> --help` through spawnPty and collects the output", async () => {
    const calls: { command: string; cwd: string }[] = [];
    const result = await runAgentHelp({
      bin: " /opt/bin/claude ",
      cwd: "/repo",
      spawnImpl: ((command: string, cwd: string, onData?: (d: Uint8Array) => void) => {
        calls.push({ command, cwd });
        onData?.(new TextEncoder().encode("Usage: claude [options]\n"));
        onData?.(new TextEncoder().encode("  James  a hero\n"));
        return fakeProc(Promise.resolve());
      }) as unknown as typeof import("../pty").spawnPty,
    });
    expect(calls).toEqual([{ command: "/opt/bin/claude --help", cwd: "/repo" }]);
    expect(result).toEqual({ code: 0, output: "Usage: claude [options]\n  James  a hero\n", timedOut: false });
  });

  const commandFor = async (bin: string): Promise<string> => {
    const commands: string[] = [];
    await runAgentHelp({
      bin,
      spawnImpl: ((command: string) => {
        commands.push(command);
        return fakeProc(Promise.resolve());
      }) as unknown as typeof import("../pty").spawnPty,
    });
    return commands[0]!;
  };

  it("the help command runs a path with spaces or shell syntax as one word", () => inTurn({
    "runs a quoted path with spaces as one shell word": async () => {
      expect(await commandFor("'/w/my tools/claude'")).toBe("'/w/my tools/claude' --help");
    },
    "expands ~/ but not another user's home": async () => {
      setupProjectConfig();
      expect(await commandFor("~/bin/claude")).toBe(`${testHome}/bin/claude --help`);
      expect(await commandFor("~bob/bin/claude")).toBe(`'${process.cwd()}/~bob/bin/claude' --help`);
    },
    "quotes a bin with shell syntax so it is never run as code": async () => {
      expect(await commandFor("claude;touch${IFS}x")).toBe("'claude;touch${IFS}x' --help");
    },
  }, tearDown));

  it("returns partial output and timedOut when the help hangs", async () => {
    // REASON: The fake proc exits only when killImpl runs, so the test signals no real process group
    // and never waits out the one-second kill grace.
    let exit!: () => void;
    const exited = new Promise<void>((resolve) => { exit = resolve; });
    const killed: PtyProc[] = [];
    const result = await runAgentHelp({
      bin: "claude",
      timeoutMs: 20,
      spawnImpl: ((_c: string, _d: string, onData?: (d: Uint8Array) => void) => {
        onData?.(new TextEncoder().encode("partial"));
        return fakeProc(exited);
      }) as unknown as typeof import("../pty").spawnPty,
      killImpl: (proc) => {
        killed.push(proc);
        exit();
      },
    });
    expect(killed).toHaveLength(1);
    expect(result.timedOut).toBe(true);
    expect(result.code).toBeNull();
    expect(result.output).toBe("partial");
  });
});

describe("agentHelpFailure", () => {
  it("agentHelpFailure names only a binary the shell could not run", () => inTurn({
    "names a bin the shell could not find or run": () => {
      expect(agentHelpFailure("nope", { code: 127, output: "", timedOut: false })).toContain("not found");
      expect(agentHelpFailure("nope", { code: 126, output: "", timedOut: false })).toContain("not executable");
    },
    "accepts any other exit code: some CLIs exit non-zero on --help": () => {
      expect(agentHelpFailure("claude", { code: 0, output: "", timedOut: false })).toBeNull();
      expect(agentHelpFailure("claude", { code: 1, output: "", timedOut: false })).toBeNull();
    },
  }, tearDown));
});
