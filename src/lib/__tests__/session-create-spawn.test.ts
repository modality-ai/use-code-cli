import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectRunArgs } from "../project-run";
import { encodeProjectDir } from "../sessions";
import { buildSpawnCommand, spawnSession } from "../session-create-spawn";

const originalHome = process.env.HOME;
const originalGlobalAgentBin = process.env.GLOBAL_AGENT_BIN;
const testHome = join(tmpdir(), `use-code-cli-spawn-agent-bin-${process.pid}`);
const projectTarget = "/tmp/proj";
const dirName = encodeProjectDir(projectTarget);

function setupProjectConfig(agentBin?: string) {
  mkdirSync(join(testHome, ".use-code-cli"), { recursive: true });
  const map = agentBin === undefined ? {} : { [dirName]: { agentBin } };
  writeFileSync(join(testHome, ".use-code-cli", "projects.json"), JSON.stringify(map));
  process.env.HOME = testHome;
}

afterEach(() => {
  rmSync(testHome, { recursive: true, force: true });
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalGlobalAgentBin === undefined) delete process.env.GLOBAL_AGENT_BIN;
  else process.env.GLOBAL_AGENT_BIN = originalGlobalAgentBin;
});

describe("buildSpawnCommand", () => {
  it("builds equivalent command with safe quoting", () => {
    const cmd = buildSpawnCommand({ name: "a'b", id: "id-1", claudeBin: "claude" });
    expect(cmd).toBe("claude --name 'a'\\''b' --session-id 'id-1'");
  });

  it("quotes a claude binary path containing spaces", () => {
    const cmd = buildSpawnCommand({ name: "demo", id: "id-1", claudeBin: "/w/my tools/claude" });
    expect(cmd).toBe("'/w/my tools/claude' --name 'demo' --session-id 'id-1'");
  });

  it("leaves a safe agent name unquoted so login-shell aliases expand", () => {
    const cmd = buildSpawnCommand({ name: "demo", id: "id-1", claudeBin: "open-yolo" });
    expect(cmd).toBe("open-yolo --name 'demo' --session-id 'id-1'");
  });

  it("still quotes an agent name containing shell metacharacters", () => {
    const cmd = buildSpawnCommand({ name: "demo", id: "id-1", claudeBin: "open-yolo; echo pwned" });
    expect(cmd).toBe("'open-yolo; echo pwned' --name 'demo' --session-id 'id-1'");
  });

  it("appends a quoted --resume using the session id", () => {
    const cmd = buildSpawnCommand({ name: "demo", id: "id'x", claudeBin: "claude", resume: true });
    expect(cmd).toBe("claude --name 'demo' --resume 'id'\\''x'");
  });
});

describe("spawnSession", () => {
  it("missing claude returns failure", async () => {
    setupProjectConfig();
    delete process.env.GLOBAL_AGENT_BIN;

    const res = await spawnSession({
      projectTarget,
      name: "demo",
      id: "id-1",
      which: () => null,
    });

    expect(res.success).toBe(false);
    expect(res.message).toContain("claude");
  });

  it("uses the stored project agentBin even when GLOBAL_AGENT_BIN is set", async () => {
    setupProjectConfig("/custom/claude");
    process.env.GLOBAL_AGENT_BIN = "/tmp/global-agent";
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
  });

  it("uses GLOBAL_AGENT_BIN when the stored agentBin is blank", async () => {
    setupProjectConfig("   ");
    process.env.GLOBAL_AGENT_BIN = "/tmp/global-agent";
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
  });

  it("falls back to which when neither stored nor global agentBin is usable", async () => {
    setupProjectConfig("   ");
    delete process.env.GLOBAL_AGENT_BIN;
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
  });

  it("maps project-run detach result", async () => {
    setupProjectConfig("claude");
    delete process.env.GLOBAL_AGENT_BIN;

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

  it("passes resume through to the launched command", async () => {
    setupProjectConfig("claude");
    delete process.env.GLOBAL_AGENT_BIN;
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
  });

  it("safe quoting in launched command", async () => {
    setupProjectConfig("claude");
    delete process.env.GLOBAL_AGENT_BIN;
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
  });

  it("tags the detached job as a session so it is exempt from the live cap", async () => {
    setupProjectConfig("claude");
    delete process.env.GLOBAL_AGENT_BIN;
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
  });

  it("tags a resumed session as session-resume", async () => {
    setupProjectConfig("claude");
    delete process.env.GLOBAL_AGENT_BIN;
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
  });
});
