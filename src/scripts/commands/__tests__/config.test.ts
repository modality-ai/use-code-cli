import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { bunMockModule } from "modality-bun-kit";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { named } from "../../../lib/__tests__/named-cases";
import { scopedEnv } from "../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

// REASON: HOME is a unique temp dir so that the real ~/.use-code-cli is never read or written.
// The path goes through realpath because macOS links /var to /private/var and process.cwd() reports the latter.
const home = realpathSync(mkdtempSync(join(tmpdir(), "use-code-cli-config-")));
const stateDir = join(home, ".use-code-cli");
const projectCwd = join(home, "work", "demo");
mkdirSync(projectCwd, { recursive: true });

const actualOs = await import("node:os");
const resetOs = await bunMockModule("node:os", () => ({ ...actualOs, homedir: () => home }), import.meta.dir);

const { createCliRunner } = await import("modality-cli-kit");
const { cliConfig } = await import("../../../config/cliConfig");
const { normalizeCliArgv } = await import("../../../lib/cli-argv");
const { resolveAgentBin } = await import("../../../lib/agent-bin");
const { serverPort } = await import("../../../lib/server/server-port");
const { encodeProjectDir } = await import("../../../lib/sessions");

// REASON: With envFile on, the runner would load the repo .env into the test process on every run.
const runner = createCliRunner({ ...cliConfig, envFile: false });
const stringify = (value: unknown): string => (typeof value === "string" ? value : inspect(value));
const dir = encodeProjectDir(projectCwd);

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

async function json(...args: string[]) {
  const res = await invoke(...args, "--json");
  expect(res.code).toBe(0);
  return JSON.parse(res.out);
}

function readJson(name: string) {
  return JSON.parse(readFileSync(join(stateDir, name), "utf8"));
}

const originalHome = process.env.HOME;
const originalCwd = process.cwd();
const noWhich = () => null;
const pathWhich = () => "/path/claude";

beforeAll(() => {
  testEnv.set("HOME", home);
  process.chdir(projectCwd);
});

function resetState() {
  rmSync(stateDir, { recursive: true, force: true });
}

beforeEach(resetState);

afterAll(() => {
  process.chdir(originalCwd);
  if (originalHome === undefined) testEnv.unset("HOME");
  else testEnv.set("HOME", originalHome);
  rmSync(home, { recursive: true, force: true });
  resetOs();
});

describe("resolveAgentBin precedence", () => {
  function writeAll() {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "projects.json"), JSON.stringify({ [dir]: { agentBin: "/project/claude" } }));
    writeFileSync(join(stateDir, "config.json"), JSON.stringify({ agentBin: "/file/claude" }));
  }

  it("project config, then config.json, then PATH, then none", async () => {
    await named("project config beats every other layer", async () => {
      writeAll();
      expect(resolveAgentBin(dir, pathWhich)).toEqual({ bin: "/project/claude", layer: "project" });
    });
    resetState();
    await named("config.json beats PATH", async () => {
      writeAll();
      writeFileSync(join(stateDir, "projects.json"), "{}");
      expect(resolveAgentBin(dir, pathWhich)).toEqual({ bin: "/file/claude", layer: "user-config" });
    });
    resetState();
    await named("falls back to PATH, then none", async () => {
      expect(resolveAgentBin(dir, pathWhich)).toEqual({ bin: "/path/claude", layer: "path" });
      expect(resolveAgentBin(dir, noWhich)).toEqual({ bin: "", layer: "none" });
    });
    resetState();
    await named("skips the project layer when no project is given", async () => {
      writeAll();
      expect(resolveAgentBin(undefined, pathWhich)).toEqual({ bin: "/file/claude", layer: "user-config" });
    });
  });
});

