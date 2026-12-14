import { describe, expect, it } from "bun:test";
import { defaultLayout } from "../layout/default-layout";
import { blocksOf, validateLayout } from "../layout/validate";
import { getMod, modNames } from "../web/mods";
import { wantsLayoutPreview } from "../web/layout-preview";

describe("the built-in default layout", () => {
  it("validates", () => {
    const result = validateLayout(defaultLayout);
    if (!result.ok) {
      throw new Error(result.issues.map((i) => `${i.path}: ${i.message}`).join("\n"));
    }
    expect(result.ok).toBe(true);
  });

  it("every block's mod exists in the registry", () => {
    const missing = blocksOf(defaultLayout.root)
      .map((b) => b.content.mod)
      .filter((mod) => !getMod(mod));
    expect(missing).toEqual([]);
  });

  it("has unique block ids and the expected main regions", () => {
    const ids = blocksOf(defaultLayout.root).map((b) => b.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ["side-nav", "session-header", "context-bar", "composer", "statusbar", "session-switcher", "sessions-list"]) {
      expect(ids).toContain(id);
    }
  });

  it("keeps PC and mobile in one tree: the nav is hidden below lg", () => {
    const nav = blocksOf(defaultLayout.root).find((b) => b.id === "side-nav")!;
    expect(nav.hidden).toBe(true);
    expect(nav.responsive).toEqual([{ from: "lg", hidden: false }]);
  });
});

describe("wantsLayoutPreview", () => {
  it("only the exact flag turns the preview on", () => {
    expect(wantsLayoutPreview("?layout=default")).toBe(true);
    expect(wantsLayoutPreview("layout=default&x=1")).toBe(true);
    expect(wantsLayoutPreview("?layout=other")).toBe(false);
    expect(wantsLayoutPreview("?layout=")).toBe(false);
    expect(wantsLayoutPreview("?x=default")).toBe(false);
    expect(wantsLayoutPreview("")).toBe(false);
    expect(wantsLayoutPreview(undefined)).toBe(false);
  });
});

describe("mod registry", () => {
  it("lists the real page regions", () => {
    for (const name of ["side-nav", "session-header", "context-bar", "composer", "statusbar", "session-switcher", "sessions-list"]) {
      expect(modNames()).toContain(name);
    }
  });
});
