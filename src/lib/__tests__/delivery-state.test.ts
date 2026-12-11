import { mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import {
  DELIVERY_PENDING_MS,
  deliveryPending,
  recordDelivery,
} from "../delivery-state";
import { useTempHome } from "./session-fixture";

const home = useTempHome("ds-");

const target = { pid: 4242, sessionId: "s-1", procStart: "Fri Dec 11 14:29:56 2026" };

describe("delivery-state", () => {
  it("is false before anything was delivered", async () => {
    expect(await deliveryPending(target)).toBe(false);
  });

  it("is true right after a delivery to the same process", async () => {
    const at = Date.now();
    await recordDelivery({ ...target, at });
    expect(await deliveryPending(target, at + 10)).toBe(true);
  });

  it("expires after DELIVERY_PENDING_MS", async () => {
    const at = Date.now();
    await recordDelivery({ ...target, at });
    expect(await deliveryPending(target, at + DELIVERY_PENDING_MS)).toBe(false);
  });

  it("ignores a marker from a reused pid (different session or process start)", async () => {
    const at = Date.now();
    await recordDelivery({ ...target, at });
    expect(await deliveryPending({ ...target, sessionId: "s-2" }, at + 10)).toBe(false);
    expect(await deliveryPending({ ...target, procStart: "Mon Jan 1 00:00:00 2027" }, at + 10)).toBe(false);
    expect(await deliveryPending({ ...target, pid: 4243 }, at + 10)).toBe(false);
  });

  it("treats a clock-skewed (future) marker as not pending", async () => {
    const at = Date.now();
    await recordDelivery({ ...target, at });
    expect(await deliveryPending(target, at - 1)).toBe(false);
  });

  it("prunes expired markers and orphaned tmp files on the next write", async () => {
    const dir = join(home(), ".use-code-cli", "delivery");
    mkdirSync(dir, { recursive: true });
    const old = (Date.now() - DELIVERY_PENDING_MS - 1000) / 1000;
    for (const name of ["1.json", "2.json.tmp.dead"]) {
      writeFileSync(join(dir, name), "{}");
      utimesSync(join(dir, name), old, old);
    }
    writeFileSync(join(dir, "3.json"), "{}"); // still fresh: kept
    await recordDelivery({ ...target, at: Date.now() });
    expect(readdirSync(dir).sort()).toEqual(["3.json", "4242.json"]);
  });
});
