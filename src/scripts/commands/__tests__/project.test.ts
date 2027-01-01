import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { bunMockModule } from "modality-bun-kit";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { named } from "../../../lib/__tests__/named-cases";
import { scopedEnv } from "../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

// REASON: The home dir is unique per run so that two test runs at the same time never share or delete each other's files.
const home = mkdtempSync(join(tmpdir(), "use-code-cli-perf-project-"));

const actualOs = await import("node:os");
const resetOs = await bunMockModule("node:os", () => ({ ...actualOs, homedir: () => home }), import.meta.dir);

const freshSessions = await import("../../../lib/sessions.ts?perf-project=1");
const resetSessions = await bunMockModule("../../../lib/sessions", () => freshSessions, import.meta.dir);

const realProjects = await import("../../../lib/projects.ts?perf-project=1");
const resetProjects = await bunMockModule("../../../lib/projects", () => ({ ...realProjects, readProjects: realProjects.readProjects }), import.meta.dir);

const { createCliRunner } = await import("modality-cli-kit");
const { cliConfig } = await import("../../../config/cliConfig");
const { normalizeCliArgv } = await import("../../../lib/cli-argv");

// REASON: With envFile on, the runner would load the repo .env into the test process on every run.
const runner = createCliRunner({ ...cliConfig, envFile: false });
const stringify = (value: unknown): string => typeof value === "string" ? value : inspect(value);

async function invoke(...args: string[]) {
  const { argv, error } = await normalizeCliArgv(args);
  if (error) return { code: 1, out: "", err: error };

  const out: string[] = [];
  const err: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  const originalExitCode = process.exitCode;
  console.log = (...values: unknown[]) => { out.push(values.map(stringify).join(" ")); };
  console.error = (...values: unknown[]) => { err.push(values.map(stringify).join(" ")); };

  try {
    const code = await runner.run(argv);
    return { code, out: out.join("\n"), err: err.join("\n") };
  } finally {
    console.log = originalLog;
    console.error = originalError;
    process.exitCode = originalExitCode;
  }
}

const originalHome = process.env.HOME;
const originalCwd = process.cwd();

beforeAll(() => {
  testEnv.set("HOME", home);
  process.chdir(home);
});

afterAll(() => {
  process.chdir(originalCwd);
  if (originalHome === undefined) testEnv.unset("HOME");
  else testEnv.set("HOME", originalHome);
  rmSync(home, { recursive: true, force: true });
  resetProjects();
  resetSessions();
  resetOs();
});

function setup() {
  const projectsDir = join(home, ".claude", "projects");
  rmSync(projectsDir, { recursive: true, force: true });
  mkdirSync(projectsDir, { recursive: true });

  function addProject(cwd: string, sessionIds: string[]) {
    const dir = cwd.replace(/[^a-zA-Z0-9]/g, "-");
    const path = join(projectsDir, dir);
    mkdirSync(path, { recursive: true });
    for (const id of sessionIds) {
      const file = join(path, `${id}.jsonl`);
      writeFileSync(file, JSON.stringify({ cwd, type: "summary" }) + "\n");
      utimesSync(file, Date.now() / 1000, Date.now() / 1000);
    }
    return { dir, path };
  }

  async function run(...args: string[]) {
    return invoke(...args);
  }

  return { home, projectsDir, addProject, run };
}

function writeAgentBinConfig(dir: string, agentBin: string) {
  mkdirSync(join(home, ".use-code-cli"), { recursive: true });
  writeFileSync(
    join(home, ".use-code-cli", "projects.json"),
    JSON.stringify({ [dir]: { agentBin } }),
  );
}

function writeUserConfig(config: { agentBin?: string }) {
  mkdirSync(join(home, ".use-code-cli"), { recursive: true });
  writeFileSync(join(home, ".use-code-cli", "config.json"), JSON.stringify(config));
}

