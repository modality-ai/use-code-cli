import { describe, expect, it } from "bun:test";
import { isolateDom } from "../isolate-dom";

// happy-dom is loaded for the whole run (see the test preload), so there is a
// window here too; the no-DOM branches are covered by the converted browser
// tests (SessionSwitcher, ScheduleApp) plus the unit checks below.
describe("isolateDom", () => {
  const dom = isolateDom({ url: "http://localhost/" });

  it("returns a handle and starts each case at the configured URL", () => {
    expect(typeof dom.restore).toBe("function");
    expect(typeof dom.setFetch).toBe("function");
    expect(dom.href()).toBe("http://localhost/");
  });

  it("setURL does not throw and moves the window", () => {
    expect(() => dom.setURL("http://localhost/x")).not.toThrow();
    expect(dom.href()).toBe("http://localhost/x");
  });

  it("restore puts the URL back to the per-case snapshot", () => {
    // A navigation the case did not declare (what a clicked link does).
    (globalThis as any).window.happyDOM.setURL("http://localhost/my/schedule?date=2026-11-22");
    expect(dom.href()).toBe("http://localhost/my/schedule?date=2026-11-22");
    dom.restore();
    expect(dom.href()).toBe("http://localhost/");
  });

  it("a case that installs fetch through the handle passes the leak check", () => {
    const before = globalThis.fetch;
    const replaced = ((...a: Parameters<typeof fetch>) => before(...a)) as typeof fetch;
    dom.setFetch(replaced);
    expect(globalThis.fetch).toBe(replaced);
  });
});

describe("isolateDom leak detector", () => {
  // With detectLeaks off a case may replace a guarded global and the afterEach
  // stays silent.
  const quiet = isolateDom({ detectLeaks: false });

  it("is silent when detectLeaks is off", () => {
    globalThis.fetch = (() => Promise.reject(new Error("x"))) as unknown as typeof fetch;
    expect(typeof globalThis.fetch).toBe("function");
  });

  // With the check on, allowLeak is how a case declares a deliberate change.
  // The throwing path is covered by any leaked global in the converted browser
  // tests; a green suite cannot contain a failing case.
  const watched = isolateDom();

  it("allowLeak suppresses the report for a deliberate change", () => {
    watched.allowLeak("fetch");
    globalThis.fetch = (() => Promise.reject(new Error("y"))) as unknown as typeof fetch;
    expect(typeof globalThis.fetch).toBe("function");
  });
});
