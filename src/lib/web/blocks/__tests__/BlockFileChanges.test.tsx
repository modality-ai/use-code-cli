import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { act, render, cleanIt } from "reshow-unit";
import React from "react";
import SessionView from "../../../../web/my/session/[name]/SessionView.client";
import { readBashFileChanges } from "../../../bash-file-changes";
import { isolateDom } from "../../../testing/isolate-dom";
import { inTurn } from "../../../__tests__/named-cases";

/** T7 on the page: the files a Bash command changed, below its fold. */
const dom = isolateDom();
let bootInitial: any;
let toolResultCalls = 0;
let toolResultBody: any = {};
let originalEventSource: unknown;
let originalGetComputedStyle: unknown;

const CWD = "/work/proj";
const RECORD = {
  files: [
    { filePath: `${CWD}/src/a.ts`, hunks: [{ oldStart: 3, oldLines: 2, newStart: 3, newLines: 2, lines: [" keep", "-old <b>x</b>", "+new"] }, { oldStart: 40, oldLines: 1, newStart: 40, newLines: 1, lines: ["-o2", "+n2"] }] },
    { filePath: `${CWD}/src/new.ts`, created: true, hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: ["+hello"] }] },
  ],
  moreFiles: 3,
  changedFiles: [`${CWD}/src/a.ts`, `${CWD}/src/new.ts`, `${CWD}/src/gone.ts`],
  deletedFiles: [`${CWD}/src/gone.ts`],
  screened: true,
};
const parsed = readBashFileChanges(RECORD, CWD)!;

const boot = (tools: any[]) => ({
  success: true,
  data: { name: "x", entries: [{ role: "assistant", text: "hi", tools }], online: true, status: "idle" },
});

const setUp = () => {
  toolResultCalls = 0;
  toolResultBody = { success: true, input: { command: "sed -i s/a/b/ src/a.ts" }, result: "ok", fileDiffs: parsed.diffs };
  originalEventSource = (globalThis as any).EventSource;
  originalGetComputedStyle = (globalThis as any).getComputedStyle;
  if (!(globalThis as any).getComputedStyle)
    (globalThis as any).getComputedStyle = () => ({ getPropertyValue: () => "" });
  (globalThis as any).EventSource = class {
    onmessage: any = null;
    onerror: any = null;
    readyState = 1;
    close() {}
    addEventListener() {}
  };
  dom.setFetch(
    mock(async (url: string) => {
      const u = String(url);
      if (u.includes("/my/api/session/tool-result")) {
        toolResultCalls++;
        return { ok: true, json: async () => toolResultBody } as any;
      }
      return { json: async () => bootInitial } as any;
    }) as unknown as typeof fetch,
  );
};
beforeEach(setUp);

const tearDown = () => {
  cleanIt({ withoutJsdom: true });
  if (originalEventSource === undefined) delete (globalThis as any).EventSource;
  else (globalThis as any).EventSource = originalEventSource;
  if (originalGetComputedStyle === undefined) delete (globalThis as any).getComputedStyle;
  else (globalThis as any).getComputedStyle = originalGetComputedStyle;
};
afterEach(tearDown);

async function mount(tools: any[]) {
  bootInitial = boot(tools);
  const view = render(<SessionView name="x" initial={bootInitial} />);
  await act();
  return view.container as HTMLElement;
}

const list = (c: HTMLElement) => c.querySelector("[data-file-changes]") as HTMLElement | null;
const bashFold = (c: HTMLElement) =>
  Array.from(c.querySelectorAll("summary")).find((s) => s.textContent!.startsWith("Click to view bash"))!.parentElement!;
/** The message holding the Bash block, not the page: the page's own padding is measured a frame after mount. */
const blockHtml = (c: HTMLElement) => bashFold(c).parentElement!.innerHTML;
const rowTexts = (c: HTMLElement) =>
  Array.from(list(c)!.children).map((el) => (el.querySelector("summary") ?? el).textContent!.replace(/\s+/g, " ").trim());

