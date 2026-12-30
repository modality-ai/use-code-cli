import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTempHome } from "../../../__tests__/session-fixture";
import { asJsonObject, createJsonStore } from "../json-store";
import { inTurn } from "../../../__tests__/named-cases";

const home = useTempHome("json-store-");
const stateDir = () => join(home(), ".use-code-cli");

function objectStore(onCorrupt?: "refuse" | "reset") {
  return createJsonStore<Record<string, unknown>>({
    name: "t.json",
    lock: "t.lock",
    parse: asJsonObject,
    empty: () => ({}),
    expected: "a JSON object",
    onCorrupt,
  });
}

function seed(content: string): string {
  mkdirSync(stateDir(), { recursive: true });
  const file = join(stateDir(), "t.json");
  writeFileSync(file, content);
  return file;
}

describe("createJsonStore", () => {
  it("read: a missing, blank or broken file is empty, never an error", () => inTurn({
    "reads a missing or blank file as empty": () => {
      const store = objectStore();
      expect(store.read()).toEqual({});
      seed("  \n");
      expect(store.read()).toEqual({});
    },
    "read never throws on a malformed or wrong-shape file": () => {
      seed("{ oops");
      expect(objectStore().read()).toEqual({});
      seed("[1, 2]");
      expect(objectStore().read()).toEqual({});
    },
  }, home.fresh));

  it("update writes the returned value and leaves no temp file", async () => {
    const store = objectStore();
    await store.update((data) => ({ ...data, a: 1 }));
    await store.update((data) => ({ ...data, b: 2 }));
    expect(JSON.parse(readFileSync(store.path(), "utf8"))).toEqual({ a: 1, b: 2 });
    expect(readdirSync(stateDir()).filter((name) => name.includes(".tmp."))).toEqual([]);
  });

  it("update refuses a malformed or wrong-shape file, unless told to reset", () => inTurn({
    "update refuses to overwrite a malformed file by default": async () => {
      const file = seed("{ oops");
      await expect(objectStore().update(() => ({ a: 1 }))).rejects.toThrow(`${file} is not a JSON object`);
      expect(readFileSync(file, "utf8")).toBe("{ oops");
    },
    "update refuses a file of the wrong shape": async () => {
      const file = seed("[1, 2]");
      await expect(objectStore().update(() => ({ a: 1 }))).rejects.toThrow("is not a JSON object");
      expect(readFileSync(file, "utf8")).toBe("[1, 2]");
    },
    'onCorrupt "reset" replaces a malformed file': async () => {
      const file = seed("{ oops");
      await objectStore("reset").update((data) => ({ ...data, a: 1 }));
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ a: 1 });
    },
  }, home.fresh));

  it("concurrent updates wait for each other: none is lost", async () => {
    const store = objectStore();
    await Promise.all(["a", "b", "c", "d"].map((key) => store.update(async (data) => {
      await Bun.sleep(2);
      return { ...data, [key]: 1 };
    })));
    expect(store.read()).toEqual({ a: 1, b: 1, c: 1, d: 1 });
  });

  it("update skips the write when nothing changed", async () => {
    const store = objectStore();
    await store.update((data) => data);
    expect(existsSync(store.path())).toBe(false);

    const file = seed('{"a":1}');
    const before = statSync(file).mtimeMs;
    await store.update((data) => {
      data.a = 1;
      return data;
    });
    expect(readFileSync(file, "utf8")).toBe('{"a":1}');
    expect(statSync(file).mtimeMs).toBe(before);
  });

  it("write replaces the file atomically", () => {
    const store = objectStore();
    store.write({ k: "v" });
    expect(store.read()).toEqual({ k: "v" });
  });

  it("load reports the file's health", () => {
    expect(objectStore().load()).toEqual({ data: {}, state: "ok" });
    const file = seed("{ oops");
    expect(objectStore().load()).toEqual({
      data: {},
      state: "corrupt",
      problem: `${file} is not a JSON object; fix or delete it first`,
    });
  });

  it("with backup: keeps .bak, recovers from it, and moves the corrupt file aside", async () => {
    const store = createJsonStore<string[]>({
      name: "t.json",
      lock: "t.lock",
      parse: (value) => (value as { items?: string[] }).items,
      empty: () => [],
      expected: "an item list",
      encode: (items) => ({ items }),
      backup: true,
    });
    store.write(["a"]);
    store.write(["a", "b"]);
    expect(JSON.parse(readFileSync(`${store.path()}.bak`, "utf8"))).toEqual({ items: ["a"] });

    writeFileSync(store.path(), "{ oops");
    expect(store.load()).toEqual({ data: ["a"], state: "recovered" });
    expect(readdirSync(stateDir()).some((name) => name.startsWith("t.corrupt."))).toBe(true);

    // The backup is restored in place: a second read still finds the data.
    expect(store.load()).toEqual({ data: ["a"], state: "ok" });
    expect(JSON.parse(readFileSync(`${store.path()}.bak`, "utf8"))).toEqual({ items: ["a"] });
  });

  it("with backup: a blank .bak is no recovery and leaves the corrupt file in place", () => {
    const store = createJsonStore<Record<string, unknown>>({
      name: "t.json",
      lock: "t.lock",
      parse: asJsonObject,
      empty: () => ({}),
      expected: "a JSON object",
      backup: true,
    });
    const file = seed("{ oops");
    writeFileSync(`${file}.bak`, "");
    expect(store.load().state).toBe("corrupt");
    expect(readFileSync(file, "utf8")).toBe("{ oops");
  });
});
