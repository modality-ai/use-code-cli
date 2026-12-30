import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { hourRange, hourlyPoPrompt, poSessions, run } from "../hourly-po-report";
import type { LiveSession } from "../../../lib/peer";
import { named } from "../../../lib/__tests__/named-cases";
import { scopedEnv } from "../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

const session = (name: string, cwd: string, hero?: string): LiveSession => ({
  pid: 1,
  sessionId: `id-${name}`,
  name,
  cwd,
  hero,
});

let tmpHome: string;
let originalHome: string | undefined;

beforeEach(() => {
  originalHome = process.env.HOME;
  tmpHome = mkdtempSync(join(tmpdir(), "hourly-po-"));
  testEnv.set("HOME", tmpHome);
});

afterEach(() => {
  if (originalHome === undefined) testEnv.unset("HOME");
  else testEnv.set("HOME", originalHome);
  rmSync(tmpHome, { recursive: true, force: true });
});

const fixedNow = (iso: string) => () => new Date(iso);

describe("poSessions", () => {
  it("picks the configured PO of each project, never a stand-in", async () => {
    await named("keeps one PO per project and prefers the configured PO name", async () => {
      const live = [
        session("po-a", "/w/a", "JAMES"),
        session("sarah-a", "/w/a", "SARAH"),
        session("dev-b", "/w/b", "JAMES"),
      ];
      const targets = poSessions(live, (cwd) => (cwd === "/w/a" ? "po-a" : "po-b"));
      expect(targets.map((s) => s.name)).toEqual(["po-a"]);
    });
    await named("does not fall back to a SARAH session when the configured PO is not running", async () => {
      const live = [
        session("dev", "/w/a", "JAMES"),
        session("sarah-1", "/w/a", "SARAH"),
        session("sarah-2", "/w/a", "sarah"),
      ];
      expect(poSessions(live, () => "po-a")).toEqual([]);
    });
    await named("skips sessions without a workspace path", async () => {
      const live = [{ pid: 2, sessionId: "x", name: "x", cwd: "", hero: "SARAH" }];
      expect(poSessions(live, () => "po-x")).toEqual([]);
    });
  });
});

describe("hourly PO check-in", () => {
  it("delivers the plain-English prompt to each running PO", async () => {
    const delivered: { session: string; message: string }[] = [];
    const live = [session("po-a", "/w/a", "JAMES"), session("dev-a", "/w/a", "JAMES")];
    await run({
      liveSessions: async () => live,
      deliver: async (s, m) => {
        delivered.push({ session: s.name ?? "", message: m });
        return "ok";
      },
      projectPo: () => "po-a",
      now: fixedNow("2026-12-21T10:00:00.000Z"),
    });
    expect(delivered).toEqual([{ session: "po-a", message: hourlyPoPrompt(new Date("2026-12-21T10:00:00.000Z")) }]);
    expect(delivered[0]!.message).toContain("What happened in the last hour");
    expect(delivered[0]!.message).toContain("working through now");
    expect(delivered[0]!.message).toContain("plan to handle in the next hour");
  });

  it("names the hour range in UTC, wrapping at midnight", () => {
    expect(hourlyPoPrompt(new Date("2026-12-21T14:30:00.000Z"))).toStartWith("Hourly check-in for 14:00 - 15:00 (UTC).");
    expect(hourlyPoPrompt(new Date("2026-12-21T23:30:00.000Z"))).toStartWith("Hourly check-in for 23:00 - 00:00 (UTC).");
    expect(hourRange(new Date("2026-12-21T00:05:00.000Z"))).toBe("00:00 - 01:00");
    expect(hourRange(new Date("2026-12-21T09:59:00.000Z"))).toBe("09:00 - 10:00");
  });

  it("sends at most once per hour, then again the next hour", async () => {
    let count = 0;
    const deps = {
      liveSessions: async () => [session("po-a", "/w/a", "SARAH")],
      deliver: async () => {
        count += 1;
        return "ok";
      },
      projectPo: () => "po-a",
      now: fixedNow("2026-12-21T10:05:00.000Z"),
    };
    await run(deps);
    await run({ ...deps, now: fixedNow("2026-12-21T10:59:00.000Z") });
    expect(count).toBe(1);
    await run({ ...deps, now: fixedNow("2026-12-21T11:00:00.000Z") });
    expect(count).toBe(2);
  });

  it("keeps going when one delivery fails", async () => {
    const delivered: string[] = [];
    await run({
      liveSessions: async () => [session("po-a", "/w/a"), session("po-b", "/w/b")],
      deliver: async (s) => {
        if (s.name === "po-a") throw new Error("no socket");
        delivered.push(s.name ?? "");
        return "ok";
      },
      projectPo: (cwd) => (cwd === "/w/a" ? "po-a" : "po-b"),
      now: fixedNow("2026-12-21T10:00:00.000Z"),
    });
    expect(delivered).toEqual(["po-b"]);
  });
});
