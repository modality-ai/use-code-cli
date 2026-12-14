import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  activeLayoutName,
  clearLastGood,
  layoutPath,
  loadLayout,
  loadUiConfig,
  readSettings,
  setActiveLayout,
  writeLayout,
} from "../layout/config";
import { defaultLayout } from "../layout/default-layout";

let home: string;
const originalHome = process.env.HOME;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "layout-config-"));
  process.env.HOME = home;
  clearLastGood();
});

afterEach(async () => {
  process.env.HOME = originalHome;
  clearLastGood();
  await rm(home, { recursive: true, force: true });
});

const write = async (name: string, text: string) => {
  await mkdir(join(home, ".use-code-cli", "layouts"), { recursive: true });
  await writeFile(layoutPath(name), text);
};

describe("loadLayout", () => {
  it("a missing file falls back to the built-in default and writes nothing", () => {
    const loaded = loadLayout("default");
    expect(loaded).toMatchObject({ source: "builtin", layout: defaultLayout });
    expect(existsSync(join(home, ".use-code-cli"))).toBe(false);
  });

  it("reads a valid file", async () => {
    const mine = { ...defaultLayout, name: "mine" };
    await write("mine", JSON.stringify(mine));
    expect(loadLayout("mine")).toMatchObject({ source: "file", layout: { name: "mine" } });
  });

  it("a broken file keeps the previous good version and writes <name>.error", async () => {
    await write("mine", JSON.stringify({ ...defaultLayout, name: "mine" }));
    expect(loadLayout("mine").source).toBe("file");
    await write("mine", "{ broken");
    const loaded = loadLayout("mine");
    expect(loaded.source).toBe("last-good");
    expect(loaded.layout.name).toBe("mine");
    expect(loaded.error).toStartWith("invalid JSON:");
    expect(loaded.errorPath).toBe(join(home, ".use-code-cli", "layouts", "mine.error"));
    expect(readFileSync(loaded.errorPath!, "utf8")).toContain("invalid JSON:");
  });

  it("a broken file with no previous version falls back to the default", async () => {
    await write("mine", JSON.stringify({ name: "mine", version: 1, root: { type: "grid", id: "g" } }));
    const loaded = loadLayout("mine");
    expect(loaded.source).toBe("last-good");
    expect(loaded.layout).toBe(defaultLayout);
    expect(loaded.error).toContain("root.type");
  });
});

describe("settings", () => {
  it("a missing or broken settings.json is just no settings", async () => {
    expect(readSettings()).toEqual({});
    await mkdir(join(home, ".use-code-cli"), { recursive: true });
    await writeFile(join(home, ".use-code-cli", "settings.json"), "not json");
    expect(readSettings()).toEqual({});
  });

  it("ignores unknown theme values and keeps the known ones", async () => {
    await mkdir(join(home, ".use-code-cli"), { recursive: true });
    await writeFile(join(home, ".use-code-cli", "settings.json"), JSON.stringify({ layout: "x", theme: "neon", other: 1 }));
    expect(readSettings()).toEqual({ layout: "x" });
  });

  it("setActiveLayout merges instead of clobbering other settings", async () => {
    await mkdir(join(home, ".use-code-cli"), { recursive: true });
    await writeFile(join(home, ".use-code-cli", "settings.json"), JSON.stringify({ theme: "dark" }));
    setActiveLayout("compact");
    expect(JSON.parse(readFileSync(join(home, ".use-code-cli", "settings.json"), "utf8"))).toEqual({ theme: "dark", layout: "compact" });
    expect(activeLayoutName()).toBe("compact");
    expect(loadUiConfig().theme).toBe("dark");
  });
});

describe("writeLayout", () => {
  it("creates the layouts dir and a readable file", async () => {
    const path = writeLayout({ ...defaultLayout, name: "clone" });
    expect(path).toBe(layoutPath("clone"));
    expect(loadLayout("clone")).toMatchObject({ source: "file", layout: { name: "clone" } });
  });
});