describe("config", () => {
  it("set, get, get-all, bare config and unset act on config.json", async () => {
    await named("set, get and get-all agentBin in config.json", async () => {
      const set = await json("config", "set", "agentBin", "/file/claude");
      expect(set.data).toMatchObject({ key: "agentBin", value: "/file/claude" });
      expect(readJson("config.json")).toEqual({ agentBin: "/file/claude" });

      const get = await json("config", "get", "agentBin");
      expect(get.data).toMatchObject({ key: "agentBin", value: "/file/claude" });

      const all = (await json("config", "get-all")).data;
      expect(all.config).toEqual({ agentBin: "/file/claude" });
      expect(all.effective).toEqual({ agentBin: "/file/claude", source: "user-config", sddDir: null });
    });
    resetState();
    await named("bare config is get-all", async () => {
      await invoke("config", "set", "agentBin", "/file/claude");
      expect((await json("config")).data.config).toEqual({ agentBin: "/file/claude" });
    });
    resetState();
    await named("unset removes the key and falls back to the next layer", async () => {
      await invoke("config", "set", "agentBin", "/file/claude");
      expect((await invoke("config", "unset", "agentBin")).code).toBe(0);
      expect(readJson("config.json")).toEqual({});
      expect((await json("config", "get", "agentBin")).data.value).toBeNull();
      const data = (await json("config", "get-all")).data;
      expect(["path", "none"]).toContain(data.effective.source);
    });
  });

  it("sddDir is stored as entered, and get and get-all show the full path", async () => {
    expect((await json("config", "get-all")).message).toContain("  sddDir    —");
    expect((await invoke("config", "set", "sddDir", "~/workspace/sdd/")).code).toBe(0);
    expect(readJson("config.json")).toEqual({ sddDir: "~/workspace/sdd/" });
    expect((await json("config", "get", "sddDir")).data.value).toBe(join(home, "workspace/sdd"));
    const all = await json("config", "get-all");
    expect(all.message).toContain(`  sddDir    ${join(home, "workspace/sdd")}\n`);
    expect(all.data.config).toEqual({ sddDir: "~/workspace/sdd/" });
    expect(all.data.effective.sddDir).toBe(join(home, "workspace/sdd"));
    expect((await invoke("config", "unset", "sddDir")).code).toBe(0);
    expect(readJson("config.json")).toEqual({});
    expect((await json("config", "get", "sddDir")).data.value).toBeNull();
  });

  it("sddDir takes only a full path or one starting with ~/", async () => {
    for (const value of ["specs", "./specs", "~bob/specs"]) {
      const res = await invoke("config", "set", "sddDir", value);
      expect(res.code).not.toBe(0);
      expect(`${res.out}\n${res.err}`).toContain("sddDir needs a full path");
      expect(existsSync(join(stateDir, "config.json"))).toBe(false);
    }
    for (const value of ["/specs", "~", "~/specs"]) {
      expect((await invoke("config", "set", "sddDir", value)).code).toBe(0);
      expect(readJson("config.json")).toEqual({ sddDir: value });
    }
  });

  it("adminMail takes an email address only", async () => {
    const bad = await invoke("config", "set", "adminMail", "alice");
    expect(bad.code).not.toBe(0);
    expect(`${bad.out}\n${bad.err}`).toContain("adminMail needs an email address");
    expect(existsSync(join(stateDir, "config.json"))).toBe(false);
    expect((await invoke("config", "set", "adminMail", "alice@example.com")).code).toBe(0);
    expect(readJson("config.json")).toEqual({ adminMail: "alice@example.com" });
    expect((await json("config")).message).toContain("  adminMail alice@example.com");
  });

  it("adminMail reads as push sending sees it, and an invalid hand-edited one comes with the fix", async () => {
    const fix = "Run: use-code-cli config set adminMail <email>";
    const read = async () => ({ get: await json("config", "get", "adminMail"), all: await json("config", "get-all") });
    await named("missing: unset, no warning", async () => {
      const { get, all } = await read();
      expect(get.message).toBe("—");
      expect(get.data.value).toBeNull();
      expect(all.message).toContain("  adminMail —\n");
      expect(all.message).not.toContain("Warning");
    });
    await named("valid: shown, no warning", async () => {
      await invoke("config", "set", "adminMail", "alice@example.com");
      const { get, all } = await read();
      expect(get.message).toBe("alice@example.com");
      expect(get.data.value).toBe("alice@example.com");
      expect(all.message).toContain("  adminMail alice@example.com\n");
      expect(all.message).not.toContain("Warning");
    });
    await named("invalid: unset with the fix, and --json keeps the raw value", async () => {
      writeFileSync(join(stateDir, "config.json"), JSON.stringify({ adminMail: "alice" }));
      const { get, all } = await read();
      expect(get.message).toStartWith("—\nWarning: ");
      expect(get.message).toContain(fix);
      expect(get.data.value).toBeNull();
      expect(all.message).toContain("  adminMail —\n");
      expect(all.message).toContain(fix);
      expect(all.data.config).toEqual({ adminMail: "alice" });
    });
  });

  it("namedTunnelHost takes a hostname only", async () => {
    for (const value of ["https://app.example.com", "localhost", "x.trycloudflare.com"]) {
      const bad = await invoke("config", "set", "namedTunnelHost", value);
      expect(bad.code).not.toBe(0);
      expect(`${bad.out}\n${bad.err}`).toContain("namedTunnelHost needs a hostname");
    }
    expect(existsSync(join(stateDir, "config.json"))).toBe(false);
    expect((await json("config", "set", "namedTunnelHost", "app.example.com")).message).toEndWith("Restart the server to use it.");
    expect(readJson("config.json")).toEqual({ namedTunnelHost: "app.example.com" });
    expect((await json("config")).message).toContain("  namedTunnelHost app.example.com");
    expect((await json("config", "get", "namedTunnelHost")).message).toBe("app.example.com");

    writeFileSync(join(stateDir, "config.json"), JSON.stringify({ namedTunnelHost: "bad host" }));
    expect((await json("config")).message).toContain('Warning: namedTunnelHost "bad host" is not valid');
  });

  it("port takes a number from 1024 to 65535, and a hand-edited number works", async () => {
    testEnv.unset("PORT");
    for (const value of ["80", "65536", "4000x", "40.5"]) {
      const bad = await invoke("config", "set", "port", value);
      expect(bad.code).not.toBe(0);
      expect(`${bad.out}\n${bad.err}`).toContain("port needs a number from 1024 to 65535");
    }
    expect(existsSync(join(stateDir, "config.json"))).toBe(false);
    expect(serverPort()).toBe(3000);
    expect((await json("config", "set", "port", "4000")).message).toContain("Restart the server to use it.");
    expect((await json("config")).message).toContain("  port      4000");
    expect(serverPort()).toBe(4000);

    testEnv.set("PORT", "5000");
    expect(serverPort()).toBe(5000);
    expect((await json("config", "get", "port")).message).toContain('PORT is set to "5000" here');
    testEnv.unset("PORT");

    writeFileSync(join(stateDir, "config.json"), JSON.stringify({ port: 4100 }));
    expect((await json("config", "get", "port")).message).toBe("4100");
    writeFileSync(join(stateDir, "config.json"), JSON.stringify({ port: "abc" }));
    expect((await json("config", "get", "port")).message).toContain('Warning: port "abc"');
    expect(serverPort()).toBe(3000);
  });

  it("unknown keys, unknown actions and missing values are rejected without writing", async () => {
    await named("rejects an unknown key without writing", async () => {
      const res = await invoke("config", "set", "nope", "x");
      expect(res.code).not.toBe(0);
      expect(`${res.out}\n${res.err}`).toContain('Unknown config key "nope"');
      expect(existsSync(join(stateDir, "config.json"))).toBe(false);
    });
    resetState();
    await named("rejects an unknown action, a missing key and a missing value", async () => {
      const bad = await invoke("config", "agentBin", "/x");
      expect(bad.code).not.toBe(0);
      expect(`${bad.out}\n${bad.err}`).toContain('Unknown action "agentBin"');
      expect((await invoke("config", "get")).code).not.toBe(0);
      expect((await invoke("config", "set", "agentBin")).code).not.toBe(0);
      expect((await invoke("config", "get-all", "agentBin")).code).not.toBe(0);
      expect(existsSync(join(stateDir, "config.json"))).toBe(false);
    });
    resetState();
    await named("rejects an unknown key without writing", async () => {
      const res = await invoke("project", "config", "set", "nope", "x");
      expect(res.code).not.toBe(0);
      expect(`${res.out}\n${res.err}`).toContain('Unknown project config key "nope"');
      expect(existsSync(join(stateDir, "projects.json"))).toBe(false);
    });
    resetState();
    await named("rejects an unknown action", async () => {
      const res = await invoke("project", "config", "po", "x");
      expect(res.code).not.toBe(0);
      expect(`${res.out}\n${res.err}`).toContain('Unknown action "po"');
    });
  });
});

