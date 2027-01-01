import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askShell, lookUpAgent } from "../agent-lookup";
import { setUserConfigAsync, unsetUserConfigAsync } from "../stores/user-config-store";
import { scopedEnv } from "../testing/scoped-env";

const testEnv = scopedEnv();
const parent = mkdtempSync(join(tmpdir(), "ucc-agent-lookup-"));
afterAll(() => rmSync(parent, { recursive: true, force: true }));

let home = "";
const PATH = "/usr/bin:/bin";
const profile = (text: string) => writeFileSync(join(home, ".bash_profile"), text);
async function lookUp(agentBin: string, path = PATH) {
  await setUserConfigAsync("agentBin", agentBin);
  return lookUpAgent(path);
}
beforeEach(() => {
  home = mkdtempSync(join(parent, "home-"));
  testEnv.set("HOME", home);
  profile("alias open-yolo='claude --yolo'\nmy-agent() { claude; }\n");
});

describe("lookUpAgent", () => {
  it("finds an alias and a function that the login shell knows", async () => {
    expect(await lookUp("open-yolo")).toBe("found");
    expect(await lookUp("my-agent")).toBe("found");
  });

  it("finds a file on PATH or by its path, without the shell", async () => {
    const bin = join(home, "my bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "agent-x"), "#!/bin/sh\n", { mode: 0o755 });
    profile("exit 7\n");
    expect(await lookUp("agent-x", `${bin}:${PATH}`)).toBe("found");
    for (const path of [join(bin, "agent-x"), `'${join(bin, "agent-x")}'`, "~/my bin/agent-x"]) expect(await lookUp(path)).toBe("found");
  });

  it("misses an unknown name, a path without a file, and claude when nothing is set", async () => {
    expect(await lookUp("no-such-agent")).toBe("missing");
    expect(await lookUp("/no/such/agent")).toBe("missing");
    await unsetUserConfigAsync("agentBin");
    expect(await lookUpAgent(PATH)).toBe("missing");
  });

  it("does not guess: a slow or broken profile, or a path relative to a project", async () => {
    profile("sleep 30\n");
    expect(await askShell("open-yolo", PATH, 300)).toBe("unknown");
    profile("exit 7\n");
    expect(await lookUp("open-yolo")).toBe("unknown");
    expect(await lookUp("tools/agent")).toBe("unknown");
  });

  it("never runs the name as shell text", async () => {
    const mark = join(home, "ran");
    expect(await askShell(`x; touch ${mark}`, PATH)).toBe("missing");
    expect(await askShell(`$(touch ${mark})`, PATH)).toBe("missing");
    expect(existsSync(mark)).toBe(false);
  });
});
