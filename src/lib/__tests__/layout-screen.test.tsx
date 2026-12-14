import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import LayoutScreen, { loadScreenLayout, stackChildFor } from "../web/layout-screen";
import { clearLastGood, layoutPath } from "../layout/config";
import { defaultLayout, SCREEN_INDEX } from "../layout/default-layout";

const html = (el: React.ReactElement) => renderToStaticMarkup(el);
const text = (h: string) => h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();


describe("stackChildFor", () => {
  it("maps a screen name to the page stack index", () => {
    expect(stackChildFor("session")).toEqual({ page: SCREEN_INDEX.session! });
    expect(stackChildFor("sessions")).toEqual({ page: SCREEN_INDEX.sessions! });
    expect(stackChildFor("nope")).toEqual({});
    expect(stackChildFor(undefined)).toEqual({});
  });
});

describe("LayoutScreen", () => {
  it("renders the active layout with only the requested screen shown", () => {
    // Mod bodies are lazy (empty under server rendering), so the routing shows
    // as which screen container is mounted.
    const sessions = html(<LayoutScreen screen="sessions" layout={defaultLayout} />);
    expect(sessions).toContain('data-layout-container="sessions-screen"');
    expect(sessions).not.toContain('data-layout-container="session-screen"');
    const session = html(<LayoutScreen screen="session" layout={defaultLayout} />);
    expect(session).toContain('data-layout-container="session-screen"');
    expect(session).not.toContain('data-layout-container="sessions-screen"');
  });

  it("marks the screen on the wrapper", () => {
    expect(html(<LayoutScreen screen="sessions" layout={defaultLayout} />)).toContain('data-layout-screen="sessions"');
  });

  it("shows a rejected layout file's problem above the last good tree", () => {
    const out = text(html(<LayoutScreen screen="sessions" layout={defaultLayout} layoutError="root: unknown type" />));
    expect(out).toContain("root: unknown type");
    expect(out).toContain("Back to the default interface");
  });
});

describe("loadScreenLayout", () => {
  let home: string;
  const originalHome = process.env.HOME;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "layout-screen-"));
    process.env.HOME = home;
    clearLastGood();
  });
  afterEach(async () => {
    process.env.HOME = originalHome;
    clearLastGood();
    await rm(home, { recursive: true, force: true });
  });

  it("falls back to the built-in default when nothing is configured", () => {
    const loaded = loadScreenLayout();
    expect(loaded.layout.name).toBe(defaultLayout.name);
    expect(loaded.error).toBeUndefined();
  });

  it("returns the file's error text instead of throwing on a bad layout", async () => {
    await mkdir(join(home, ".use-code-cli", "layouts"), { recursive: true });
    await writeFile(layoutPath("default"), "{ not json");
    const loaded = loadScreenLayout();
    expect(loaded.layout.name).toBe(defaultLayout.name);
    expect(loaded.error).toBeTruthy();
  });
});
