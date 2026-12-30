import { describe, expect, test } from "bun:test";
import { createRebuildLoop, isClientSourceChange } from "../watch-client";
import { inTurn } from "../../src/lib/__tests__/named-cases";

describe("isClientSourceChange", () => {
  test("isClientSourceChange: page and module sources count, tests and other files do not", () => inTurn({
    "page and module sources count, including an unknown file name": () => {
      expect(isClientSourceChange("web/my/foo/page.tsx")).toBe(true);
      expect(isClientSourceChange("lib/web/app-shell.tsx")).toBe(true);
      expect(isClientSourceChange("web\\my\\foo\\page.tsx")).toBe(true);
      expect(isClientSourceChange(null)).toBe(true);
    },
    "tests, type declarations and non-source files do not": () => {
      expect(isClientSourceChange("web/my/addon/__tests__/route.test.ts")).toBe(false);
      expect(isClientSourceChange("lib/foo.test.tsx")).toBe(false);
      expect(isClientSourceChange("types/env.d.ts")).toBe(false);
      expect(isClientSourceChange("styles/index.css")).toBe(false);
      expect(isClientSourceChange("web/my/foo/notes.md")).toBe(false);
    },
  }));
});

describe("createRebuildLoop", () => {
  test("triggers coalesce: a burst builds once, a build in progress reruns once", () => inTurn({
    "a burst of triggers builds once": async () => {
      let builds = 0;
      const loop = createRebuildLoop(async () => void builds++, 5);
      for (let i = 0; i < 10; i++) loop.trigger();
      await loop.idle();
      expect(builds).toBe(1);
    },
    "triggers during a build coalesce into exactly one rerun, never overlapping": async () => {
      let builds = 0;
      let active = 0;
      let maxActive = 0;
      let release!: () => void;
      const loop = createRebuildLoop(async () => {
        builds++;
        active++;
        maxActive = Math.max(maxActive, active);
        if (builds === 1) await new Promise<void>((resolve) => (release = resolve));
        active--;
      }, 5);
      loop.trigger();
      while (builds === 0) await Bun.sleep(1);
      loop.trigger();
      await Bun.sleep(15);
      loop.trigger();
      await Bun.sleep(15);
      release();
      await loop.idle();
      expect(builds).toBe(2);
      expect(maxActive).toBe(1);
    },
  }));

  test("a failed build is reported and the loop keeps working, also after a synchronous throw", () => inTurn({
    "a failed build is reported and the loop keeps working": async () => {
      let builds = 0;
      const consoleError = console.error;
      const errors: unknown[] = [];
      console.error = (...args: unknown[]) => void errors.push(...args);
      try {
        const loop = createRebuildLoop(async () => {
          builds++;
          if (builds === 1) throw new Error("boom");
        }, 5);
        loop.trigger();
        await loop.idle();
        loop.trigger();
        await loop.idle();
      } finally {
        console.error = consoleError;
      }
      expect(builds).toBe(2);
      expect(errors.map(String).join(" ")).toContain("boom");
    },
    "a build that throws synchronously does not wedge the loop": async () => {
      let builds = 0;
      const consoleError = console.error;
      console.error = () => {};
      try {
        const loop = createRebuildLoop(() => {
          builds++;
          if (builds === 1) throw new Error("sync boom");
          return Promise.resolve();
        }, 5);
        loop.trigger();
        await loop.idle();
        loop.trigger();
        await loop.idle();
      } finally {
        console.error = consoleError;
      }
      expect(builds).toBe(2);
    },
  }), 1000);
});
