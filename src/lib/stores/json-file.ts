import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withLock } from "../file-lock";
import { prettyJsonFile } from "../output/json";
import { useCodeCliDir } from "../state-paths";

/**
 * One JSON state file in ~/.use-code-cli, read-modify-written under its own lock.
 *
 * Every store shares these rules, so none of them can drift:
 * - a missing or blank file reads as `empty()`;
 * - writes go to a temp file and are renamed into place, so a crash never leaves half a file;
 * - `update` refuses to overwrite a file it cannot parse (unless `onCorrupt: "reset"`),
 *   so a hand-edit typo is reported instead of silently wiping the user's data.
 */
export interface JsonFileOptions<T> {
  /** File name inside ~/.use-code-cli, e.g. "config.json". */
  name: string;
  /** Lock file name inside ~/.use-code-cli. */
  lock: string;
  /** The parsed JSON as T, or undefined when it has the wrong shape. */
  parse: (value: unknown) => T | undefined;
  empty: () => T;
  /** Finishes "<path> is not …" in the refusal message, e.g. "a JSON object". */
  expected: string;
  /** "reset" is for disposable caches only: a corrupt file is treated as empty and replaced. */
  onCorrupt?: "refuse" | "reset";
}

export interface JsonFile<T> {
  path(): string;
  /** Never throws: an unreadable or malformed file reads as empty. */
  read(): T;
  /** Atomic write without the lock, for a value nothing else read-modify-writes. */
  write(value: T): void;
  /**
   * Under the lock: read strictly, pass the data to `fn`, write what it returns.
   * The file is left untouched when `fn` returns the same content.
   */
  update(fn: (current: T) => T | Promise<T>): Promise<void>;
}

type ReadResult<T> = { ok: true; data: T } | { ok: false; reason: string };

export function jsonFile<T>(options: JsonFileOptions<T>): JsonFile<T> {
  const path = () => join(useCodeCliDir(), options.name);
  const lockPath = () => join(useCodeCliDir(), options.lock);

  function load(): ReadResult<T> {
    let raw: string;
    try {
      raw = readFileSync(path(), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, data: options.empty() };
      return { ok: false, reason: `${path()} cannot be read: ${(error as Error).message}` };
    }
    if (!raw.trim()) return { ok: true, data: options.empty() };
    let parsed: T | undefined;
    try {
      parsed = options.parse(JSON.parse(raw));
    } catch {
      parsed = undefined;
    }
    if (parsed === undefined) return { ok: false, reason: `${path()} is not ${options.expected}; fix or delete it first` };
    return { ok: true, data: parsed };
  }

  function write(value: T): void {
    mkdirSync(useCodeCliDir(), { recursive: true });
    const tmp = `${path()}.tmp.${process.pid}`;
    writeFileSync(tmp, prettyJsonFile(value));
    renameSync(tmp, path());
  }

  function read(): T {
    const result = load();
    return result.ok ? result.data : options.empty();
  }

  function loadForUpdate(): T {
    const result = load();
    if (result.ok) return result.data;
    if (options.onCorrupt === "reset") return options.empty();
    throw new Error(result.reason);
  }

  async function update(fn: (current: T) => T | Promise<T>): Promise<void> {
    await withLock(lockPath(), async () => {
      const current = loadForUpdate();
      // Serialize before fn runs: fn may mutate `current` in place.
      const before = prettyJsonFile(current);
      const next = await fn(current);
      if (prettyJsonFile(next) !== before) write(next);
    });
  }

  return { path, read, write, update };
}

/** `parse` for a store kept as one JSON object. */
export function asJsonObject<T extends object>(value: unknown): T | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as T;
}
