import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useCodeCliDir } from "../state-paths";

/**
 * keys.json: keyboard shortcut -> command name.
 *
 * A binding is only ever a command NAME. The interface resolves that name in
 * its own command table (see ui-commands.ts) - keys.json cannot name code, a
 * module, a URL or an expression, so it is data, never an entry point for
 * running arbitrary code (plan §7, survey Q-keys).
 *
 * Rules mirror the other UI files (plan §3.2): a missing file means no custom
 * bindings (only the built-in keys), and an invalid file keeps the last good
 * bindings while the problem is written to keys.error.
 *
 * The escape hatch (Ctrl+Alt+Shift+Esc) is deliberately NOT in this file: it
 * is hardcoded and cannot be rebound (plan §4).
 */

export const KEYS_FILENAME = "keys.json";

export function keysPath(): string {
  return join(useCodeCliDir(), KEYS_FILENAME);
}

/** A key combination, matched against a browser KeyboardEvent. */
export interface KeyBinding {
  /** lowercase `e.key` ("k") or a named key ("escape", "arrowup"). */
  key: string;
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
  meta?: boolean;
  /** The command this key runs (resolved by the command table). */
  command: string;
}

export interface KeysDocument {
  version: 1;
  bindings: KeyBinding[];
}

export interface KeysIssue {
  path: string;
  message: string;
}

export type KeysParseResult =
  | { ok: true; keys: KeysDocument }
  | { ok: false; issues: KeysIssue[] };

export interface LoadedKeys {
  keys: KeysDocument;
  /** "file" = read from disk; "builtin" = no file; "last-good" = a bad file kept the previous bindings. */
  source: "file" | "builtin" | "last-good";
  error?: string;
  errorPath?: string;
}

/** What is allowed in a `command` field: a bare command name ("layout.reset"), nothing else. */
const COMMAND_NAME = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)*$/;

/**
 * Rejected on purpose, even though they look like command names: a binding is
 * a name, and these are the shapes a name would need to become code.
 */
