import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GET, POST, PUT, validateConfig } from "../route";
import { eachCase } from "../../../../../../../lib/__tests__/named-cases";
import { encodeProjectDir } from "../../../../../../../lib/sessions";
import { getProjectConfig } from "../../../../../../../lib/stores/project-store";
import { setUserConfigAsync } from "../../../../../../../lib/stores/user-config-store";
import { scopedEnv } from "../../../../../../../lib/testing/scoped-env";

const errOf = (r: ReturnType<typeof validateConfig>) => (r.ok ? undefined : r.error);
const configOf = (r: ReturnType<typeof validateConfig>) => (r.ok ? r.config : undefined);

describe("validateConfig", () => {
  it("accepts a full config, and one with any key left out or blank", () => {
    eachCase({
      full: { dir: "d", cwd: "/c", po: "po-x", sessions: 2, active: 1, updatedAt: null, path: "/p", agentBin: "/bin/claude", sddDir: "docs/specs" },
      "empty sddDir": { po: "p", sddDir: "" },
      "only po": { po: "p" },
      "no po": { dir: "d", cwd: "/c" },
      "empty po": { po: "" },
      empty: {},
    }, (config) => expect(configOf(validateConfig(config))).toEqual(config));
  });

  it("rejects a body that is not an object, and wrong types", () => {
    const ok = { dir: "d", cwd: "/c", po: "p" };
    eachCase<[body: unknown, error: string | RegExp]>({
      null: [null, /./],
      text: ["x", /./],
      array: [[], /./],
      dir: [{ ...ok, dir: 1 }, "dir must be a string"],
      cwd: [{ ...ok, cwd: 2 }, "cwd must be a string"],
      po: [{ ...ok, po: 3 }, "po must be a string"],
      "null po": [{ ...ok, po: null }, "po must be a string"],
      sessions: [{ ...ok, sessions: "x" }, "sessions must be a number"],
      active: [{ ...ok, active: NaN }, "active must be a number"],
      updatedAt: [{ ...ok, updatedAt: {} }, "updatedAt must be string, number, or null"],
      path: [{ ...ok, path: 5 }, "path must be a string"],
      agentBin: [{ ...ok, agentBin: 7 }, "agentBin must be a string"],
      sddDir: [{ ...ok, sddDir: 7 }, "sddDir must be a string"],
      "null sddDir": [{ ...ok, sddDir: null }, "sddDir must be a string"],
    }, ([body, error]) => {
      const got = errOf(validateConfig(body));
      if (typeof error === "string") expect(got).toBe(error);
      else expect(got).toMatch(error);
    });
  });
});

describe("po and sddDir through the config route", () => {
  const testEnv = scopedEnv();
  const cwd = "/w/demo";
  const dir = encodeProjectDir(cwd);
  const url = "http://localhost/my/api/project/demo/config";
  let home: string;
  let originalHome: string | undefined;

  beforeEach(() => {
    originalHome = process.env.HOME;
    home = mkdtempSync(join(tmpdir(), "use-code-cli-config-route-"));
    testEnv.set("HOME", home);
    const transcripts = join(home, ".claude", "projects", dir);
    mkdirSync(transcripts, { recursive: true });
    writeFileSync(join(transcripts, "s1.jsonl"), JSON.stringify({ type: "user", cwd }) + "\n");
  });

  afterEach(() => {
    testEnv.set("HOME", originalHome);
    rmSync(home, { recursive: true, force: true });
  });

  const send = (method: "POST" | "PUT", body: unknown) =>
    (method === "POST" ? POST : PUT)(new Request(url, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }));
  const read = async () => (await GET(new Request(url))).json();

  it("GET returns the effective defaults when unset", async () => {
    expect(await read()).toEqual({ success: true, data: { effective: { po: "po-demo", sddDir: "/w/demo/.sdd", sddDirSource: "default" } } });
  });

  for (const method of ["POST", "PUT"] as const) {
    it(`${method} saves the raw value, and returns it with the effective path`, async () => {
      const expected = {
        success: true,
        data: { po: "po-x", sddDir: "docs/specs", effective: { po: "po-x", sddDir: "/w/demo/docs/specs", sddDirSource: "project" } },
      };
      const res = await send(method, { po: "po-x", sddDir: "docs/specs" });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(expected);
      expect(await read()).toEqual(expected);
      expect(getProjectConfig(dir)).toEqual({ po: "po-x", sddDir: "docs/specs" });
    });
  }

  it("an empty string clears it, and leaving it out keeps it", async () => {
    await send("POST", { po: "po-x", sddDir: "docs/specs" });
    await send("POST", { po: "po-y" });
    expect((await read()).data.effective.sddDir).toBe("/w/demo/docs/specs");
    const cleared = await (await send("POST", { po: "po-y", sddDir: "" })).json();
    expect(cleared.data).toEqual({ po: "po-y", effective: { po: "po-y", sddDir: "/w/demo/.sdd", sddDirSource: "default" } });
  });

  it("with a machine-wide sddDir, the effective default is its subfolder named after the project", async () => {
    await setUserConfigAsync("sddDir", "~/workspace/sdd/");
    const derived = join(home, "workspace/sdd/demo");
    expect((await read()).data).toEqual({ effective: { po: "po-demo", sddDir: derived, sddDirSource: "user-config" } });
    const own = await (await send("POST", { sddDir: "specs" })).json();
    expect(own.data.effective.sddDir).toBe("/w/demo/specs");
    const cleared = await (await send("POST", { sddDir: "" })).json();
    expect(cleared.data).toEqual({ effective: { po: "po-demo", sddDir: derived, sddDirSource: "user-config" } });
  });

  it("saving sddDir with an empty or missing po stores no po", async () => {
    for (const body of [{ po: "", sddDir: "specs" }, { sddDir: "specs" }]) {
      const res = await send("POST", body);
      expect(res.status).toBe(200);
      expect((await res.json()).data.effective).toEqual({ po: "po-demo", sddDir: "/w/demo/specs", sddDirSource: "project" });
      expect(getProjectConfig(dir)).toEqual({ sddDir: "specs" });
    }
  });

  it("a blank po removes the stored one, and a missing po keeps it", async () => {
    await send("POST", { po: "po-x", agentBin: "/bin/x" });
    await send("POST", { sddDir: "specs" });
    expect(getProjectConfig(dir)).toEqual({ po: "po-x", agentBin: "/bin/x", sddDir: "specs" });
    await send("POST", { po: " ", sddDir: "" });
    expect(getProjectConfig(dir)).toEqual({ agentBin: "/bin/x" });
  });

  it("a blank agentBin is never stored, and removes a stored one", async () => {
    await send("POST", { po: "po-x", agentBin: "", sddDir: "" });
    expect(getProjectConfig(dir)).toEqual({ po: "po-x" });
    await send("POST", { agentBin: "/bin/x" });
    await send("POST", { agentBin: " " });
    expect(getProjectConfig(dir)).toEqual({ po: "po-x" });
  });

  it("a non-string value is a 400 and writes nothing", async () => {
    const res = await send("POST", { po: "po-x", sddDir: 7 });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ success: false, error: "sddDir must be a string" });
    expect(getProjectConfig(dir)).toEqual({});
  });
});