describe("T7: Bash file changes on the page", () => {
  it("one row per file, its path as wrapping text", () => inTurn({
    "shows one row per file without opening anything or fetching: verb, relative path, +added -removed": async () => {
      const c = await mount([{ id: "b1", name: "Bash", input: { description: "Edit by sed" }, fileChanges: parsed.changes }]);
      expect(rowTexts(c)).toEqual([
        "Updated src/a.ts +2 -2",
        "Created src/new.ts +1 -0",
        "Deleted src/gone.ts",
        "2 more files changed, not shown",
      ]);
      expect(toolResultCalls).toBe(0);
      // The list sits below the Bash fold, outside it.
      expect(bashFold(c).contains(list(c))).toBe(false);
      expect(blockHtml(c)).toContain("data-file-changes");
    },
    "a path holding HTML renders as text": async () => {
      const evil = readBashFileChanges({ files: [], moreFiles: 0, changedFiles: [`${CWD}/<img src=x onerror=alert(1)>.ts`] }, CWD)!;
      const c = await mount([{ id: "b1", name: "Bash", fileChanges: evil.changes }]);
      expect(list(c)!.querySelector("img")).toBeNull();
      expect(rowTexts(c)).toEqual(["Updated <img src=x onerror=alert(1)>.ts"]);
    },
    "long paths wrap instead of widening the page (break-all, min-w-0)": async () => {
      const c = await mount([{ id: "b1", name: "Bash", fileChanges: parsed.changes }]);
      const path = list(c)!.querySelector("[title]") as HTMLElement;
      expect(path.getAttribute("title")).toBe("src/a.ts");
      expect(path.className).toContain("break-all");
      expect(path.className).toContain("min-w-0");
    },
  }, async () => { await tearDown(); dom.restore(); await setUp(); }));

  it("a row with hunks is a fold; opening it fetches the tool result once and shows the Edit-style diff", async () => {
    const c = await mount([{ id: "b1", name: "Bash", input: { description: "x" }, fileChanges: parsed.changes }]);
    const rows = list(c)!.querySelectorAll("details");
    expect(rows).toHaveLength(2);
    expect(list(c)!.children[2]!.tagName).toBe("DIV");
    await act(() => {
      (rows[0]!.querySelector("summary") as HTMLElement).click();
    }, 50);
    expect(toolResultCalls).toBe(1);
    const body = rows[0]!.querySelector(".lazy-body")!;
    expect(body.querySelectorAll("pre.color-diff")).toHaveLength(2);
    expect(body.querySelector(".diff-remove")!.textContent).toBe("   4 - old <b>x</b>");
    expect(body.querySelector("b")).toBeNull();
    await act(() => {
      (rows[1]!.querySelector("summary") as HTMLElement).click();
    }, 50);
    expect(toolResultCalls).toBe(1);
    expect(rows[1]!.querySelector(".diff-add")!.textContent).toBe("   1 + hello");
  });

  it("says so when a diff or the changes cannot be shown", () => inTurn({
    "a diff that cannot be loaded says so instead of opening empty": async () => {
      toolResultBody = { success: false, error: "tool not found" };
      const c = await mount([{ id: "b1", name: "Bash", input: { description: "x" }, fileChanges: parsed.changes }]);
      const row = list(c)!.querySelector("details")!;
      await act(() => {
        (row.querySelector("summary") as HTMLElement).click();
      }, 50);
      expect(row.textContent).toContain("The diff could not be loaded");
    },
    "unavailable says so": async () => {
      const c = await mount([{ id: "b1", name: "Bash", fileChanges: { rows: [], notShown: 0, unavailable: true } }]);
      expect(rowTexts(c)).toEqual(["The changed files were not recorded for this command"]);
    },
  }, async () => { await tearDown(); dom.restore(); await setUp(); }));

  it("diffs already in the tool (full payload) show without a fetch", async () => {
    const c = await mount([{ id: "b1", name: "Bash", input: { command: "x" }, result: "ok", fileChanges: parsed.changes, fileDiffs: parsed.diffs }]);
    const row = list(c)!.querySelector("details")!;
    await act(() => {
      (row.querySelector("summary") as HTMLElement).click();
    }, 50);
    expect(toolResultCalls).toBe(0);
    expect(row.querySelector("pre.color-diff")).not.toBeNull();
  });

  it("every other tool, and malformed values, show no list", () => inTurn({
    "Bash without file changes, and malformed values, render exactly as before": async () => {
      const plain = await mount([{ id: "b1", name: "Bash", input: { command: "ls" } }]);
      const before = blockHtml(plain);
      expect(list(plain)).toBeNull();
      cleanIt({ withoutJsdom: true });
      for (const bad of [null, "x", 7, [], {}, { rows: "x" }, { rows: [{ kind: "nope", path: "a" }, { kind: "updated" }] }]) {
        const c = await mount([{ id: "b1", name: "Bash", input: { command: "ls" }, fileChanges: bad }]);
        expect(list(c)).toBeNull();
        expect(blockHtml(c)).toBe(before);
        cleanIt({ withoutJsdom: true });
      }
    },
    "Edit, Write and Read never show a list, even with a stray fileChanges": async () => {
      const c = await mount([
        { id: "e", name: "edit", resultHtml: "<p>d</p>", fileChanges: parsed.changes },
        { id: "w", name: "write", resultHtml: "<p>w</p>", fileChanges: parsed.changes },
        { id: "r", name: "read", resultHtml: "<p>r</p>", fileChanges: parsed.changes },
      ]);
      expect(list(c)).toBeNull();
    },
  }, async () => { await tearDown(); dom.restore(); await setUp(); }));

  it("a dropped malformed row does not shift the diffs of the rows after it", async () => {
    const [first, second] = parsed.changes.rows;
    const rows = [first, { kind: "nope", path: "bad" }, second];
    const c = await mount([{ id: "b1", name: "Bash", result: "ok", fileChanges: { rows, notShown: 0 }, fileDiffs: [parsed.diffs[0], "<pre>WRONG</pre>", parsed.diffs[1]] }]);
    expect(rowTexts(c)).toEqual(["Updated src/a.ts +2 -2", "Created src/new.ts +1 -0"]);
    const row = list(c)!.querySelectorAll("details")[1]!;
    await act(() => {
      (row.querySelector("summary") as HTMLElement).click();
    }, 50);
    expect(row.textContent).not.toContain("WRONG");
    expect(row.querySelector(".diff-add")!.textContent).toBe("   1 + hello");
  });
});
