import { describe, expect, it } from "bun:test";
import { createInputGate, USER_EVENT_WINDOW_MS } from "../terminal-transport";

const DA_REPLY = "\x1b[?1;2c"; // xterm's answer to ESC[c (device attributes)
const CPR_REPLY = "\x1b[24;1R"; // answer to ESC[6n (cursor position)
const FOCUS_IN = "\x1b[I";
const FOCUS_OUT = "\x1b[O";

describe("createInputGate: viewing is passive", () => {
  it("drops everything before the person interacts: replies, focus reports, anything", () => {
    const g = createInputGate();
    expect(g.allow(DA_REPLY, 1000)).toBe(false);
    expect(g.allow(CPR_REPLY, 1000)).toBe(false);
    expect(g.allow(FOCUS_IN, 1000)).toBe(false);
    expect(g.allow("a", 1000)).toBe(false);
    expect(g.armed).toBe(false);
  });

  it("a focus report never unlocks it: only a DOM user event arms the gate", () => {
    const g = createInputGate();
    g.noteLiveOutput("\x1b[?1004h");
    for (let i = 0; i < 20; i++) expect(g.allow(i % 2 ? FOCUS_IN : FOCUS_OUT, 1000 + i)).toBe(false);
    expect(g.armed).toBe(false);
  });

  it("a real key unlocks it; that key's data goes through", () => {
    const g = createInputGate();
    g.userEvent(5000);
    expect(g.armed).toBe(true);
    expect(g.allow("x", 5000)).toBe(true);
  });

  it("after interaction, a live program's own query is answered (interactive programs keep working)", () => {
    const g = createInputGate();
    g.userEvent(5000);
    // Long after the key, outside any replay: a live query's reply.
    expect(g.allow(CPR_REPLY, 5000 + 10_000)).toBe(true);
  });

  it("a query in the replay chunk produces no forwarded reply, even after the person typed", () => {
    const g = createInputGate();
    g.userEvent(1000);
    // A reconnect replays history; its queries are answered while it parses.
    g.beginReplay();
    expect(g.allow(DA_REPLY, 1000 + USER_EVENT_WINDOW_MS + 1)).toBe(false);
    expect(g.allow(CPR_REPLY, 1000 + USER_EVENT_WINDOW_MS + 5)).toBe(false);
    g.endReplay();
    expect(g.allow("y", 9000)).toBe(true);
  });

  it("before interaction, a replay's replies are dropped too", () => {
    const g = createInputGate();
    g.beginReplay();
    expect(g.allow(DA_REPLY, 1)).toBe(false);
    g.endReplay();
    expect(g.allow(DA_REPLY, 2)).toBe(false);
  });

  it("keys the person types while a replay is being parsed still go through", () => {
    const g = createInputGate();
    g.beginReplay();
    g.userEvent(2000);
    expect(g.allow("k", 2000)).toBe(true);
    g.endReplay();
  });

  it("nested replays: only the last endReplay ends suppression; extra ends are harmless", () => {
    const g = createInputGate();
    g.userEvent(0);
    g.beginReplay();
    g.beginReplay();
    g.endReplay();
    expect(g.allow(DA_REPLY, 1000)).toBe(false);
    g.endReplay();
    g.endReplay();
    expect(g.allow(DA_REPLY, 1000)).toBe(true);
  });

  it("focus reports go out only when live output turned focus reporting on", () => {
    const g = createInputGate();
    g.userEvent(0);
    // 1004 left on by the replayed history does not count.
    expect(g.allow(FOCUS_IN, 1000)).toBe(false);
    g.noteLiveOutput("\x1b[?1004;2004h");
    expect(g.allow(FOCUS_IN, 1000)).toBe(true);
    expect(g.allow(FOCUS_OUT + FOCUS_IN, 1000)).toBe(true);
    g.noteLiveOutput("text\x1b[?1004l");
    expect(g.allow(FOCUS_OUT, 1000)).toBe(false);
    // Other data is unaffected by the focus rule.
    expect(g.allow("z", 1000)).toBe(true);
  });

  it("empty data is never sent", () => {
    const g = createInputGate();
    g.userEvent(0);
    expect(g.allow("", 0)).toBe(false);
  });
});
