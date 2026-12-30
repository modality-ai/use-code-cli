import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { act, render, cleanIt } from "reshow-unit";
import React from "react";
import SessionView from "../../../../web/my/session/[name]/SessionView.client";
import { blockLabel } from "../BlockFold";
import { matchToolKey, metadataKeysFor } from "../../tool-label-meta";
import { isolateDom } from "../../../testing/isolate-dom";
import { inTurn } from "../../../__tests__/named-cases";

const defaultInitial = {
  success: true,
  data: { name: "x", entries: [], online: true, status: "idle" },
} as any;
let bootInitial: any = defaultInitial;
// fetch is snapshotted/restored and watched for leaks per case. EventSource and
// getComputedStyle are still hand-rolled here: they are not guarded globals.
const dom = isolateDom();
let originalEventSource: unknown;
let originalGetComputedStyle: unknown;

const setUp = () => {
  bootInitial = defaultInitial;
  originalEventSource = (globalThis as any).EventSource;
  originalGetComputedStyle = (globalThis as any).getComputedStyle;
  // @ts-ignore
  if (!(globalThis as any).window) (globalThis as any).window = {} as any;
  // @ts-ignore
  if (!(globalThis as any).getComputedStyle)
    (globalThis as any).getComputedStyle = () => ({ getPropertyValue: () => "" });
  // @ts-ignore
  globalThis.EventSource = class {
    onmessage: any = null;
    onerror: any = null;
    readyState = 1;
    close() {}
    addEventListener() {}
  } as any;
  // @ts-ignore
  dom.setFetch(mock(async (url: string) => {
    if (String(url).includes("/my/api/session")) {
      return { json: async () => bootInitial } as any;
    }
    return { json: async () => ({}) } as any;
  }) as unknown as typeof fetch);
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

const summaryFor = (container: HTMLElement, label: string): HTMLElement =>
  Array.from(container.querySelectorAll("summary")).find(
    (s) => s.textContent === label
  ) as HTMLElement;

const open = async (summary: HTMLElement) => {
  expect(summary).toBeTruthy();
  await act(() => {
    summary.click();
  }, 50);
  return summary.parentElement as HTMLElement;
};

describe("blockLabel", () => {
  it("blockLabel", () => inTurn({
    "composes a present dynLabel": () => {
      expect(blockLabel("Click to view bash", "ls -la")).toBe(
        "Click to view bash (ls -la)"
      );
    },
    "normalizes whitespace in a present dynLabel": () => {
      expect(blockLabel("Click to view bash", "  ls   -la  ")).toBe(
        "Click to view bash (ls -la)"
      );
    },
    "omits whitespace-only dynLabel": () => {
      expect(blockLabel("Click to view bash", "   ")).toBe("Click to view bash");
      expect(blockLabel("Click to view bash", "")).toBe("Click to view bash");
    },
    "omits absent dynLabel": () => {
      expect(blockLabel("Click to view bash")).toBe("Click to view bash");
      expect(blockLabel("Click to view bash", null)).toBe("Click to view bash");
    },
  }, async () => { await tearDown(); dom.restore(); await setUp(); }));
});

describe("matchToolKey", () => {
  it("matchToolKey", () => inTurn({
    "matches an exact tool name case-insensitively": () => {
      expect(matchToolKey(" BASH ")).toBe("bash");
      expect(matchToolKey("Counter")).toBe("counter");
    },
    "matches a tool key inside a qualified name": () => {
      expect(matchToolKey("mcp__counter___counter__executemethod")).toBe("counter");
    },
    "returns null for unknown or blank names": () => {
      expect(matchToolKey("customTool")).toBeNull();
      expect(matchToolKey("   ")).toBeNull();
    },
  }, async () => { await tearDown(); dom.restore(); await setUp(); }));
});

describe("metadataKeysFor", () => {
  it("metadataKeysFor", () => inTurn({
    "returns the mapped key plus path for file-based tools": () => {
      expect(metadataKeysFor("read")).toEqual(["file_path", "path"]);
    },
    "returns only the mapped key for other known tools": () => {
      expect(metadataKeysFor("bash")).toEqual(["description"]);
      expect(metadataKeysFor("counter")).toEqual(["method"]);
    },
    "returns no keys for unknown tools": () => {
      expect(metadataKeysFor("customTool")).toEqual([]);
    },
  }, async () => { await tearDown(); dom.restore(); await setUp(); }));
});

describe("SessionView blocks", () => {
  it("renders a distinct human-case label per block and routes tool names case-insensitively", async () => {
    const initial = {
      success: true,
      data: {
        name: "x",
        entries: [
          {
            role: "assistant",
            text: "hi",
            hasThinking: true,
            tools: [
              { id: "1", name: "bash" },
              { id: "2", name: " BASH " },
              { id: "3", name: "edit" },
              { id: "4", name: "read" },
              { id: "5", name: "write" },
              { id: "6", name: "customTool" },
            ],
          },
        ],
        online: true,
        status: "idle",
      },
    };
    bootInitial = initial;
    const { container } = render(<SessionView name="x" initial={initial as any} />);
    await act();
    const labels = Array.from(container.querySelectorAll("summary")).map(
      (s) => s.textContent
    );
    expect(labels).toEqual([
      "Click to view thinking",
      "Click to view bash",
      "Click to view bash",
      "Click to view edit",
      "Click to view read",
      "Click to view write",
      "Click to view customTool",
    ]);
  });

  it("renders diff output for edit/read/write and generic payloads for bash/unknown tools", async () => {
    const initial = {
      success: true,
      data: {
        name: "x",
        entries: [
          {
            role: "assistant",
            text: "hi",
            tools: [
              {
                id: "e",
                name: "edit",
                resultHtml: "<p>diff-html</p>",
              },
              {
                id: "w",
                name: "write",
                resultHtml: "<p>write-html</p>",
              },
              {
                id: "r",
                name: "read",
                resultHtml: "<p>read-html</p>",
              },
              {
                id: "b",
                name: "bash",
                input: { cmd: "ls" },
                result: '{"ok":true}',
              },
              { id: "u", name: "customTool", input: { key: "value" } },
            ],
          },
        ],
        online: true,
        status: "idle",
      },
    };
    bootInitial = initial;
    const { container } = render(<SessionView name="x" initial={initial as any} />);
    await act();
    const details = await open(summaryFor(container, "Click to view edit"));
    expect(details.className).toBe("border-border mt-1 rounded-sm border p-2 pl-4");
    expect(details.querySelector(".lazy-body")?.innerHTML).toBe("<p>diff-html</p>");
    expect(details.querySelector("pre")).toBeNull();

    const write = await open(summaryFor(container, "Click to view write"));
    expect(write.querySelector(".lazy-body")?.innerHTML).toBe("<p>write-html</p>");
    const read = await open(summaryFor(container, "Click to view read"));
    expect(read.querySelector(".lazy-body")?.innerHTML).toBe("<p>read-html</p>");

    const bash = await open(summaryFor(container, "Click to view bash"));
    expect(bash.querySelector("pre")?.textContent).toContain('"cmd": "ls"');
    expect(bash.textContent).toContain('"ok": true');

    const generic = await open(summaryFor(container, "Click to view customTool"));
    expect(generic.querySelector("pre")?.textContent).toContain('"key": "value"');
  });

  it("mounts a block body only on first open and refetches thinking with Update", async () => {
    const thinkingCalls: string[] = [];
    // @ts-ignore
    dom.setFetch(mock(async (url: string) => {
      const u = String(url);
      if (u.includes("/my/api/session/thinking")) {
        thinkingCalls.push(u);
        return { json: async () => ({ success: true, thinking: "secret thoughts" }) } as any;
      }
      if (u.includes("/my/api/session")) {
        return { json: async () => bootInitial } as any;
      }
      return { json: async () => ({}) } as any;
    }));
    const initial = {
      success: true,
      data: {
        name: "x",
        entries: [{ id: 7, role: "assistant", text: "hi", hasThinking: true }],
        online: true,
        status: "idle",
      },
    };
    bootInitial = initial;
    const { container } = render(<SessionView name="x" initial={initial as any} />);
    await act();
    expect(container.querySelector("details pre")).toBeNull();
    expect(thinkingCalls.length).toBe(0);

    const details = await open(summaryFor(container, "Click to view thinking"));
    expect(details.getAttribute("data-entry-id")).toBe("7");
    expect(thinkingCalls.length).toBe(1);
    expect(thinkingCalls[0]).toContain(
      "/my/api/session/thinking?name=x&index=7"
    );
    expect(details.querySelector("pre")?.textContent).toBe("secret thoughts");

    const update = Array.from(details.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Update"
    ) as HTMLButtonElement;
    expect(update).toBeTruthy();
    await act(() => {
      update.click();
    }, 50);
    expect(thinkingCalls.length).toBe(2);
  });

  it("the Bash label: its description, also one that comes with the result", () => inTurn({
    "shows a normalized, escaped Bash description in the label and falls back when absent": async () => {
      const initial = {
        success: true,
        data: {
          name: "x",
          entries: [
            {
              role: "assistant",
              text: "hi",
              tools: [
                {
                  id: "d",
                  name: "bash",
                  input: {
                    cmd: "ls",
                    description: "  Run   the\tfull\nBun <test> suite  ",
                  },
                },
                { id: "n", name: "bash", input: { cmd: "pwd", description: "   " } },
                { id: "m", name: "bash", input: { cmd: "echo", description: 42 } },
              ],
            },
          ],
          online: true,
          status: "idle",
        },
      };
      bootInitial = initial;
      const { container } = render(<SessionView name="x" initial={initial as any} />);
      await act();
      const labels = Array.from(container.querySelectorAll("summary")).map(
        (s) => s.textContent
      );
      expect(labels).toEqual([
        "Click to view bash (Run the full Bun <test> suite)",
        "Click to view bash",
        "Click to view bash",
      ]);
      const summary = summaryFor(
        container,
        "Click to view bash (Run the full Bun <test> suite)"
      );
      expect(summary.querySelector("test")).toBeNull();
      expect(summary.textContent).toContain("<test>");
    },
    "updates the Bash label when a description arrives with the on-demand result": async () => {
      let toolResultCalls = 0;
      // @ts-ignore
      dom.setFetch(mock(async (url: string) => {
        const u = String(url);
        if (u.includes("/my/api/session/tool-result")) {
          toolResultCalls += 1;
          return {
            json: async () => ({
              success: true,
              input: { cmd: "ls", description: "Check working tree" },
              result: "ok",
            }),
          } as any;
        }
        if (u.includes("/my/api/session")) {
          return { json: async () => bootInitial } as any;
        }
        return { json: async () => ({}) } as any;
      }));
      const initial = {
        success: true,
        data: {
          name: "x",
          entries: [
            { role: "assistant", text: "hi", tools: [{ id: "b", name: "bash" }] },
          ],
          online: true,
          status: "idle",
        },
      };
      bootInitial = initial;
      const { container } = render(<SessionView name="x" initial={initial as any} />);
      await act();
      expect(summaryFor(container, "Click to view bash")).toBeTruthy();
      expect(
        summaryFor(container, "Click to view bash (Check working tree)")
      ).toBeFalsy();
      expect(toolResultCalls).toBe(0);

      await open(summaryFor(container, "Click to view bash"));
      expect(toolResultCalls).toBe(1);
      expect(
        summaryFor(container, "Click to view bash (Check working tree)")
      ).toBeTruthy();
      expect(summaryFor(container, "Click to view bash")).toBeFalsy();
    },
  }, async () => { await tearDown(); dom.restore(); await setUp(); }));

  it("a fold with only metadata or a path fetches once when opened", () => inTurn({
    "fetches a Bash fold with description-only input once when opened, then renders the full payload": async () => {
      let toolResultCalls = 0;
      // @ts-ignore
      dom.setFetch(mock(async (url: string) => {
        const u = String(url);
        if (u.includes("/my/api/session/tool-result")) {
          toolResultCalls += 1;
          return {
            json: async () => ({
              success: true,
              input: { cmd: "ls", description: "Run the full Bun test suite" },
              result: '{"ok":true}',
            }),
          } as any;
        }
        if (u.includes("/my/api/session")) {
          return { json: async () => bootInitial } as any;
        }
        return { json: async () => ({}) } as any;
      }));
      const initial = {
        success: true,
        data: {
          name: "x",
          entries: [
            {
              role: "assistant",
              text: "hi",
              tools: [
                {
                  id: "d",
                  name: "bash",
                  input: { description: "  Run   the\tfull\nBun test suite  " },
                },
              ],
            },
          ],
          online: true,
          status: "idle",
        },
      };
      bootInitial = initial;
      const { container } = render(<SessionView name="x" initial={initial as any} />);
      await act();
      expect(
        summaryFor(container, "Click to view bash (Run the full Bun test suite)")
      ).toBeTruthy();
      expect(toolResultCalls).toBe(0);
      expect(container.querySelector("details pre")).toBeNull();

      const details = await open(
        summaryFor(container, "Click to view bash (Run the full Bun test suite)")
      );
      expect(toolResultCalls).toBe(1);
      expect(details.querySelector("pre")?.textContent).toContain('"cmd": "ls"');
      expect(details.textContent).toContain('"ok": true');
      expect(
        summaryFor(container, "Click to view bash (Run the full Bun test suite)")
      ).toBeTruthy();
    },
    "fetches a counter fold whose input has only method metadata when opened": async () => {
      let toolResultCalls = 0;
      // @ts-ignore
      dom.setFetch(mock(async (url: string) => {
        const u = String(url);
        if (u.includes("/my/api/session/tool-result")) {
          toolResultCalls += 1;
          return {
            json: async () => ({
              success: true,
              input: { method: "someMethod", content: "full counter payload" },
              result: "counter output",
            }),
          } as any;
        }
        if (u.includes("/my/api/session")) {
          return { json: async () => bootInitial } as any;
        }
        return { json: async () => ({}) } as any;
      }));
      const initial = {
        success: true,
        data: {
          name: "x",
          entries: [
            {
              role: "assistant",
              text: "hi",
              tools: [
                {
                  id: "counter-1",
                  name: "counter",
                  input: { method: "someMethod" },
                },
              ],
            },
          ],
          online: true,
          status: "idle",
        },
      };
      bootInitial = initial;
      const { container } = render(<SessionView name="x" initial={initial as any} />);
      await act();
      expect(summaryFor(container, "Click to view counter (someMethod)")).toBeTruthy();
      expect(toolResultCalls).toBe(0);
      expect(container.querySelector("details pre")).toBeNull();

      const details = await open(
        summaryFor(container, "Click to view counter (someMethod)")
      );
      expect(toolResultCalls).toBe(1);
      expect(details.querySelector("pre")?.textContent).toContain(
        '"content": "full counter payload"'
      );
      expect(details.textContent).toContain("counter output");
      expect(summaryFor(container, "Click to view counter (someMethod)")).toBeTruthy();
    },
    "fetches a path-only read/edit/write fold once when opened, then renders the diff": async () => {
      for (const name of ["read", "edit", "write"]) {
        let toolResultCalls = 0;
        // @ts-ignore
        dom.setFetch(mock(async (url: string) => {
          const u = String(url);
          if (u.includes("/my/api/session/tool-result")) {
            toolResultCalls += 1;
            return {
              json: async () => ({
                success: true,
                input: { file_path: "/tmp/f.txt", content: "full" },
                resultHtml: `<p>${name}-diff</p>`,
              }),
            } as any;
          }
          if (u.includes("/my/api/session")) {
            return { json: async () => bootInitial } as any;
          }
          return { json: async () => ({}) } as any;
        }));
        const initial = {
          success: true,
          data: {
            name: "x",
            entries: [
              {
                role: "assistant",
                text: "hi",
                tools: [
                  { id: `t-${name}`, name, input: { file_path: "  /tmp/f.txt  " } },
                ],
              },
            ],
            online: true,
            status: "idle",
          },
        };
        bootInitial = initial;
        const { container } = render(<SessionView name="x" initial={initial as any} />);
        await act();
        const label = `Click to view ${name} (/tmp/f.txt)`;
        expect(summaryFor(container, label)).toBeTruthy();
        expect(toolResultCalls).toBe(0);

        const details = await open(summaryFor(container, label));
        expect(toolResultCalls).toBe(1);
        expect(details.querySelector(".lazy-body")?.innerHTML).toBe(
          `<p>${name}-diff</p>`
        );
        expect(summaryFor(container, label)).toBeTruthy();
      }
    },
  }, async () => { await tearDown(); dom.restore(); await setUp(); }));

  it("a complete local input or path label is never fetched", () => inTurn({
    "does not fetch a Bash tool with a complete local input when opened": async () => {
      let toolResultCalls = 0;
      // @ts-ignore
      dom.setFetch(mock(async (url: string) => {
        const u = String(url);
        if (u.includes("/my/api/session/tool-result")) {
          toolResultCalls += 1;
          return { json: async () => ({ success: true }) } as any;
        }
        if (u.includes("/my/api/session")) {
          return { json: async () => bootInitial } as any;
        }
        return { json: async () => ({}) } as any;
      }));
      const initial = {
        success: true,
        data: {
          name: "x",
          entries: [
            {
              role: "assistant",
              text: "hi",
              tools: [
                { id: "c", name: "bash", input: { cmd: "pwd" }, result: "out" },
              ],
            },
          ],
          online: true,
          status: "idle",
        },
      };
      bootInitial = initial;
      const { container } = render(<SessionView name="x" initial={initial as any} />);
      await act();
      const details = await open(summaryFor(container, "Click to view bash"));
      expect(toolResultCalls).toBe(0);
      expect(details.querySelector("pre")?.textContent).toContain('"cmd": "pwd"');
      expect(details.textContent).toContain("out");
    },
    "labels read/edit/write from initial nested path metadata without fetching": async () => {
      let toolResultCalls = 0;
      // @ts-ignore
      dom.setFetch(mock(async (url: string) => {
        const u = String(url);
        if (u.includes("/my/api/session/tool-result")) {
          toolResultCalls += 1;
          return { json: async () => ({ success: true }) } as any;
        }
        if (u.includes("/my/api/session")) {
          return { json: async () => bootInitial } as any;
        }
        return { json: async () => ({}) } as any;
      }));
      const initial = {
        success: true,
        data: {
          name: "x",
          entries: [
            {
              role: "assistant",
              text: "hi",
              tools: [
                { id: "r", name: "read", input: { file_path: "  /tmp/read.txt  " } },
                { id: "e", name: "edit", input: { file_path: "/tmp/edit.txt" } },
                { id: "w", name: "write", input: { path: "/tmp/write.txt" } },
              ],
            },
          ],
          online: true,
          status: "idle",
        },
      };
      bootInitial = initial;
      const { container } = render(<SessionView name="x" initial={initial as any} />);
      await act();
      expect(
        Array.from(container.querySelectorAll("summary")).map((s) => s.textContent)
      ).toEqual([
        "Click to view read (/tmp/read.txt)",
        "Click to view edit (/tmp/edit.txt)",
        "Click to view write (/tmp/write.txt)",
      ]);
      expect(toolResultCalls).toBe(0);
    },
    "does not fetch read/edit/write folds with a complete local input": async () => {
      for (const name of ["read", "edit", "write"]) {
        let toolResultCalls = 0;
        // @ts-ignore
        dom.setFetch(mock(async (url: string) => {
          const u = String(url);
          if (u.includes("/my/api/session/tool-result")) {
            toolResultCalls += 1;
            return { json: async () => ({ success: true }) } as any;
          }
          if (u.includes("/my/api/session")) {
            return { json: async () => bootInitial } as any;
          }
          return { json: async () => ({}) } as any;
        }));
        const initial = {
          success: true,
          data: {
            name: "x",
            entries: [
              {
                role: "assistant",
                text: "hi",
                tools: [
                  {
                    id: `c-${name}`,
                    name,
                    input: { file_path: "/tmp/c.txt", content: "full" },
                    resultHtml: "<p>cached</p>",
                  },
                ],
              },
            ],
            online: true,
            status: "idle",
          },
        };
        bootInitial = initial;
        const { container } = render(<SessionView name="x" initial={initial as any} />);
        await act();
        const details = await open(
          summaryFor(container, `Click to view ${name} (/tmp/c.txt)`)
        );
        expect(toolResultCalls).toBe(0);
        expect(details.querySelector(".lazy-body")?.innerHTML).toBe("<p>cached</p>");
      }
    },
  }, async () => { await tearDown(); dom.restore(); await setUp(); }));

  it("composes dynLabel into the fold summary only when present", async () => {
    const initial = {
      success: true,
      data: {
        name: "x",
        entries: [
          {
            role: "assistant",
            text: "hi",
            tools: [
              {
                id: "b",
                name: "bash",
                input: { cmd: "ls", description: "  ls   -la  " },
              },
              { id: "r", name: "read", input: { file_path: "/tmp/a.txt" } },
              { id: "g", name: "customTool", input: { key: "value" } },
            ],
          },
        ],
        online: true,
        status: "idle",
      },
    };
    bootInitial = initial;
    const { container } = render(<SessionView name="x" initial={initial as any} />);
    await act();
    expect(
      Array.from(container.querySelectorAll("summary")).map((s) => s.textContent)
    ).toEqual([
      "Click to view bash (ls -la)",
      "Click to view read (/tmp/a.txt)",
      "Click to view customTool",
    ]);

    const summaries = Array.from(container.querySelectorAll("summary"));
    const bashDetail = summaries[0]!.querySelector("span.text-text-muted");
    expect(bashDetail?.textContent).toBe(" (ls -la)");
    expect(bashDetail?.getAttribute("class")).toBe("text-text-muted font-normal");
    expect(summaries[0]!.firstChild?.textContent).toBe("Click to view bash");
    expect(bashDetail?.textContent).not.toContain("Click to view bash");
    const readDetail = summaries[1]!.querySelector("span.text-text-muted");
    expect(readDetail?.textContent).toBe(" (/tmp/a.txt)");
    expect(readDetail?.getAttribute("class")).toBe("text-text-muted font-normal");
    expect(summaries[1]!.firstChild?.textContent).toBe("Click to view read");
    expect(readDetail?.textContent).not.toContain("Click to view read");
    expect(summaries[2]!.querySelector("span.text-text-muted")).toBeNull();
  });
});
