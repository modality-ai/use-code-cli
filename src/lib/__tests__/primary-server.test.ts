import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimPrimaryServer, otherPrimaryServer } from "../primary-server";
import { scopedEnv } from "../testing/scoped-env";
import { findConnector, stopConnectorOfStoppedServer, stopTunnelWithoutServer } from "../tunnel";
import { readTunnelIntent, writeTunnelIntent, type TunnelIntent } from "../tunnel-intent";

const testEnv = scopedEnv();
const parent = mkdtempSync(join(tmpdir(), "ucc-primary-"));
afterAll(() => rmSync(parent, { recursive: true, force: true }));

let dir = "";
beforeEach(() => {
  const home = mkdtempSync(join(parent, "home-"));
  testEnv.set("HOME", home);
  dir = join(home, ".use-code-cli");
  mkdirSync(dir, { recursive: true });
});

const OTHER_PID = process.ppid;
const DEAD_PID = 2 ** 22 + 17;
const record = (fields: Partial<TunnelIntent>) =>
  writeTunnelIntent(dir, { pid: OTHER_PID, port: 3000, supervisor: "x", connectorPid: null, stopped: false, ...fields });
const runs = async () => true;
const ended = async () => false;

describe("two servers of one home folder", () => {
  it("the first server is primary, and a hot reload of it stays primary", async () => {
    expect(await claimPrimaryServer(3000, runs)).toBeNull();
    record({ pid: process.pid, connectorPid: 42 });
    expect(await claimPrimaryServer(3000, runs)).toBeNull();
    expect(readTunnelIntent(dir)?.connectorPid).toBe(42);
  });

  it("a second server learns who is primary and leaves the record alone", async () => {
    record({});
    expect(await claimPrimaryServer(3999, runs)).toEqual({ pid: OTHER_PID, port: 3000 });
    expect(readTunnelIntent(dir)).toMatchObject({ pid: OTHER_PID, port: 3000 });
  });

  it("a server that starts after the other one ended becomes primary", async () => {
    record({});
    expect(await claimPrimaryServer(3999, ended)).toBeNull();
    expect(readTunnelIntent(dir)).toMatchObject({ pid: process.pid, port: 3999 });
  });

  it("another program that got the old process id is not a server", async () => {
    const other = Bun.spawn(["sleep", "60"]);
    record({ pid: other.pid });
    expect(await otherPrimaryServer()).toBeNull();
    other.kill();
  });
});

describe("the cloudflared of a stopped server", () => {
  // INFO: The stand-in for cloudflared is this test's own live process id; `kill` is a fake.
  async function stop(port: number, fields: Partial<TunnelIntent>, command: string): Promise<number[]> {
    record({ pid: DEAD_PID, connectorPid: process.pid, ...fields });
    const killed: number[] = [];
    await stopConnectorOfStoppedServer(port, {
      lookup: async () => command,
      kill: (pid: number) => { killed.push(pid); return true; },
    } as never);
    return killed;
  }
  const quick = "cloudflared tunnel --url http://127.0.0.1:3000 --protocol http2";

  it("is ended, for a quick and for a named tunnel, and the tunnel record stays for the next start", async () => {
    writeFileSync(join(dir, "tunnel.json"), "{}");
    expect(await stop(3000, {}, quick)).toEqual([process.pid]);
    expect(await stop(3000, {}, `cloudflared tunnel --config ${dir}/tunnel-3000.yml run`)).toEqual([process.pid]);
    expect(existsSync(join(dir, "tunnel.json"))).toBe(true);
  });

  it("is found for its own port, and Stop Tunnel ends it and forgets the address", async () => {
    const killed: number[] = [];
    const deps = { lookup: async () => quick, kill: (pid: number) => { killed.push(pid); return true; } } as never;
    record({ pid: DEAD_PID, connectorPid: process.pid });
    for (const [name, text] of [["cloudflared.pid", String(process.pid)], ["tunnel.json", "{}"]] as const) writeFileSync(join(dir, name), text);
    expect(await findConnector(3001, deps)).toBeNull();
    expect(await findConnector(3000, deps)).toBe(process.pid);
    await stopTunnelWithoutServer(3001, deps);
    expect([killed, existsSync(join(dir, "tunnel.json"))]).toEqual([[], true]);
    await stopTunnelWithoutServer(3000, deps);
    expect([killed, existsSync(join(dir, "tunnel.json"))]).toEqual([[process.pid], false]);
    expect(await findConnector(3000, deps)).toBeNull();
  });

  it("is left alone when it belongs to another port, a running server or another program", async () => {
    expect(await stop(300, {}, quick)).toEqual([]);
    expect(await stop(3001, {}, quick)).toEqual([]);
    expect(await stop(3000, { pid: OTHER_PID }, quick)).toEqual([]);
    expect(await stop(3000, {}, "cloudflared tunnel --config /etc/cloudflared/tunnel-3000.yml run")).toEqual([]);
    expect(await stop(3000, {}, "vim notes.txt")).toEqual([]);
  });
});