describe("project config", () => {
  it("acts on the current folder, or on --project", async () => {
    await named("defaults to the current folder for set, get and get-all", async () => {
      expect((await invoke("project", "config", "set", "agentBin", "/project/claude")).code).toBe(0);
      expect(readJson("projects.json")[dir]).toEqual({ agentBin: "/project/claude" });

      expect((await json("project", "config", "get", "agentBin")).data.value).toBe("/project/claude");

      const data = (await json("project", "config", "get-all")).data;
      expect(data.cwd).toBe(projectCwd);
      expect(data.config.agentBin).toBe("/project/claude");
      expect(data.effective.agentBinSource).toBe("project");
    });
    resetState();
    await named("takes the target from --project", async () => {
      const res = await invoke("project", "config", "set", "po", "po-custom", "--project", projectCwd);
      expect(res.code).toBe(0);
      expect(readJson("projects.json")[dir]).toEqual({ po: "po-custom" });
      const get = await json("project", "config", "get", "po", "--project", projectCwd);
      expect(get.data.value).toBe("po-custom");
    });
  });

  it("project config wins, and unset falls back to config.json", async () => {
    await named("project config beats config.json", async () => {
      await invoke("config", "set", "agentBin", "/file/claude");
      await invoke("project", "config", "set", "agentBin", "/project/claude");
      const data = (await json("project", "config", "get-all")).data;
      expect(data.effective).toMatchObject({ agentBin: "/project/claude", agentBinSource: "project" });
    });
    resetState();
    await named("unset falls back to config.json", async () => {
      await invoke("config", "set", "agentBin", "/file/claude");
      await invoke("project", "config", "set", "agentBin", "/project/claude");

      expect((await invoke("project", "config", "unset", "agentBin")).code).toBe(0);
      expect(readJson("projects.json")[dir]).toBeUndefined();
      const data = (await json("project", "config", "get-all")).data;
      expect(data.effective).toMatchObject({ agentBin: "/file/claude", agentBinSource: "user-config" });
    });
  });

  it("unset po keeps other keys and restores the default po", async () => {
    await invoke("project", "config", "set", "po", "po-custom");
    await invoke("project", "config", "set", "agentBin", "/project/claude");
    await invoke("project", "config", "unset", "po");
    expect(readJson("projects.json")[dir]).toEqual({ agentBin: "/project/claude" });
    expect((await json("project", "config", "get-all")).data.effective.po).toBe("po-demo");
  });

  it("sddDir reads as an absolute path, and defaults to <cwd>/.sdd", async () => {
    const defaultDir = join(projectCwd, ".sdd");
    await named("get returns the default when unset", async () => {
      const get = await json("project", "config", "get", "sddDir");
      expect(get.data.value).toBe(defaultDir);
      expect(get.message).toBe(defaultDir);
    });
    await named("get-all shows the default", async () => {
      const all = await json("project", "config", "get-all");
      expect(all.message).toContain(`sddDir    ${defaultDir} (default)`);
      expect(all.data.config.sddDir).toBeNull();
      expect(all.data.effective.sddDir).toBe(defaultDir);
    });
    await named("set stores the raw value, and get and get-all resolve it against cwd", async () => {
      const customDir = join(projectCwd, "docs/specs");
      expect((await invoke("project", "config", "set", "sddDir", "docs/specs")).code).toBe(0);
      expect(readJson("projects.json")[dir]).toEqual({ sddDir: "docs/specs" });
      expect((await json("project", "config", "get", "sddDir")).data.value).toBe(customDir);
      const all = await json("project", "config", "get-all");
      expect(all.message).toContain(`sddDir    ${customDir}`);
      expect(all.message).not.toContain(`${customDir} (default)`);
      expect(all.data.config.sddDir).toBe("docs/specs");
      expect(all.data.effective.sddDir).toBe(customDir);
    });
    await named("unset restores the default", async () => {
      expect((await invoke("project", "config", "unset", "sddDir")).code).toBe(0);
      expect(readJson("projects.json")[dir]).toBeUndefined();
      expect((await json("project", "config", "get", "sddDir")).data.value).toBe(defaultDir);
    });
  });

  it("an unset project sddDir uses the machine-wide one plus the folder name", async () => {
    const derived = join(home, "workspace/sdd/demo");
    const get = async () => (await json("project", "config", "get", "sddDir")).data.value;
    await invoke("config", "set", "sddDir", "~/workspace/sdd/");
    expect(await get()).toBe(derived);
    const all = await json("project", "config", "get-all");
    expect(all.message).toContain(`sddDir    ${derived} (from use-code-cli config)`);
    expect(all.data.effective.sddDirSource).toBe("user-config");
    expect(all.data.config.sddDir).toBeNull();
    expect(all.data.effective.sddDir).toBe(derived);

    await invoke("project", "config", "set", "sddDir", "docs/specs");
    expect(await get()).toBe(join(projectCwd, "docs/specs"));
    await invoke("project", "config", "unset", "sddDir");
    expect(await get()).toBe(derived);
    expect(readJson("config.json")).toEqual({ sddDir: "~/workspace/sdd/" });
  });

  it("keeps `project --po` working", async () => {
    const res = await invoke("project", projectCwd, "--po", "po-legacy");
    expect(res.code).toBe(0);
    expect(readJson("projects.json")[dir]).toEqual({ po: "po-legacy" });
  });
});