describe("project", () => {
  it("shows details for a known project", async () => {
    const h = setup();
    h.addProject("/tmp", ["a", "b"]);

    const res = await h.run("project", "/tmp");

    expect(res.code).toBe(0);
    expect(res.out).toContain("/tmp");
    expect(res.out).toContain("dirName");
    expect(res.out).toContain("sessions");
    expect(res.out).toContain("2 sessions");
  });

  it("--json has the stored values beside the ones in effect, and the printed rows stay the same", async () => {
    const h = setup();
    const { dir } = h.addProject("/tmp", ["a"]);
    const stateDir = join(home, ".use-code-cli");
    const store = (entry: object) => {
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, "projects.json"), JSON.stringify({ [dir]: entry }));
    };
    const data = async () => JSON.parse((await h.run("project", "/tmp", "--json")).out).data;
    await named("nothing stored", async () => {
      store({});
      writeUserConfig({ agentBin: "/tmp/global-agent" });
      expect(await data()).toMatchObject({
        po: "po-tmp", rawPo: "", agentBin: "/tmp/global-agent", rawAgentBin: "", sddDir: "", effectiveSddDir: "/tmp/.sdd", sddDirSource: "default",
      });
    });
    await named("stored values", async () => {
      store({ po: "po-x", agentBin: "/custom/claude", sddDir: "docs/specs" });
      expect(await data()).toMatchObject({
        po: "po-x", rawPo: "po-x", agentBin: "/custom/claude", rawAgentBin: "/custom/claude",
        sddDir: "docs/specs", effectiveSddDir: "/tmp/docs/specs", sddDirSource: "project",
      });
      const { message } = JSON.parse((await h.run("project", "/tmp", "--json")).out);
      const labels = message.split("\n").slice(1).map((line: string) => line.trim().split(/\s+/)[0]);
      expect(labels).toEqual(["dirName", "sessions", "active", "updated", "po", "agentBin", "path"]);
    });
    store({});
    writeUserConfig({});
  });

  it("agentBin comes from the project, then config.json, then PATH", async () => {
    await named("prefers the project agentBin over config.json", async () => {
      const h = setup();
      const { dir } = h.addProject("/tmp", ["a"]);
      writeUserConfig({ agentBin: "/tmp/global-agent" });
      writeAgentBinConfig(dir, "/custom/claude");

      const res = await h.run("project", "/tmp", "--json");

      expect(res.code).toBe(0);
      expect(JSON.parse(res.out).data.agentBin).toBe("/custom/claude");
    });
    await named("uses config.json when the project agentBin is blank", async () => {
      const h = setup();
      const { dir } = h.addProject("/tmp", ["a"]);
      writeUserConfig({ agentBin: "/tmp/global-agent" });
      writeAgentBinConfig(dir, "   ");

      const res = await h.run("project", "/tmp", "--json");

      expect(res.code).toBe(0);
      expect(JSON.parse(res.out).data.agentBin).toBe("/tmp/global-agent");
    });
    await named("falls back to Bun.which when neither file has a usable agentBin", async () => {
      const h = setup();
      const { dir } = h.addProject("/tmp", ["a"]);
      writeUserConfig({});
      writeAgentBinConfig(dir, "   ");

      const res = await h.run("project", "/tmp", "--json");

      expect(res.code).toBe(0);
      expect(JSON.parse(res.out).data.agentBin).toBe(Bun.which("claude") ?? "");
    });
  });

  it("an ambiguous or unknown target is an error", async () => {
    await named("reports an ambiguous target", async () => {
      const h = setup();
      h.addProject("/a/proj", ["a"]);
      h.addProject("/x/proj", ["b"]);

      const res = await h.run("project", "proj");

      expect(res.code).toBe(1);
      expect(res.err + res.out).toContain("is ambiguous");
    });
    await named("errors on an unknown project", async () => {
      const h = setup();

      const res = await h.run("project", "/no/such/project");

      expect(res.code).toBe(1);
      expect(res.err + res.out).toContain("No project matches");
    });
  });

  it("falls back to an existing directory with no transcripts", async () => {
    const h = setup();
    const dir = join(h.home, "emptydir");
    mkdirSync(dir);

    const res = await h.run("project", dir);

    expect(res.code).toBe(0);
    expect(res.out).toContain(dir);
    expect(res.out).toContain("0 sessions");
  });
});
