/**
 * The contract every store in src/lib/stores is built on: one JSON file in
 * ~/.use-code-cli holding a value of type T. Each store module exports its
 * instance as `<name>Store: Store<T>` (e.g. `projectStore`), plus domain
 * functions for anything beyond a plain read or update.
 */

/**
 * - ok: the file was missing, blank or valid.
 * - recovered: the file was corrupt; it was moved aside and its `.bak` snapshot restored in its place.
 * - corrupt: the file is unusable; `data` is empty and writes are refused.
 */
export type StoreState = "ok" | "recovered" | "corrupt";

export interface StoreSnapshot<T> {
  data: T;
  state: StoreState;
  /** Why the file is corrupt, phrased for the user; set only when state is "corrupt". */
  problem?: string;
}

export interface Store<T> {
  /** Absolute path of the backing file. */
  path(): string;
  /** Read the file and say how healthy it was. Never throws. */
  load(): StoreSnapshot<T>;
  /** load().data: a corrupt file reads as empty. */
  read(): T;
  /**
   * Replace the file atomically (temp file, fsync, rename). Takes no lock:
   * use it alone only for a value nothing else read-modify-writes, or inside
   * the caller's own lock.
   */
  write(value: T): void;
  /**
   * Under the store's lock: load, pass the data to `fn`, write what it returns.
   * Refuses a corrupt file unless the store resets on corruption. Skips the
   * write when `fn` returns the same content.
   */
  update(fn: (current: T) => T | Promise<T>): Promise<void>;
}
