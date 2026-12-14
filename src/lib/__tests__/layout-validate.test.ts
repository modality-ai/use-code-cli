import { describe, expect, it } from "bun:test";
import {
  breakpointIndexFor,
  blocksOf,
  formatIssues,
  parseLayout,
  resolveNode,
  setBlockMod,
  validateLayout,
} from "../layout/validate";
import { defaultLayout } from "../layout/default-layout";
import type { LayoutDocument } from "../layout/types";

const doc = (root: unknown, extra: Record<string, unknown> = {}): unknown => ({
  name: "t",
  version: 1,
  root,
  ...extra,
});

const block = (id: string, mod = "placeholder", extra: Record<string, unknown> = {}) => ({
  type: "block",
  id,
  content: { mod },
  ...extra,
});

describe("validateLayout", () => {
  it("accepts the built-in default layout", () => {
    const result = validateLayout(defaultLayout);
    expect(result.ok).toBe(true);
  });

  it("accepts every node kind and reports nothing", () => {
    const root = {
      type: "column",
      id: "root",
      children: [
        { type: "row", id: "r", size: { weight: 1 }, children: [block("a"), block("b", "x", { size: { px: 0 } })] },
        { type: "stack", id: "s", children: [block("c")] },
      ],
    };
    expect(validateLayout(doc(root))).toEqual({
      ok: true,
      layout: expect.objectContaining({ name: "t" }),
    });
  });

  it("names the node path and the field for a bad size", () => {
    const root = { type: "row", id: "r", children: [block("a", "m", { size: { px: -5 } })] };
    const result = validateLayout(doc(root));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.map((i) => i.path)).toContain("root.children[0].size.px");
  });

  it("rejects a size with two keys, an unknown node type and a missing mod", () => {
    const root = {
      type: "row",
      id: "r",
      size: { px: 1, weight: 2 },
      children: [
        { type: "grid", id: "g" },
        { type: "block", id: "b", content: {} },
      ],
    };
    const result = validateLayout(doc(root));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const paths = result.issues.map((i) => i.path);
    expect(paths).toContain("root.size");
    expect(paths).toContain("root.children[0].type");
    expect(paths).toContain("root.children[1].content.mod");
  });

  it("rejects duplicate block ids and reports both places", () => {
    const root = { type: "row", id: "r", children: [block("dup"), block("dup")] };
    const result = validateLayout(doc(root));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const issue = result.issues.find((i) => i.path === "root.children[1].id")!;
    expect(issue.message).toContain("duplicate id \"dup\"");
    expect(issue.message).toContain("root.children[0]");
  });

  it("checks responsive rules: breakpoint names, hidden type and nested sizes", () => {
    const root = block("a", "m", { responsive: [{ from: "huge" }, { hidden: "yes" }, { size: { px: "big" } }] });
    const result = validateLayout(doc(root));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const paths = result.issues.map((i) => i.path);
    expect(paths).toContain("root.responsive[0].from");
    expect(paths).toContain("root.responsive[1].hidden");
    expect(paths).toContain("root.responsive[2].size.px");
  });

  it("rejects a wrong version, a missing root and a non-object", () => {
    expect(validateLayout({ name: "t", version: 2, root: block("a") })).toMatchObject({ ok: false });
    expect(validateLayout({ name: "t", version: 1 })).toMatchObject({ ok: false });
    expect(validateLayout("nope")).toEqual({ ok: false, issues: [{ path: "", message: "expected a layout object" }] });
  });

  it("requires a stack to have children", () => {
    const root = { type: "stack", id: "s", children: [] };
    const result = validateLayout(doc(root));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues[0]!.path).toBe("root.children");
  });
});

describe("parseLayout", () => {
  it("reports invalid JSON like a field error instead of throwing", () => {
    const result = parseLayout("{ not json");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues[0]!.message).toStartWith("invalid JSON:");
  });

  it("formatIssues prints path: message per line", () => {
    expect(formatIssues([{ path: "root.id", message: "expected a non-empty string" }, { path: "", message: "top" }])).toBe(
      "root.id: expected a non-empty string\ntop",
    );
  });
});

describe("tree helpers", () => {
  it("blocksOf finds every block depth-first", () => {
    expect(blocksOf(defaultLayout.root).map((b) => b.id)).toEqual([
      "side-nav",
      "session-avatar",
      "session-header",
      "context-bar",
      "session-transcript",
      "session-switcher",
      "statusbar",
      "composer",
      "sessions-list",
    ]);
  });

  it("setBlockMod swaps one block's mod and returns a copy", () => {
    const next = setBlockMod(defaultLayout, "session-transcript", "context-bar")!;
    expect(next).not.toBe(defaultLayout);
    expect(blocksOf(next.root).find((b) => b.id === "session-transcript")!.content.mod).toBe("context-bar");
    // The original is untouched.
    expect(blocksOf(defaultLayout.root).find((b) => b.id === "session-transcript")!.content.mod).toBe("session-transcript");
  });

  it("setBlockMod returns null for an unknown id", () => {
    expect(setBlockMod(defaultLayout, "nope", "x")).toBeNull();
  });

  it("resolveNode applies matching responsive rules, last match wins", () => {
    const node: LayoutDocument["root"] = block("a", "m", {
      hidden: true,
      responsive: [{ from: "md", hidden: false }, { from: "lg", size: { px: 10 } }, { until: "sm", hidden: true }],
    }) as LayoutDocument["root"];
    // below sm: the until-sm rule re-hides it
    expect(resolveNode(node, -1).hidden).toBe(true);
    // sm: hidden stays from the base, no rule matches
    expect(resolveNode(node, 0).hidden).toBe(true);
    // md: from-md unhides it
    expect(resolveNode(node, 1).hidden).toBe(false);
    expect(resolveNode(node, 1).size).toBeUndefined();
    // lg: from-md unhides, from-lg sets the size
    expect(resolveNode(node, 2)).toMatchObject({ hidden: false, size: { px: 10 } });
  });

  it("breakpointIndexFor follows tailwind's default widths", () => {
    expect(breakpointIndexFor(390)).toBe(-1);
    expect(breakpointIndexFor(640)).toBe(0);
    expect(breakpointIndexFor(1023)).toBe(1);
    expect(breakpointIndexFor(1024)).toBe(2);
    expect(breakpointIndexFor(1400)).toBe(3);
  });
});