describe("hand-edited state files", () => {
  it("a value of the wrong type reads as unset", async () => {
    await named("a non-string agentBin in either file reads as unset instead of throwing", async () => {
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, "projects.json"), JSON.stringify({ [dir]: { agentBin: 5, po: 7 } }));
      writeFileSync(join(stateDir, "config.json"), JSON.stringify({ agentBin: { path: "/x" } }));
      expect(resolveAgentBin(dir, pathWhich)).toEqual({ bin: "/path/claude", layer: "path" });
    });
    resetState();
    await named("project config get-all survives a non-string po", async () => {
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, "projects.json"), JSON.stringify({ [dir]: { po: 7 } }));
      expect((await json("project", "config", "get-all")).data.effective.po).toBe("po-demo");
    });
  });

  it("a malformed state file is never replaced", async () => {
    await named("set and unset refuse to replace a malformed config.json", async () => {
      mkdirSync(stateDir, { recursive: true });
      const file = join(stateDir, "config.json");
      writeFileSync(file, "{ agentBin: oops");
      for (const args of [["set", "agentBin", "/file/claude"], ["unset", "agentBin"]]) {
        const res = await invoke("config", ...args);
        expect(res.code).not.toBe(0);
        expect(`${res.out}\n${res.err}`).toContain("is not a JSON object");
      }
      expect(readFileSync(file, "utf8")).toBe("{ agentBin: oops");
    });
    resetState();
    await named("project config and `project --po` refuse to replace a malformed projects.json", async () => {
      mkdirSync(stateDir, { recursive: true });
      const file = join(stateDir, "projects.json");
      writeFileSync(file, "{ po: oops");
      const writes = [
        ["project", "config", "set", "po", "po-x"],
        ["project", "config", "unset", "po"],
        ["project", projectCwd, "--po", "po-x"],
      ];
      for (const args of writes) {
        const res = await invoke(...args);
        expect(res.code).not.toBe(0);
        expect(`${res.out}\n${res.err}`).toContain("is not a JSON object");
      }
      expect(readFileSync(file, "utf8")).toBe("{ po: oops");
    });
  });

  it("config.json keeps unknown keys, and is not created by unset", async () => {
    await named("set keeps keys this version does not know", async () => {
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, "config.json"), JSON.stringify({ future: true }));
      await invoke("config", "set", "agentBin", "/file/claude");
      expect(readJson("config.json")).toEqual({ future: true, agentBin: "/file/claude" });
    });
    resetState();
    await named("unset with no config.json writes nothing", async () => {
      expect((await invoke("config", "unset", "agentBin")).code).toBe(0);
      expect(existsSync(join(stateDir, "config.json"))).toBe(false);
    });
  });
});