const CODE_SHAPES = /[`${}()[\];<>'"\\|&]|eval|javascript:|import|require|exec/;

const MODIFIERS = ["ctrl", "alt", "shift", "meta"] as const;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function checkBinding(value: unknown, path: string, issues: KeysIssue[]): void {
  if (!isObject(value)) {
    issues.push({ path, message: "expected an object like { key: \"k\", ctrl: true, command: \"layout.reset\" }" });
    return;
  }
  if (typeof value.key !== "string" || value.key.trim() === "") {
    issues.push({ path: `${path}.key`, message: "expected a non-empty key name" });
  }
  for (const m of MODIFIERS) {
    if (value[m] !== undefined && typeof value[m] !== "boolean") {
      issues.push({ path: `${path}.${m}`, message: "expected a boolean" });
    }
  }
  if (typeof value.command !== "string" || value.command.trim() === "") {
    issues.push({ path: `${path}.command`, message: "expected a command name" });
  } else if (!COMMAND_NAME.test(value.command)) {
    issues.push({ path: `${path}.command`, message: `"${value.command}" is not a command name (letters, digits and dashes only)` });
  } else if (CODE_SHAPES.test(value.command)) {
    issues.push({ path: `${path}.command`, message: "bindings resolve to commands, never code" });
  }
  // Unknown keys are rejected rather than ignored: a typo like "cmd" or an
  // attempt to smuggle "handler"/"script" should be an error, not a silent miss.
  for (const key of Object.keys(value)) {
    if (key !== "key" && !(MODIFIERS as readonly string[]).includes(key) && key !== "command") {
      issues.push({ path: `${path}.${key}`, message: `unknown field "${key}" (a binding is key + modifiers + command)` });
    }
  }
}

export function validateKeys(value: unknown): KeysParseResult {
  const issues: KeysIssue[] = [];
  if (!isObject(value)) return { ok: false, issues: [{ path: "", message: "expected a keys object" }] };
  if (value.version !== 1) issues.push({ path: "version", message: "expected 1" });
  if (!Array.isArray(value.bindings)) {
    issues.push({ path: "bindings", message: "expected an array" });
  } else {
    value.bindings.forEach((b, i) => checkBinding(b, `bindings[${i}]`, issues));
  }
  if (issues.length) return { ok: false, issues };
  return { ok: true, keys: { version: 1, bindings: value.bindings as KeyBinding[] } };
}

export function parseKeys(text: string): KeysParseResult {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    return { ok: false, issues: [{ path: "", message: `invalid JSON: ${(err as Error).message}` }] };
  }
  return validateKeys(value);
}

const EMPTY_KEYS: KeysDocument = { version: 1, bindings: [] };

let lastGood: KeysDocument | undefined;

export function loadKeys(): LoadedKeys {
  const path = keysPath();
  if (!existsSync(path)) return { keys: lastGood ?? EMPTY_KEYS, source: lastGood ? "last-good" : "builtin" };
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    return { keys: lastGood ?? EMPTY_KEYS, source: "last-good", error: `could not read ${path}: ${(err as Error).message}` };
  }
  const parsed = parseKeys(text);
  if (parsed.ok) {
    lastGood = parsed.keys;
    return { keys: parsed.keys, source: "file" };
  }
  const error = parsed.issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("\n");
  const errorPath = writeKeysError(error);
  return { keys: lastGood ?? EMPTY_KEYS, source: "last-good", error, errorPath };
}

function writeKeysError(error: string): string | undefined {
  const path = join(useCodeCliDir(), "keys.error");
  try {
    mkdirSync(useCodeCliDir(), { recursive: true });
    writeFileSync(path, `${new Date().toISOString()}\n${error}\n`);
    return path;
  } catch {
    return undefined;
  }
}

/** Test hook: forget the last-good bindings between cases. */
export function clearKeysLastGood(): void {
  lastGood = undefined;
}

/** Normalize a KeyboardEvent's key for matching ("K" with shift -> "k"). */
export function normalizeKey(raw: string): string {
  return raw.toLowerCase();
}

/** True when a keyboard event (or a plain descriptor) matches a binding. */
export function bindingMatches(
  binding: KeyBinding,
  event: { key: string; ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean; metaKey?: boolean },
): boolean {
  return (
    normalizeKey(event.key) === normalizeKey(binding.key) &&
    !!binding.ctrl === !!event.ctrlKey &&
    !!binding.alt === !!event.altKey &&
    !!binding.shift === !!event.shiftKey &&
    !!binding.meta === !!event.metaKey
  );
}

/** "ctrl-alt-k" -> a binding (modifiers in any order, last part = key); null when malformed. */
export function parseKeyCombo(combo: string): Pick<KeyBinding, "key" | "ctrl" | "alt" | "shift" | "meta"> | null {
  const parts = combo.toLowerCase().split(/[-+]/).filter(Boolean);
  if (parts.length === 0) return null;
  const key = parts[parts.length - 1]!;
  const mods = new Set(parts.slice(0, -1));
  if ([...mods].some((m) => !["ctrl", "alt", "shift", "meta"].includes(m))) return null;
  return { key, ctrl: mods.has("ctrl"), alt: mods.has("alt"), shift: mods.has("shift"), meta: mods.has("meta") };
}

/** Human label for a binding ("Ctrl+Alt+K"), for the docs and error text. */
export function bindingLabel(b: Pick<KeyBinding, "key" | "ctrl" | "alt" | "shift" | "meta">): string {
  const parts = [b.ctrl && "Ctrl", b.alt && "Alt", b.shift && "Shift", b.meta && "Meta", b.key.length === 1 ? b.key.toUpperCase() : b.key.replace(/^./, (c) => c.toUpperCase())];
  return parts.filter(Boolean).join("+");
}
