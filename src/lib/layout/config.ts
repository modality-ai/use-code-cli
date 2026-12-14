import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useCodeCliDir } from "../state-paths";
import { formatIssues, parseLayout, type LayoutParseResult } from "./validate";
import type { LayoutDocument, UiSettings } from "./types";
import { defaultLayout } from "./default-layout";

/**
 * Layout and settings files under ~/.use-code-cli.
 *
 * Rules (plan §3.2): a missing file falls back to the built-in default and is
 * never written; an invalid file is rejected, its text is kept in the last-good
 * map, and the problem is written to `<name>.error` so the page can offer
 * "open .error" and "back to the default interface".
 */

export interface LoadedLayout {
  layout: LayoutDocument;
  /** "file" = read from disk; "builtin" = the default in code. */
  source: "file" | "builtin" | "last-good";
  /** Validation problems of the file that was rejected, one line each. */
  error?: string;
  /** Path of the .error file written for a rejected layout. */
  errorPath?: string;
}

const lastGood = new Map<string, LayoutDocument>();

export function layoutsDir(): string {
  return join(useCodeCliDir(), "layouts");
}

export function layoutPath(name: string): string {
  return join(layoutsDir(), `${name}.json`);
}

export function settingsPath(): string {
  return join(useCodeCliDir(), "settings.json");
}

/** Read settings.json; a missing or broken file is just "no settings". */
export function readSettings(): UiSettings {
  try {
    const parsed = JSON.parse(readFileSync(settingsPath(), "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null) return {};
    const { layout, theme } = parsed as UiSettings;
    return {
      ...(typeof layout === "string" && layout ? { layout } : {}),
      ...(theme === "light" || theme === "dark" ? { theme } : {}),
    };
  } catch {
    return {};
  }
}

/** The name of the active layout (settings.json, else "default"). */
export function activeLayoutName(): string {
  return readSettings().layout ?? "default";
}

/**
 * A broken file does not take the interface down: the previous good version
 * (this process, else the built-in default) is served and the error recorded.
 */
export function loadLayout(name: string): LoadedLayout {
  const path = layoutPath(name);
  if (!existsSync(path)) {
    const prior = lastGood.get(name);
    if (prior) return { layout: prior, source: "last-good" };
    return { layout: defaultLayout, source: "builtin" };
  }
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    const fallback = lastGood.get(name) ?? defaultLayout;
    return { layout: fallback, source: "last-good", error: `could not read ${path}: ${(err as Error).message}` };
  }
  const parsed: LayoutParseResult = parseLayout(text);
  if (parsed.ok) {
    lastGood.set(name, parsed.layout);
    return { layout: parsed.layout, source: "file" };
  }
  const error = formatIssues(parsed.issues);
  const errorPath = writeErrorFile(name, error);
  const fallback = lastGood.get(name) ?? defaultLayout;
  return { layout: fallback, source: "last-good", error, errorPath };
}

/** The .error file beside the layout: what was wrong, not a copy of the bad file. */
function writeErrorFile(name: string, error: string): string | undefined {
  const path = join(layoutsDir(), `${name}.error`);
  try {
    mkdirSync(layoutsDir(), { recursive: true });
    writeFileSync(path, `${new Date().toISOString()}\n${error}\n`);
    return path;
  } catch {
    return undefined;
  }
}

/** The whole active interface config: layout plus theme. */
export function loadUiConfig(): LoadedLayout & { theme: "light" | "dark" | undefined } {
  const settings = readSettings();
  const loaded = loadLayout(settings.layout ?? "default");
  return { ...loaded, theme: settings.theme };
}

/** Keep a cloned layout: writes layouts/<name>.json (the one place we create files). */
export function writeLayout(layout: LayoutDocument): string {
  mkdirSync(layoutsDir(), { recursive: true });
  const path = layoutPath(layout.name);
  writeFileSync(path, `${JSON.stringify(layout, null, 2)}\n`);
  return path;
}

/** Point settings.json at a layout (merged over what is already there). */
export function setActiveLayout(name: string): void {
  const current = (() => {
    try {
      return JSON.parse(readFileSync(settingsPath(), "utf8")) as Record<string, unknown>;
    } catch {
      return {};
    }
  })();
  mkdirSync(useCodeCliDir(), { recursive: true });
  writeFileSync(settingsPath(), `${JSON.stringify({ ...current, layout: name }, null, 2)}\n`);
}

/** Test hook: forget the last-good versions between cases. */
export function clearLastGood(): void {
  lastGood.clear();
}
