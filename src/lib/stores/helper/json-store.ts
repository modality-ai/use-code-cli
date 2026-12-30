import {
  closeSync,
  copyFileSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { withLock } from "../../file-lock";
import { prettyJsonFile } from "../../output/json";
import { useCodeCliDir } from "../../state-paths";
import type { Store, StoreSnapshot } from "./store-type";

interface JsonStoreOptions<T> {
  /** File name inside ~/.use-code-cli, e.g. "config.json". */
  name: string;
  /** Lock file name inside ~/.use-code-cli. */
  lock: string;
  /** The decoded file content as T, or undefined when it has the wrong shape. */
  parse: (value: unknown) => T | undefined;
  empty: () => T;
  /** Finishes "<path> is not …" in the corrupt message, e.g. "a JSON object". */
  expected: string;
  /** What is written to the file; defaults to the value itself. */
  encode?: (value: T) => unknown;
  /**
   * Keep `<name>.bak` with the previous content on every write. A corrupt file
   * is then moved aside as `<stem>.corrupt.<time>.<id>.json` and the backup is
   * restored in its place.
   */
  backup?: boolean;
  /** "reset" is for disposable caches only: a corrupt file is treated as empty and replaced. */
  onCorrupt?: "refuse" | "reset";
  /** How long a lock left by a crashed process blocks others (file-lock default otherwise). */
  lockStaleMs?: number;
}

type Parsed<T> =
  | { ok: true; data: T; raw: string | undefined }
  | { ok: false; reason: string; raw: string | undefined };

/** The one Store<T> implementation: every store in src/lib/stores is made here. */
export function createJsonStore<T>(options: JsonStoreOptions<T>): Store<T> {
  const encode = options.encode ?? ((value: T) => value);
  const path = () => join(useCodeCliDir(), options.name);
  const backupPath = () => `${path()}.bak`;
  const lockPath = () => join(useCodeCliDir(), options.lock);

  function parseFile(file: string): Parsed<T> {
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, data: options.empty(), raw: undefined };
      return { ok: false, reason: `${file} cannot be read: ${(error as Error).message}`, raw: undefined };
    }
    if (!raw.trim()) return { ok: true, data: options.empty(), raw };
    let data: T | undefined;
    try {
      data = options.parse(JSON.parse(raw));
    } catch {
      data = undefined;
    }
    if (data === undefined) return { ok: false, reason: `${file} is not ${options.expected}; fix or delete it first`, raw };
    return { ok: true, data, raw };
  }

  /**
   * Copy the corrupt file aside and put the backup's content in its place, so
   * the next read finds the recovered data rather than a missing file.
   */
  function restoreFromBackup(corruptRaw: string, backupRaw: string): void {
    const file = path();
    const stem = options.name.replace(/\.json$/, "");
    try {
      // Reads take no lock: a writer may have replaced the corrupt file since it was read.
      if (readFileSync(file, "utf8") !== corruptRaw) return;
      // Copy, not rename: if the restore then fails, the file stays put and still reads as corrupt.
      copyFileSync(file, join(useCodeCliDir(), `${stem}.corrupt.${Date.now()}.${crypto.randomUUID()}.json`));
      replaceFile(backupRaw);
    } catch {
      // Best effort: the backup is still used for this read.
    }
  }

  function load(): StoreSnapshot<T> {
    const primary = parseFile(path());
    if (primary.ok) return { data: primary.data, state: "ok" };
    if (options.backup) {
      const backup = parseFile(backupPath());
      // A missing or blank backup is no recovery: an empty store would replace the user's data.
      if (backup.ok && backup.raw?.trim()) {
        if (primary.raw !== undefined) restoreFromBackup(primary.raw, backup.raw);
        return { data: backup.data, state: "recovered" };
      }
    }
    return { data: options.empty(), state: "corrupt", problem: primary.reason };
  }

  /** Temp file, fsync, rename: a crash leaves the old content or the new, never half. */
  function replaceFile(content: string, keepBackup = false): void {
    const dir = useCodeCliDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path();
    const tmp = `${file}.tmp.${process.pid}.${crypto.randomUUID()}`;
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (keepBackup) keepPreviousAsBackup(file);
    renameSync(tmp, file);
    syncDirectory(dir);
  }

  /** Copy then rename, so a crash mid-copy never leaves a half `.bak` to recover from. */
  function keepPreviousAsBackup(file: string): void {
    const tmp = `${backupPath()}.tmp.${process.pid}.${crypto.randomUUID()}`;
    try {
      copyFileSync(file, tmp);
      renameSync(tmp, backupPath());
    } catch {
      // First write: no previous content to keep.
    }
  }

  function write(value: T): void {
    replaceFile(prettyJsonFile(encode(value)), options.backup);
  }

  async function update(fn: (current: T) => T | Promise<T>): Promise<void> {
    const lockOptions = options.lockStaleMs === undefined ? {} : { staleMs: options.lockStaleMs };
    await withLock(lockPath(), async () => {
      const snapshot = load();
      if (snapshot.state === "corrupt" && options.onCorrupt !== "reset") throw new Error(snapshot.problem);
      // Serialize before fn runs: fn may mutate the data in place.
      const before = prettyJsonFile(snapshot.data);
      const next = await fn(snapshot.data);
      if (prettyJsonFile(next) !== before) write(next);
    }, lockOptions);
  }

  return { path, load, read: () => load().data, write, update };
}

/** Make the rename itself durable. Best effort: macOS rejects directory fsync on some filesystems. */
function syncDirectory(dir: string): void {
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Metadata durability is best effort.
  }
}

/** `parse` for a store kept as one JSON object. */
export function asJsonObject<T extends object>(value: unknown): T | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as T;
}
