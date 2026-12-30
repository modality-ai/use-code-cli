import { afterAll } from "bun:test";

export interface TestEnv {
  /** Writes process.env[key]; `undefined` deletes it. */
  set(key: string, value: string | undefined): void;
  unset(key: string): void;
  /** Puts every key written through this object back to its first value. */
  restore(): void;
}

/**
 * Env writes with a way back, for a fixture that runs inside a test (where
 * afterAll cannot be registered) and restores in its own teardown.
 */
export function createEnv(...keys: string[]): TestEnv {
  const saved = new Map<string, string | undefined>();
  const remember = (key: string) => {
    if (!saved.has(key)) saved.set(key, process.env[key]);
  };
  keys.forEach(remember);
  const write = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  return {
    set(key, value) {
      remember(key);
      write(key, value);
    },
    unset(key) {
      remember(key);
      write(key, undefined);
    },
    restore() {
      for (const [key, value] of saved) write(key, value);
    },
  };
}

/**
 * The only way a test file changes process.env. Every test file runs in one
 * process, so a key left changed breaks the files after it. The first value of
 * each key written here is put back after the file's last test. `keys` are
 * saved up front, for keys that code under test writes itself. Call it while
 * the file loads (top level or inside describe).
 */
export function scopedEnv(...keys: string[]): TestEnv {
  const env = createEnv(...keys);
  afterAll(env.restore);
  return env;
}
