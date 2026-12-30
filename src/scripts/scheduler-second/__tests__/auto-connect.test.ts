import { describe, expect, it } from "bun:test";
import {
  watchdogAction,
  scheduleReconnect,
  clearReconnectTimer,
  createReconnectScheduler,
} from "../auto-connect";
import { named } from "../../../lib/__tests__/named-cases";

describe("auto-connect watchdogAction", () => {
  it("a manual stop wins, and a live tunnel is only touched", async () => {
    await named("returns stop when manualStop", async () => {
      expect(watchdogAction({ manualStop: true, processAlive: true, hasUrl: true, backoffPending: false, autoReconnect: true, attempts: 0, maxAttempts: 10 })).toBe("stop");
    });
    await named("returns touch when alive with url", async () => {
      expect(watchdogAction({ manualStop: false, processAlive: true, hasUrl: true, backoffPending: false, autoReconnect: true, attempts: 0, maxAttempts: 10 })).toBe("touch");
    });
  });
});

describe("auto-connect scheduleReconnect", () => {
  it("counts the attempt and sets the pending flag, without launching", async () => {
    await named("increments attempts and sets pending flag", async () => {
      let attempts = 0;
      let pending = false;
      const deps = {
        getAttempts: () => attempts,
        setAttempts: (n: number) => { attempts = n; },
        getPending: () => pending,
        setPending: (v: boolean) => { pending = v; },
        isManualStop: () => false,
        isAutoReconnectEnabled: () => true,
        launch: () => {},
        tunnelEvent: () => {},
      };
      const t = scheduleReconnect(deps);
      expect(attempts).toBe(1);
      expect(pending).toBe(true);
      expect(t).toBe(true);
    });
    await named("does not launch during schedule (pending flag only)", async () => {
      let attempts = 0;
      let pending = false;
      const deps = {
        getAttempts: () => attempts,
        setAttempts: (n: number) => { attempts = n; },
        getPending: () => pending,
        setPending: (v: boolean) => { pending = v; },
        isManualStop: () => true,
        isAutoReconnectEnabled: () => true,
        launch: () => { throw new Error("should not launch during schedule"); },
        tunnelEvent: () => {},
      };
      scheduleReconnect(deps);
      expect(attempts).toBe(1);
      expect(pending).toBe(true);
    });
  });
});

describe("auto-connect clearReconnectTimer", () => {
  it("clears the pending flag", () => {
    let pending = true;
    const deps = {
      getPending: () => pending,
      setPending: (v: boolean) => { pending = v; },
    };
    clearReconnectTimer(deps);
    expect(pending).toBe(false);
  });
});

describe("auto-connect createReconnectScheduler", () => {
  it("returns scheduleReconnect/clearReconnectTimer/state", () => {
    const s = createReconnectScheduler({ autoReconnectEnabled: true });
    expect(typeof s.scheduleReconnect).toBe("function");
    expect(typeof s.clearReconnectTimer).toBe("function");
    expect(s.state).toBeDefined();
  });
});