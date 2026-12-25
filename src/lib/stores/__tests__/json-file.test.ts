import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTempHome } from "../../__tests__/session-fixture";
import { asJsonObject, jsonFile } from "../json-file";

const home = useTempHome("json-file-");
const stateDir = () => join(home(), ".use-code-cli");

function objectStore(onCorrupt?: "refuse" | "reset") {
  return jsonFile<Record<string, unknown>>({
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

describe("jsonFile", () => {
  it("reads a missing or blank file as empty", () => {
    const store = objectStore();
    expect(store.read()).toEqual({});
    seed("  \n");
    expect(store.read()).toEqual({});
  });

  it("read never throws on a malformed or wrong-shape file", () => {
    seed("{ oops");
    expect(objectStore().read()).toEqual({});
    seed("[1, 2]");
    expect(objectStore().read()).toEqual({});
  });

  it("update writes the returned value and leaves no temp file", async () => {
    const store = objectStore();
    await store.update((data) => ({ ...data, a: 1 }));
    await store.update((data) => ({ ...data, b: 2 }));
    expect(JSON.parse(readFileSync(store.path(), "utf8"))).toEqual({ a: 1, b: 2 });
    expect(readdirSync(stateDir()).filter((name) => name.includes(".tmp."))).toEqual([]);
  });

  it("update refuses to overwrite a malformed file by default", async () => {
    const file = seed("{ oops");
    await expect(objectStore().update(() => ({ a: 1 }))).rejects.toThrow(`${file} is not a JSON object`);
    expect(readFileSync(file, "utf8")).toBe("{ oops");
  });

  it("update refuses a file of the wrong shape", async () => {
    const file = seed("[1, 2]");
    await expect(objectStore().update(() => ({ a: 1 }))).rejects.toThrow("is not a JSON object");
    expect(readFileSync(file, "utf8")).toBe("[1, 2]");
  });

  it('onCorrupt "reset" replaces a malformed file', async () => {
    const file = seed("{ oops");
    await objectStore("reset").update((data) => ({ ...data, a: 1 }));
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ a: 1 });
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
});
