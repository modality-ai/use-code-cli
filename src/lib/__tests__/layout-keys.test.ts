import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bindingLabel,
  bindingMatches,
  clearKeysLastGood,
  keysPath,
  loadKeys,
  parseKeys,
  validateKeys,
} from "../layout/keys";
import { dispatchKey, ESCAPE_HATCH, isEscapeHatch } from "../layout/keys-client";
import { getUiCommand, uiCommandNames, UI_COMMANDS } from "../layout/ui-commands";

let home: string;
const originalHome = process.env.HOME;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "layout-keys-"));
  process.env.HOME = home;
  clearKeysLastGood();
});

afterEach(async () => {
  process.env.HOME = originalHome;
  clearKeysLastGood();
  await rm(home, { recursive: true, force: true });
});

const writeKeys = async (value: unknown) => {
  await mkdir(join(home, ".use-code-cli"), { recursive: true });
  await writeFile(keysPath(), typeof value === "string" ? value : JSON.stringify(value));
};

describe("keys.json is data, never code", () => {
  it("accepts a plain key -> command name binding", () => {
    const parsed = parseKeys(JSON.stringify({ version: 1, bindings: [{ key: "k", ctrl: true, command: "layout.reset" }] }));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.keys.bindings[0]).toMatchObject({ key: "k", ctrl: true, command: "layout.reset" });
  });

  it.each([
    ["a call", "run()"],
    ["a template", "`eval`"],
    ["a url", "javascript:alert(1)"],
    ["an import", "import:x"],
    ["a path with a slash", "../../evil"],
  ])("rejects %s in the command field", (_what, command) => {
    const parsed = validateKeys({ version: 1, bindings: [{ key: "k", command }] });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.issues.some((i) => i.path.endsWith(".command"))).toBe(true);
  });

  it("rejects unknown fields instead of ignoring them", () => {
    const parsed = validateKeys({ version: 1, bindings: [{ key: "k", command: "layout.reset", script: "x()" }] });
    expect(parsed.ok).toBe(false);
  });

  it("rejects a wrong version and non-boolean modifiers", () => {
    expect(validateKeys({ version: 2, bindings: [] }).ok).toBe(false);
    expect(validateKeys({ version: 1, bindings: [{ key: "k", ctrl: "yes", command: "layout.reset" }] }).ok).toBe(false);
  });

  it("reports invalid JSON as an issue, not a throw", () => {
    const parsed = parseKeys("{nope");
    expect(parsed.ok).toBe(false);
  });
});

describe("loadKeys", () => {
  it("a missing file means the built-in keys, and writes nothing", () => {
    const loaded = loadKeys();
    expect(loaded.source).toBe("builtin");
    expect(loaded.keys.bindings).toEqual([]);
    expect(existsSync(join(home, ".use-code-cli"))).toBe(false);
  });

  it("reads a valid file", async () => {
    await writeKeys({ version: 1, bindings: [{ key: "j", alt: true, command: "layout.show" }] });
    expect(loadKeys()).toMatchObject({ source: "file", keys: { bindings: [{ command: "layout.show" }] } });
  });

  it("a bad file keeps the last good bindings and writes keys.error", async () => {
    await writeKeys({ version: 1, bindings: [{ key: "j", alt: true, command: "layout.show" }] });
    expect(loadKeys().source).toBe("file");
    await writeKeys({ version: 1, bindings: [{ key: "k", command: "run()" }] });
    const loaded = loadKeys();
    expect(loaded.source).toBe("last-good");
    expect(loaded.keys.bindings[0]?.command).toBe("layout.show");
    expect(loaded.error).toContain("bindings[0].command");
    expect(existsSync(join(home, ".use-code-cli", "keys.error"))).toBe(true);
    expect(readFileSync(join(home, ".use-code-cli", "keys.error"), "utf8")).toContain("bindings[0].command");
  });
});

describe("dispatchKey", () => {
  const event = (over: Record<string, unknown>) => ({
    key: "k",
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    preventDefault: mock(() => {}),
    stopPropagation: mock(() => {}),
    ...over,
  });

  it("the escape hatch is Ctrl+Alt+Shift+Esc and is not in keys.json", () => {
    expect(isEscapeHatch(event({ key: "Escape", ctrlKey: true, altKey: true, shiftKey: true }))).toBe(true);
    expect(isEscapeHatch(event({ key: "Escape", ctrlKey: true, altKey: true }))).toBe(false);
    expect(ESCAPE_HATCH.key).toBe("escape");
    // No binding can shadow it: the hatch is checked before the file.
    const onEscapeHatch = mock(() => {});
    const e = event({ key: "Escape", ctrlKey: true, altKey: true, shiftKey: true });
    expect(dispatchKey(e, { bindings: [], onEscapeHatch })).toEqual({ ran: "escape-hatch" });
    expect(onEscapeHatch).toHaveBeenCalledTimes(1);
    expect(e.preventDefault).toHaveBeenCalled();
  });

  it("runs a bound command", () => {
    const reload = mock(() => {});
    const e = event({ key: "k", ctrl: true, ctrlKey: true });
    expect(dispatchKey(e, { bindings: [{ key: "k", ctrl: true, command: "layout.show" }], reload })).toEqual({ ran: "layout.show" });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(e.preventDefault).toHaveBeenCalled();
  });

  it("an unknown command name is inert, never evaluated", () => {
    const e = event({ key: "k" });
    expect(dispatchKey(e, { bindings: [{ key: "k", command: "not-a-command" }] })).toBeNull();
    expect(e.preventDefault).not.toHaveBeenCalled();
  });

  it("ignores a non-matching modifier", () => {
    const e = event({ key: "k", ctrlKey: true });
    expect(dispatchKey(e, { bindings: [{ key: "k", command: "layout.show" }] })).toBeNull();
  });
});

describe("the command table", () => {
  it("has unique, code-free names", () => {
    const names = uiCommandNames();
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n).toMatch(/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)?$/);
  });

  it("resolves names and rejects anything else", () => {
    expect(getUiCommand(UI_COMMANDS[0]!.name)?.name).toBe(UI_COMMANDS[0]!.name);
    expect(getUiCommand("run()")).toBeUndefined();
    expect(getUiCommand("layout.nope")).toBeUndefined();
  });
});

describe("labels", () => {
  it("formats a binding for people", () => {
    expect(bindingLabel({ key: "k", ctrl: true, alt: true })).toBe("Ctrl+Alt+K");
    expect(bindingLabel({ key: "escape", ctrl: true, alt: true, shift: true })).toBe("Ctrl+Alt+Shift+Escape");
  });

  it("matches keys case-insensitively", () => {
    expect(bindingMatches({ key: "K", command: "x" }, { key: "k" })).toBe(true);
  });
});
