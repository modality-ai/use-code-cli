import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_UPLOAD_BYTES } from "../../../../../config/constants";
import type { CdpRunner } from "../../../../../lib/see-pick";
import type { ScreenshotResult, SeeDeps } from "../../../../../scripts/commands/see";
import { ADVISORY_BOX_CAP, BACKGROUND_TAB_NOTE, DAEMON_RECOVERING_NOTE, SEE_FLIGHT_HEADER } from "../../../../../lib/see-pick";
import { uploadsDir } from "../../../../../lib/uploads";
import { POST as capture } from "../capture/route";
import { POST as count } from "../count/route";
import { POST as pick } from "../pick/route";
import { POST as rect } from "../rect/route";
import { POST as pickCapture } from "../pick-capture/route";
import { POST as rank } from "../rank/route";
import { POST as tabs } from "../tabs/route";
import { cdpGate, resetBrowserConnectionForTests, seeApi, seeAsJson, seeSignal } from "../see-runner";

// Uploads already point into the preload's temp HOME; the screenshot source is a temp PNG too.
const shotFile = join(mkdtempSync(join(tmpdir(), "see-routes-")), "shot.png");
writeFileSync(shotFile, Buffer.from("89504e470d0a1a0a0000000d4948445200000003000000020806000000", "hex"));

const original = { ...seeApi };
let cdpCalls: string[][];
let connectCalls: number;
let logSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  cdpCalls = [];
  // Fail loudly if a test forgets to stub the browser.
  seeApi.cdp = async () => {
    throw new Error("unstubbed cdp call");
  };
  seeApi.see = () => async () => {
    throw new Error("unstubbed see call");
  };
  // The automatic `use-cdp-cli connect --auto` never runs for real: it fails unless a test says otherwise.
  connectCalls = 0;
  resetBrowserConnectionForTests();
  seeApi.connect = async () => {
    connectCalls++;
    return false;
  };
  logSpy = spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  Object.assign(seeApi, original);
  logSpy.mockRestore();
});

const post = (handler: (r: Request) => Promise<Response>, body: unknown) =>
  handler(new Request("http://localhost/my/api/see/x", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }));
const evalOut = (value: unknown) => JSON.stringify({ success: true, result: `Script ran on page and returned:\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`` });
function cdp(...outs: string[]): CdpRunner {
  return async (args) => {
    cdpCalls.push(args);
    return { stdout: outs.shift() ?? "", stderr: "" };
  };
}
/** The real see code path (uploads copy, size limit, error mapping) over a fake screenshot. */
function seeWith(result: ScreenshotResult, deps: SeeDeps = {}) {
  // pageUrl defaults to "unknown" so page/full captures never shell out to the real use-cdp-cli.
  return () => seeAsJson({ screenshot: async () => result, pageUrl: async () => null, ...deps });
}

describe("POST /my/api/see/capture", () => {
  it("returns see --json data for an element capture", async () => {
    seeApi.see = seeWith({ success: true, path: shotFile, rect: { x: 0, y: 0, width: 1.5, height: 1 }, dpr: 2, pixels: { width: 4, height: 2 } });
    const res = await post(capture, { selector: '[data-testid="send"]' });
    const json = await res.json();
    expect([res.status, json.success, json.data.mode, json.data.selector]).toEqual([200, true, "element", '[data-testid="send"]']);
    expect(json.data.marker).toBe(`[image: ${json.data.path}]`);
    expect([json.data.rect, json.data.dpr, json.data.pixels]).toEqual([{ x: 0, y: 0, width: 1.5, height: 1 }, 2, { width: 4, height: 2 }]);
    expect(json.data.prompt).toContain("-> MATCH.");
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("keeps the MISMATCH verdict when the pixels disagree with rect x dpr", async () => {
    seeApi.see = seeWith({ success: true, path: shotFile, rect: { x: 0, y: 0, width: 1.5, height: 1 }, dpr: 2, pixels: { width: 3, height: 2 } });
    const json = await (await post(capture, { selector: "#a" })).json();
    expect(json.data.prompt).toContain("must be 4x2 px; it is 3x2 -> MISMATCH");
  });

  it("page/full captures keep no size invariant", async () => {
    seeApi.see = seeWith({ success: true, path: shotFile });
    const json = await (await post(capture, { full: true })).json();
    expect([json.data.mode, json.data.rect, json.data.selector]).toEqual(["full", undefined, undefined]);
    expect(json.data.prompt).toContain("no size invariant");
  });

  // Each failure keeps see's verbatim message and its own code (S6 / S8e / S8b / S8c / S8d / S8a).
  const failures: [string, string, ScreenshotResult, SeeDeps, string][] = [
    ["not-found", "#gone", { success: false, error: 'Element not found for selector "#gone"' }, {}, 'No element matches selector "#gone".'],
    ["zero-size", "#zero", { success: false, error: 'Element "#zero" has zero width or height; nothing to capture' }, {}, 'Cannot capture "#zero": Element "#zero" has zero width or height; nothing to capture'],
    ["not-rendered", "#hidden", { success: false, error: 'Element "#hidden" is not rendered (display:none, visibility:hidden or a hidden ancestor); nothing to capture' }, {}, 'Cannot capture "#hidden": Element "#hidden" is not rendered'],
    ["no-image", "@e11", { success: false, error: 'Screenshot produced no image for "@e11"' }, {}, 'Cannot capture "@e11": Screenshot produced no image for "@e11"'],
    ["too-large", "#big", { success: true, path: shotFile }, { fileSize: () => MAX_UPLOAD_BYTES + 1 }, "the limit is 10 MB."],
    ["unreachable", "#app", { success: false, error: "No browser connected" }, {}, "Screenshot failed: No browser connected Run `use-cdp-cli connect`"],
  ];
  for (const [code, selector, result, deps, message] of failures) {
    it(`${code}: verbatim error + code`, async () => {
      seeApi.see = seeWith(result, deps);
      const json = await (await post(capture, { selector })).json();
      expect([json.success, json.code]).toEqual([false, code]);
      expect(json.error).toContain(message);
    });
  }

  it("the failure codes are all different", () => {
    expect(new Set(failures.map(([code]) => code)).size).toBe(failures.length);
  });

  it("rejects a malformed body with 400", async () => {
    for (const body of [{ selector: 3 }, { full: "yes" }]) {
      const res = await post(capture, body);
      expect([res.status, (await res.json()).code]).toEqual([400, "invalid-args"]);
    }
  });
});

describe("POST /my/api/see/pick-capture", () => {
  const meta = { dpr: 2, scroll: { x: 0, y: 1200 }, viewport: { w: 1280, h: 800 }, doc: { w: 1280, h: 2000 } };
  const nodes = [[0, 0, 0, 1280, 2000, -1], [1, 0, 0, 1280, 2000, 0], [2, 1028, 1840, 228, 56, 1]];

  it("returns {capture, nodes, scrollAfter} in the spec shape", async () => {
    seeApi.cdp = cdp(JSON.stringify({ success: true, result: "* 2. A" }), evalOut({ ...meta, nodes }), evalOut({ x: 0, y: 1150 }), JSON.stringify({ success: true, result: "* 2. A" }));
    seeApi.see = seeWith({ success: true, path: shotFile });
    const json = await (await post(pickCapture, { mode: "page" })).json();
    expect(json.success).toBe(true);
    // `tab` is present only when the tab list was readable (here it was).
    expect(Object.keys(json.data).sort()).toEqual(["capture", "nodes", "scrollAfter", "tab", "tabTitle"]);
    expect(json.data.nodes).toEqual(nodes);
    expect(json.data.scrollAfter).toEqual({ x: 0, y: 1150 });
    expect(json.data.capture).toMatchObject({ mode: "page", ...meta });
    expect(json.data.capture.url).toStartWith("/my/api/upload-list/see-");
    // The best-effort tab read comes first; the capture itself is the two evals;
    // the last read makes sure the same tab was in front all along.
    expect(cdpCalls.map((c) => c[0])).toEqual(["tab", "eval", "eval", "tab"]);
    expect(json.data.tab).toBe(2);
  });

  it("an unreachable browser fails before any screenshot, after one connect and no second", async () => {
    // The tab read fails first (ignored, it is best effort); the dump decides.
    seeApi.cdp = cdp(JSON.stringify({ success: false, error: "No browser connected" }), JSON.stringify({ success: false, error: "No browser connected" }));
    const json = await (await post(pickCapture, {})).json();
    expect(json).toEqual({ success: false, error: "No browser connected", code: "unreachable" });
    // One automatic connect was tried; a failed one is not repeated, so Chrome asks once.
    expect(connectCalls).toBe(1);
  });

  it("the first action waits for one connect --auto, then runs", async () => {
    const nodes = [{ i: 0, tag: "body", rect: { x: 0, y: 0, w: 10, h: 10 } }];
    const order: string[] = [];
    const run = cdp(evalOut({ ...meta, nodes }), evalOut({ x: 0, y: 0 }));
    seeApi.cdp = (args) => {
      order.push("cdp");
      return args[0] === "tab" ? Promise.resolve({ stdout: JSON.stringify({ success: true, result: "* 2. A" }), stderr: "" }) : run(args);
    };
    seeApi.see = seeWith({ success: true, path: shotFile });
    seeApi.connect = async () => {
      connectCalls++;
      order.push("connect");
      return true;
    };
    const json = await (await post(pickCapture, {})).json();
    expect(json.success).toBe(true);
    expect(order[0]).toBe("connect");
    expect(connectCalls).toBe(1);
    // Connected now: the next action does not connect again.
    seeApi.cdp = cdp(JSON.stringify({ success: true, result: "* 2. A" }), evalOut({ ...meta, nodes }), evalOut({ x: 0, y: 0 }), JSON.stringify({ success: true, result: "* 2. A" }));
    expect((await (await post(pickCapture, {})).json()).success).toBe(true);
    expect(connectCalls).toBe(1);
  });

  it("a connection that drops later reconnects once and retries", async () => {
    const nodes = [{ i: 0, tag: "body", rect: { x: 0, y: 0, w: 10, h: 10 } }];
    seeApi.see = seeWith({ success: true, path: shotFile });
    seeApi.connect = async () => {
      connectCalls++;
      return true;
    };
    seeApi.cdp = cdp(JSON.stringify({ success: true, result: "* 2. A" }), evalOut({ ...meta, nodes }), evalOut({ x: 0, y: 0 }), JSON.stringify({ success: true, result: "* 2. A" }));
    expect((await (await post(pickCapture, {})).json()).success).toBe(true);
    // The tab read succeeds, then the dump is the action that drops: one reconnect,
    // then the whole operation retried from the start (tab read, dump, scroll).
    seeApi.cdp = cdp(
      JSON.stringify({ success: true, result: "* 2. A" }),
      JSON.stringify({ success: false, error: "No browser connected" }),
      JSON.stringify({ success: true, result: "* 2. A" }),
      evalOut({ ...meta, nodes }),
      evalOut({ x: 0, y: 0 }),
      JSON.stringify({ success: true, result: "* 2. A" }),
    );
    expect((await (await post(pickCapture, {})).json()).success).toBe(true);
    // One connect before the first action, one after the drop.
    expect(connectCalls).toBe(2);
  });

  it("a failure other than unreachable never reconnects", async () => {
    seeApi.connect = async () => {
      connectCalls++;
      return true;
    };
    seeApi.see = seeWith({ success: false, error: "Element not found" });
    const json = await (await post(capture, { selector: "#gone" })).json();
    expect(json.code).toBe("not-found");
    // Only the connect before the first action.
    expect(connectCalls).toBe(1);
  });

  it("rejects an unknown mode", async () => {
    expect((await post(pickCapture, { mode: "element" })).status).toBe(400);
  });

  it("tab: a pin switches before capturing; no pin keeps today's two evals", async () => {
    seeApi.cdp = cdp(
      JSON.stringify({ success: true, result: "* 2. A\n  3. B" }),
      JSON.stringify({ success: true, result: { result: "## Pages\n3: B [selected]" } }),
      evalOut({ ...meta, nodes }),
      evalOut({ x: 0, y: 1150 }),
      JSON.stringify({ success: true, result: "  2. A\n* 3. B" }),
    );
    seeApi.see = seeWith({ success: true, path: shotFile });
    const json = await (await post(pickCapture, { tab: { index: 3, titleFragment: "B" } })).json();
    expect(json.success).toBe(true);
    expect(cdpCalls.map((c) => c[0])).toEqual(["tab", "select-page", "eval", "eval", "tab"]);
  });

  it("tab: a nested Error: No page found is a failure even though the outer success is true", async () => {
    seeApi.cdp = cdp(
      JSON.stringify({ success: true, result: "* 3. B" }),
      JSON.stringify({ success: true, result: { success: true, tool: "select_page", result: "Error: No page found" } }),
    );
    const json = await (await post(pickCapture, { tab: { index: 3, titleFragment: "B" } })).json();
    expect(json).toEqual({ success: false, error: "No page found", code: "no-page" });
    // No capture ran after the failed switch.
    expect(cdpCalls.map((c) => c[0])).toEqual(["tab", "select-page"]);
  });

  it("tab: a pin whose title changed is tab-gone, before any capture", async () => {
    seeApi.cdp = cdp(JSON.stringify({ success: true, result: "* 2. B" }));
    const json = await (await post(pickCapture, { tab: { index: 3, titleFragment: "B" } })).json();
    expect(json).toEqual({ success: false, error: "Tab 3 is gone or changed.", code: "tab-gone" });
    expect(cdpCalls.map((c) => c[0])).toEqual(["tab"]);
  });

  it("tab: validates the pin shape and accepts null (follow focused)", async () => {
    for (const tab of [{}, { index: -1, titleFragment: "x" }, { index: 1.5, titleFragment: "x" }, { index: 1 }, { index: 1, titleFragment: 2 }, [1, "x"]]) {
      expect([JSON.stringify(tab), (await post(pickCapture, { tab })).status]).toEqual([JSON.stringify(tab), 400]);
    }
    expect(cdpCalls).toEqual([]);
    seeApi.cdp = cdp(JSON.stringify({ success: true, result: "* 2. A" }), evalOut({ ...meta, nodes }), evalOut({ x: 0, y: 0 }), JSON.stringify({ success: true, result: "* 2. A" }));
    seeApi.see = seeWith({ success: true, path: shotFile });
    expect((await (await post(pickCapture, { tab: null })).json()).success).toBe(true);
    expect(cdpCalls.map((c) => c[0])).toEqual(["tab", "eval", "eval", "tab"]);
  });
});

describe("POST /my/api/see/tabs", () => {
  it("parses tab --json and reads the focused tab's URL once", async () => {
    seeApi.cdp = cdp(JSON.stringify({ success: true, result: "* 2. A\n  3. Example" }), JSON.stringify({ success: true, result: { url: "http://localhost:3000/a" } }));
    const json = await (await post(tabs, {})).json();
    expect(json).toEqual({
      success: true,
      data: { tabs: [{ index: 2, titleFragment: "A", focused: true }, { index: 3, titleFragment: "Example", focused: false }], focused: 2, focusedUrl: "http://localhost:3000/a" },
    });
    expect(cdpCalls).toEqual([["tab"], ["get", "url", "html"]]);
  });

  it("an unreachable browser is verbatim with code unreachable", async () => {
    seeApi.cdp = cdp(JSON.stringify({ success: false, error: "No browser connected" }));
    expect(await (await post(tabs, {})).json()).toEqual({ success: false, error: "No browser connected", code: "unreachable" });
  });

  it("requests that arrive together wait for one connect before touching the browser", async () => {
    let cdpRuns = 0;
    seeApi.cdp = async () => {
      cdpRuns++;
      return { stdout: JSON.stringify({ success: false, error: "No browser connected" }), stderr: "" };
    };
    let release!: (ok: boolean) => void;
    seeApi.connect = () => {
      connectCalls++;
      return new Promise<boolean>((r) => (release = r));
    };
    const all = Promise.all([post(pickCapture, {}), post(tabs, {}), post(pick, { i: 1 })]);
    // While the connect is open, every request waits: none has reached the browser.
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 1));
    expect(cdpRuns).toBe(0);
    expect(connectCalls).toBe(1);
    release(false);
    const results = await Promise.all((await all).map((r) => r.json()));
    expect(results.map((r) => r.code)).toEqual(["unreachable", "unreachable", "unreachable"]);
    // Still one connect: a failed one is not repeated, so Chrome asked once.
    expect(connectCalls).toBe(1);
  });
});

describe("POST /my/api/see/pick", () => {
  it("returns the ranked selector for a verified click", async () => {
    const data = { i: 2, selector: '[data-testid="send"]', kind: "testid", matchCount: 1, tag: "button", rect: { x: 1028, y: 1840, w: 228, h: 56 }, verified: true, adjusted: false };
    seeApi.cdp = cdp(evalOut(data));
    const json = await (await post(pick, { i: 2, x: 1100, y: 1860 })).json();
    expect(json).toEqual({ success: true, data });
    expect(cdpCalls[0]![1]).toContain('{"op":"pick","i":2,"x":1100,"y":1860}');
  });

  it("a pick whose connection dropped reconnects once and retries", async () => {
    const data = { i: 2, selector: "#a", kind: "id", matchCount: 1, tag: "div", rect: { x: 0, y: 0, w: 1, h: 1 }, verified: false, adjusted: false };
    seeApi.cdp = cdp(JSON.stringify({ success: false, error: "No browser connected" }), evalOut(data));
    seeApi.connect = async () => {
      connectCalls++;
      return true;
    };
    expect(await (await post(pick, { i: 2 })).json()).toEqual({ success: true, data });
    // One connect before the pick, one after it found the browser unreachable.
    expect(connectCalls).toBe(2);
  });

  it("a Parent/Child step sends only the index", async () => {
    seeApi.cdp = cdp(evalOut({ miss: true }));
    const json = await (await post(pick, { i: 1 })).json();
    expect(json.code).toBe("miss");
    expect(cdpCalls[0]![1]).toContain('{"op":"pick","i":1})');
  });

  it("keep:true (list pick) is forwarded with i and the point; keep:false is dropped", async () => {
    const data = { i: 4, selector: "#code", kind: "id", matchCount: 1, tag: "code", rect: { x: 600, y: 140, w: 80, h: 24 }, verified: false, adjusted: false };
    seeApi.cdp = cdp(evalOut(data), evalOut(data));
    expect(await (await post(pick, { i: 4, x: 610, y: 155, keep: true })).json()).toEqual({ success: true, data });
    expect(cdpCalls[0]![1]).toContain('{"op":"pick","i":4,"x":610,"y":155,"keep":true}');
    await post(pick, { i: 4, keep: false });
    expect(cdpCalls[1]![1]).toContain('{"op":"pick","i":4})');
  });

  it("validates i and x/y", async () => {
    for (const body of [{}, { i: -1 }, { i: 1.5 }, { i: "2" }, { x: 1 }, { x: 1, y: "2" }, { i: 1, y: 2 }, "nope", { i: 1, keep: "yes" }, { x: 1, y: 2, keep: true }]) {
      expect([JSON.stringify(body), (await post(pick, body)).status]).toEqual([JSON.stringify(body), 400]);
    }
    expect(cdpCalls).toEqual([]);
  });
});

describe("POST /my/api/see/rank", () => {
  it("ranks a batch of rows in one eval", async () => {
    const rows = [{ i: 2, tag: "button", selector: '[data-testid="send"]', kind: "testid", matchCount: 1 }, { i: 7, miss: true }];
    seeApi.cdp = cdp(evalOut(rows));
    const json = await (await post(rank, { is: [2, 7] })).json();
    expect(json).toEqual({ success: true, data: { rows } });
    expect(cdpCalls).toHaveLength(1);
    expect(cdpCalls[0]![1]).toContain('{"op":"rank","is":[2,7]}');
  });

  it("validates is: a non-empty array of at most 200 node indexes", async () => {
    const tooMany = Array.from({ length: 201 }, (_, i) => i);
    for (const body of [{}, { is: [] }, { is: 3 }, { is: [1, -1] }, { is: [1.5] }, { is: ["2"] }, { is: tooMany }, "nope"]) {
      const res = await post(rank, body);
      expect([JSON.stringify(body).slice(0, 30), res.status, (await res.json()).code]).toEqual([JSON.stringify(body).slice(0, 30), 400, "invalid-args"]);
    }
    expect(cdpCalls).toEqual([]);
  });

  it("passes an unreachable browser through verbatim", async () => {
    seeApi.cdp = async () => {
      throw new Error("spawn failed");
    };
    expect(await (await post(rank, { is: [1] })).json()).toEqual({ success: false, error: "use-cdp-cli not found on PATH.", code: "unreachable" });
  });
});

describe("POST /my/api/see/count", () => {
  it("returns use-cdp-cli get count", async () => {
    seeApi.cdp = cdp(JSON.stringify({ success: true, result: { count: 3, selector: "nav a" } }));
    expect(await (await post(count, { selector: " nav a " })).json()).toEqual({ success: true, data: { count: 3 } });
    expect(cdpCalls).toEqual([["get", "count", "nav a"]]);
  });

  it("invalid selector and unreachable browser stay distinguishable", async () => {
    seeApi.cdp = cdp(JSON.stringify({ success: true, result: { success: true, result: "Error: SyntaxError: 'div[' is not a valid selector." } }));
    expect((await (await post(count, { selector: "div[" })).json()).code).toBe("invalid-selector");
    seeApi.cdp = cdp(JSON.stringify({ success: false, error: "No browser connected" }));
    expect(await (await post(count, { selector: "div" })).json()).toEqual({ success: false, error: "No browser connected", code: "unreachable" });
  });

  it("G3: empty, @ref and option-like selectors are invalid-selector (400) without calling the browser", async () => {
    for (const selector of ["", "  ", "@e12", "--full", undefined]) {
      const res = await post(count, { selector });
      expect([JSON.stringify(selector), res.status, (await res.json()).code]).toEqual([JSON.stringify(selector), 400, "invalid-selector"]);
    }
    expect(cdpCalls).toEqual([]);
  });

  it("a malformed body stays invalid-args", async () => {
    for (const body of [{ selector: 5 }, { selector: ["a"] }]) {
      const res = await post(count, body);
      expect([res.status, (await res.json()).code]).toEqual([400, "invalid-args"]);
    }
  });

  it("§3f.9.3: a >>> path resolves per root by one eval, not get count", async () => {
    seeApi.cdp = cdp(evalOut({ ok: true, count: 2, tag: "button" }));
    expect(await (await post(count, { selector: " #host >>> button.a " })).json()).toEqual({ success: true, data: { count: 2 } });
    expect(cdpCalls).toHaveLength(1);
    expect(cdpCalls[0]![0]).toBe("eval");
    expect(cdpCalls[0]![1]).toContain('"#host >>> button.a"');
  });

  it("§3f.9.3: an invalid path is 400 with the honest code; a missing host is 404", async () => {
    seeApi.cdp = cdp(evalOut({ ok: false, code: "invalid-selector", error: 'Invalid selector "a >>>": empty segment in a >>> path.' }));
    const invalid = await post(count, { selector: "a >>>" });
    expect([invalid.status, await invalid.json()]).toEqual([400, { success: false, code: "invalid-selector", error: 'Invalid selector "a >>>": empty segment in a >>> path.' }]);
    seeApi.cdp = cdp(evalOut({ ok: false, code: "not-found", error: '"#nope" has no accessible shadow root (it is closed or absent), so the >>> path cannot resolve.' }));
    const missing = await post(count, { selector: "#nope >>> b" });
    expect([missing.status, (await missing.json()).code]).toEqual([404, "not-found"]);
    // @ref stays rejected before any browser call.
    const before = cdpCalls.length;
    const ref = await post(count, { selector: "@e12" });
    expect([ref.status, cdpCalls.length]).toEqual([400, before]);
  });
});

describe("POST /my/api/see/rect (OQ-25 advisory highlight)", () => {
  const one = { x: 10, y: 20, w: 100, h: 40 };
  /** A plain-CSS eval answer, as the route's one eval returns it. */
  const cssOut = (value: unknown) => evalOut(value);

  it("plain CSS: one eval returns {count, rects} in the pick's document CSS px", async () => {
    seeApi.cdp = cdp(cssOut({ count: 1, rects: [one] }));
    const res = await post(rect, { selector: " #send " });
    expect([res.status, await res.json()]).toEqual([200, { success: true, data: { count: 1, rects: [one] } }]);
    expect(cdpCalls).toHaveLength(1);
    expect(cdpCalls[0]![0]).toBe("eval");
    expect(cdpCalls[0]![1]).toContain('"#send"');
    // The cap is applied in-page, so the document query never returns more.
    expect(cdpCalls[0]![1]).toContain(String(ADVISORY_BOX_CAP));
  });

  it("N > 1 returns every match's rect (no first-rect field, so no first-match box)", async () => {
    const rects = [one, { x: 10, y: 70, w: 100, h: 40 }, { x: 10, y: 120, w: 100, h: 40 }];
    seeApi.cdp = cdp(cssOut({ count: 3, rects }));
    const json = await (await post(rect, { selector: "nav a" })).json();
    expect(json).toEqual({ success: true, data: { count: 3, rects } });
    // The response shape has no privileged single rect.
    expect(Object.keys(json.data).sort()).toEqual(["count", "rects"]);
  });

  it("N = 0 is {count: 0, rects: []}", async () => {
    seeApi.cdp = cdp(cssOut({ count: 0, rects: [] }));
    expect(await (await post(rect, { selector: "#nope" })).json()).toEqual({ success: true, data: { count: 0, rects: [] } });
  });

  it(`a match list over the cap stays ${ADVISORY_BOX_CAP} rects in DOM order, with the whole count`, async () => {
    const rects = Array.from({ length: ADVISORY_BOX_CAP }, (_, n) => ({ x: n, y: 0, w: 10, h: 10 }));
    seeApi.cdp = cdp(cssOut({ count: 57, rects }));
    const json = await (await post(rect, { selector: "div" })).json();
    expect([json.data.count, json.data.rects.length]).toEqual([57, ADVISORY_BOX_CAP]);
    // DOM order preserved: the first rect is still the first match.
    expect(json.data.rects[0]).toEqual({ x: 0, y: 0, w: 10, h: 10 });
    expect(json.data.rects.at(-1)).toEqual({ x: ADVISORY_BOX_CAP - 1, y: 0, w: 10, h: 10 });
  });

  it("an invalid selector is 400 invalid-selector with the count route's wording", async () => {
    seeApi.cdp = cdp(cssOut({ error: "'div[' is not a valid selector" }));
    const res = await post(rect, { selector: "div[" });
    expect([res.status, await res.json()]).toEqual([
      400,
      { success: false, error: `Invalid selector "div[": 'div[' is not a valid selector`, code: "invalid-selector" },
    ]);
  });

  it(">>>: reuses the per-root walk and returns the LAST segment's rects, never the host's", async () => {
    seeApi.cdp = cdp(evalOut({ ok: true, count: 2, tag: "button", rects: [one, { x: 10, y: 70, w: 100, h: 40 }] }));
    const json = await (await post(rect, { selector: " #host >>> button.a " })).json();
    expect(json).toEqual({ success: true, data: { count: 2, rects: [one, { x: 10, y: 70, w: 100, h: 40 }] } });
    expect(cdpCalls).toHaveLength(1);
    expect(cdpCalls[0]![1]).toContain('"#host >>> button.a"');
    expect(cdpCalls[0]![1]).toContain(String(ADVISORY_BOX_CAP));
  });

  it(">>>: a single-match path returns exactly one rect (N = 1 is rects.length === 1)", async () => {
    seeApi.cdp = cdp(evalOut({ ok: true, count: 1, tag: "span", rects: [one] }));
    expect(await (await post(rect, { selector: "#host >>> #inner" })).json()).toEqual({ success: true, data: { count: 1, rects: [one] } });
  });

  it(">>>: a swallowed rects key still answers {count, rects: []} rather than undefined", async () => {
    // An older in-page result without rects must never leave the client with undefined.
    seeApi.cdp = cdp(evalOut({ ok: true, count: 4, tag: "a" }));
    expect(await (await post(rect, { selector: "#host >>> a" })).json()).toEqual({ success: true, data: { count: 4, rects: [] } });
  });

  it(">>>: error codes and statuses mirror the count route (400 bad path, 404 missing host/tree)", async () => {
    seeApi.cdp = cdp(evalOut({ ok: false, code: "invalid-selector", error: 'Invalid selector "a >>>": empty segment in a >>> path.' }));
    const invalid = await post(rect, { selector: "a >>>" });
    expect([invalid.status, (await invalid.json()).code]).toEqual([400, "invalid-selector"]);
    seeApi.cdp = cdp(evalOut({ ok: false, code: "not-found", error: '"#nope" has no accessible shadow root (it is closed or absent), so the >>> path cannot resolve.' }));
    const missing = await post(rect, { selector: "#nope >>> b" });
    expect([missing.status, (await missing.json()).code]).toEqual([404, "not-found"]);
  });

  it("validation matches the count route: @ref, empty, option-like and a non-string never reach the browser", async () => {
    for (const selector of ["", "  ", "@e12", "--full"]) {
      const res = await post(rect, { selector });
      expect([JSON.stringify(selector), res.status, (await res.json()).code]).toEqual([JSON.stringify(selector), 400, "invalid-selector"]);
    }
    const bad = await post(rect, { selector: 5 });
    expect([bad.status, (await bad.json()).code]).toEqual([400, "invalid-args"]);
    expect(cdpCalls).toEqual([]);
  });

  it("@ref is rejected with the count route's exact message", async () => {
    const viaRect = await (await post(rect, { selector: "@e12" })).json();
    const viaCount = await (await post(count, { selector: "@e12" })).json();
    expect(viaRect).toEqual(viaCount);
  });

  it("unreachable is passed through verbatim, not turned into a 404", async () => {
    seeApi.cdp = cdp(JSON.stringify({ success: false, error: "No browser connected" }));
    const res = await post(rect, { selector: "#send" });
    expect([res.status, await res.json()]).toEqual([200, { success: false, error: "No browser connected", code: "unreachable" }]);
  });
});

describe("task 3b: captures of this app's own pages carry their source folder", () => {
  const meta = { dpr: 2, scroll: { x: 0, y: 0 }, viewport: { w: 1280, h: 800 }, doc: { w: 1280, h: 800 } };
  const nodes = [[0, 0, 0, 1280, 800, -1]];
  const pickWith = async (pageUrl: string) => {
    seeApi.cdp = cdp(JSON.stringify({ success: true, result: "* 1. A" }), evalOut({ ...meta, pageUrl, nodes }), evalOut({ x: 0, y: 0 }), JSON.stringify({ success: true, result: "* 1. A" }));
    seeApi.see = seeWith({ success: true, path: shotFile });
    return (await (await post(pickCapture, { mode: "page" })).json()).data.capture;
  };

  it("pick-capture of a dynamic project route resolves to the [name] folder", async () => {
    const cap = await pickWith("http://localhost/my/project/%2FVolumes%2FGoldenSnake%2Fgit%2Fuse-code-cli");
    expect(cap.source).toEndWith("/src/web/my/project/[name]/");
  });

  it("pick-capture of another site, or an unknown route, carries no source", async () => {
    expect((await pickWith("https://example.com/my/projects")).source).toBeUndefined();
    expect((await pickWith("http://localhost/my/no-such-page")).source).toBeUndefined();
  });

  it("a full capture of a static route gets its folder; a capture with no URL gets none", async () => {
    seeApi.see = seeWith({ success: true, path: shotFile }, { pageUrl: async () => "http://localhost/my/tunnel" });
    const json = await (await post(capture, { full: true })).json();
    expect(json.data.source).toEndWith("/src/web/my/tunnel/");
    seeApi.see = seeWith({ success: true, path: shotFile });
    expect((await (await post(capture, { full: true })).json()).data.source).toBeUndefined();
  });
});

describe("S3d: an aborted request stops the see route's work and keeps no file", () => {
  const meta = { dpr: 2, scroll: { x: 0, y: 0 }, viewport: { w: 1280, h: 800 }, doc: { w: 1280, h: 2000 } };
  const nodes = [[0, 0, 0, 1280, 2000, -1]];
  const uploads = () => readdirSync(uploadsDir()).filter((f) => f.startsWith("see-"));
  /** A POST whose client goes away: the controller aborts request.signal. */
  const abortable = (handler: (r: Request) => Promise<Response>, body: unknown, ac: AbortController) =>
    handler(new Request("http://localhost/my/api/see/x", { method: "POST", body: JSON.stringify(body), signal: ac.signal }));
  /** A CDP log that aborts `ac` while the named step runs (and checks each step got the signal). */
  function cdpAborting(ac: AbortController, at: string, outs: Record<string, string>): CdpRunner {
    return async (args, signal) => {
      const step = args[0] === "eval" ? /"op":"(\w+)"/.exec(args[1]!)?.[1] ?? "eval" : args[0]!;
      cdpCalls.push([step]);
      expect(signal).toBe(ac.signal);
      if (step === at) ac.abort();
      return { stdout: outs[step] ?? "", stderr: "" };
    };
  }
  beforeEach(() => {
    // A connected browser: no connect step in the logs.
    seeApi.connect = async () => true;
  });

  it("pick-capture aborted during the dump: no screenshot, no scroll read, no uploads file", async () => {
    const ac = new AbortController();
    const before = uploads();
    let sees = 0;
    const real = seeWith({ success: true, path: shotFile });
    seeApi.see = () => async (a) => (sees++, real()(a));
    seeApi.cdp = cdpAborting(ac, "dump", { tab: JSON.stringify({ success: true, result: "* 2. A" }), dump: evalOut({ ...meta, nodes }) });
    const res = await abortable(pickCapture, { mode: "page" }, ac);
    expect([res.status, (await res.json()).code]).toEqual([499, "aborted"]);
    expect(cdpCalls.flat()).toEqual(["tab", "dump"]);
    expect(sees).toBe(0);
    expect(uploads()).toEqual(before);
  });

  it("pick-capture aborted while the screenshot ran: the uploads copy see wrote is deleted", async () => {
    const ac = new AbortController();
    const before = uploads();
    const real = seeWith({ success: true, path: shotFile });
    let wrote = "";
    seeApi.see = () => async (a) => {
      const r = await real()(a);
      if (r.success) wrote = r.data.path;
      ac.abort();
      return r;
    };
    seeApi.cdp = cdpAborting(ac, "-", { tab: JSON.stringify({ success: true, result: "* 2. A" }), dump: evalOut({ ...meta, nodes }) });
    const res = await abortable(pickCapture, { mode: "page" }, ac);
    expect((await res.json()).code).toBe("aborted");
    expect(wrote).not.toBe("");
    expect(existsSync(wrote)).toBe(false);
    expect(cdpCalls.flat()).toEqual(["tab", "dump"]);
    expect(uploads()).toEqual(before);
  });

  it("pick-capture that is never aborted is unchanged (and keeps its file)", async () => {
    const ac = new AbortController();
    seeApi.see = seeWith({ success: true, path: shotFile });
    seeApi.cdp = cdpAborting(ac, "-", { tab: JSON.stringify({ success: true, result: "* 2. A" }), dump: evalOut({ ...meta, nodes }), scroll: evalOut({ x: 0, y: 0 }) });
    const json = await (await abortable(pickCapture, { mode: "page" }, ac)).json();
    expect(json.success).toBe(true);
    expect(cdpCalls.flat()).toEqual(["tab", "dump", "scroll", "tab"]);
    expect(existsSync(json.data.capture.path)).toBe(true);
  });

  it("tabs aborted during the list: the focused-URL read never runs", async () => {
    const ac = new AbortController();
    seeApi.cdp = cdpAborting(ac, "tab", { tab: JSON.stringify({ success: true, result: "* 2. A" }) });
    const res = await abortable(tabs, {}, ac);
    expect((await res.json()).code).toBe("aborted");
    expect(cdpCalls.flat()).toEqual(["tab"]);
  });

  it("an aborted request is never retried as unreachable (no reconnect)", async () => {
    const ac = new AbortController();
    let connects = 0;
    seeApi.connect = async () => (connects++, true);
    seeApi.cdp = cdpAborting(ac, "pick", {});
    const res = await abortable(pick, { i: 1 }, ac);
    expect((await res.json()).code).toBe("aborted");
    // One connect (the first use) and one pick call: no reconnect-and-retry.
    expect([connects, cdpCalls.flat()]).toEqual([1, ["pick"]]);
  });

  it("rect, count and rank pass the signal and answer aborted", async () => {
    for (const [handler, body, step] of [[rect, { selector: "a" }, "eval"], [count, { selector: "a" }, "get"], [rank, { is: [1] }, "rank"]] as const) {
      const ac = new AbortController();
      cdpCalls = [];
      seeApi.cdp = cdpAborting(ac, step, {});
      expect((await (await abortable(handler, body, ac)).json()).code).toBe("aborted");
      expect(cdpCalls.flat()).toEqual([step]);
    }
  });

  it("capture: an aborted request never takes the screenshot; one aborted meanwhile deletes its file", async () => {
    const before = uploads();
    let shots = 0;
    seeApi.see = () => seeAsJson({ screenshot: async () => (shots++, { success: true, path: shotFile }), pageUrl: async () => null });
    const gone = new AbortController();
    gone.abort();
    expect((await (await abortable(capture, {}, gone)).json()).code).toBe("aborted");
    expect(shots).toBe(0);
    const ac = new AbortController();
    const real = seeWith({ success: true, path: shotFile });
    seeApi.see = () => async (a) => {
      const r = await real()(a);
      ac.abort();
      return r;
    };
    expect((await (await abortable(capture, {}, ac)).json()).code).toBe("aborted");
    expect(uploads()).toEqual(before);
  });
});

describe("S7: a newer picker request supersedes the older one on the server (x-see-flight)", () => {
  const one = { x: 10, y: 20, w: 100, h: 40 };
  /** A request as the quick tunnel delivers it: the client's abort never reaches request.signal. */
  const flightPost = (handler: (r: Request) => Promise<Response>, body: unknown, flight?: string) =>
    handler(new Request("http://localhost/my/api/see/x", { method: "POST", body: JSON.stringify(body), headers: flight ? { [SEE_FLIGHT_HEADER]: flight } : {} }));
  /**
   * A browser whose calls are held until released; like runCdpCli, a held call
   * whose signal aborts ends at once as "aborted".
   */
  function heldBrowser() {
    const started: string[] = [];
    const releases: Array<() => void> = [];
    const run: CdpRunner = (args, signal) =>
      new Promise((resolve) => {
        started.push(args[0] === "eval" ? /"(#[\w-]+)"/.exec(args[1] ?? "")?.[1] ?? "eval" : args.join(" "));
        const done = () => resolve({ stdout: evalOut({ count: 1, rects: [one] }), stderr: "" });
        releases.push(done);
        signal?.addEventListener("abort", () => resolve({ stdout: "", stderr: "aborted" }), { once: true });
      });
    return { run, started, releaseAll: () => releases.splice(0).forEach((r) => r()) };
  }
  const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

  it("seeSignal: no header is request.signal; the same name aborts the older; another name or kind does not; junk is ignored", () => {
    const req = (flight?: string) => new Request("http://localhost/x", { method: "POST", headers: flight ? { [SEE_FLIGHT_HEADER]: flight } : {} });
    const plain = req();
    expect(seeSignal(plain)).toBe(plain.signal);
    const a1 = req("pA:rect");
    const s1 = seeSignal(a1);
    expect(seeSignal(a1)).toBe(s1);
    const otherKind = seeSignal(req("pA:count"));
    const otherPicker = seeSignal(req("pB:rect"));
    const junk = req("pA:rect; drop");
    expect(seeSignal(junk)).toBe(junk.signal);
    expect(s1.aborted).toBe(false);
    seeSignal(req("pA:rect"));
    expect(s1.aborted).toBe(true);
    expect([otherKind.aborted, otherPicker.aborted]).toEqual([false, false]);
  });

  it("seeSignal: a request that arrives after a newer one is the stale one: it is aborted, the newer is not", () => {
    const req = (flight: string) => new Request("http://localhost/x", { method: "POST", headers: { [SEE_FLIGHT_HEADER]: flight } });
    const newer = seeSignal(req("pLate:rect:2"));
    expect(seeSignal(req("pLate:rect:1")).aborted).toBe(true);
    expect(newer.aborted).toBe(false);
    seeSignal(req("pLate:rect:3"));
    expect(newer.aborted).toBe(true);
  });

  it("rect: a running probe is stopped by the next probe of the same picker (499), the newer one answers", async () => {
    const browser = heldBrowser();
    seeApi.cdp = browser.run;
    const first = flightPost(rect, { selector: "#old" }, "p1:rect");
    await tick();
    const second = flightPost(rect, { selector: "#new" }, "p1:rect");
    await tick();
    const r1 = await first;
    expect([r1.status, (await r1.json()).code]).toEqual([499, "aborted"]);
    browser.releaseAll();
    const r2 = await second;
    expect([r2.status, await r2.json()]).toEqual([200, { success: true, data: { count: 1, rects: [one] } }]);
    expect(browser.started).toEqual(["#old", "#new"]);
  });

  it("stale probes waiting at the gate never reach the browser; another picker's calls are untouched", async () => {
    const browser = heldBrowser();
    seeApi.cdp = browser.run;
    // Every slot (3) busy with other pickers' calls.
    const busy = [flightPost(rect, { selector: "#b1" }, "pB:rect"), flightPost(count, { selector: "#b2" }, "pB:count"), flightPost(rect, { selector: "#c1" }, "pC:rect")];
    await tick();
    expect(cdpGate.active).toBe(3);
    // Three keystrokes of picker A queue behind them; each supersedes the one before.
    const probes = ["#a1", "#a2", "#a3"].map((selector) => flightPost(rect, { selector }, "pA:rect"));
    await tick();
    expect(cdpGate.waiting).toBe(1);
    browser.releaseAll();
    await tick(5);
    browser.releaseAll();
    const statuses = await Promise.all(probes.map(async (p) => (await p).status));
    expect(statuses).toEqual([499, 499, 200]);
    expect((await Promise.all(busy)).map((r) => r.status)).toEqual([200, 200, 200]);
    // a1 and a2 were dropped before spawning anything.
    expect(browser.started).toEqual(["#b1", "get count #b2", "#c1", "#a3"]);
    expect([cdpGate.active, cdpGate.waiting]).toEqual([0, 0]);
  });

  it("no header: requests are never superseded (each one answers)", async () => {
    const browser = heldBrowser();
    seeApi.cdp = browser.run;
    const probes = ["#x1", "#x2"].map((selector) => flightPost(rect, { selector }));
    await tick();
    browser.releaseAll();
    expect((await Promise.all(probes)).map((r) => r.status)).toEqual([200, 200]);
  });
});

describe("S10: a browser command that times out is \"timeout\", not \"unreachable\": no reconnect, no retry", () => {
  const meta = { dpr: 2, scroll: { x: 0, y: 0 }, viewport: { w: 1280, h: 800 }, doc: { w: 1280, h: 2000 } };
  const nodes = [[0, 0, 0, 1280, 2000, -1]];
  const timedOut = JSON.stringify({ success: false, error: "Operation timeout after 10000ms" });
  const tabOut = JSON.stringify({ success: true, result: "* 2. A" });
  beforeEach(() => {
    seeApi.connect = async () => {
      connectCalls++;
      return true;
    };
  });

  it("pick-capture: a dump that times out is ONE attempt (no reconnect) and answers code timeout", async () => {
    seeApi.see = () => async () => {
      throw new Error("no screenshot after a failed dump");
    };
    seeApi.cdp = cdp(tabOut, timedOut, tabOut, evalOut({ ...meta, nodes }), evalOut({ x: 0, y: 0 }));
    const json = await (await post(pickCapture, { mode: "page" })).json();
    expect(json).toEqual({ success: false, error: "Operation timeout after 10000ms", code: "timeout" });
    // Only the first-use connect; the tab read and the dump ran once each.
    expect(connectCalls).toBe(1);
    expect(cdpCalls.map((a) => a[0])).toEqual(["tab", "eval"]);
  });

  it("pick-capture: a screenshot that times out answers timeout (no 'connect' advice); a hidden tab says so", async () => {
    for (const hidden of [false, true]) {
      cdpCalls = [];
      connectCalls = 0;
      resetBrowserConnectionForTests();
      seeApi.see = seeWith({ success: false, error: "Operation timeout after 10000ms" });
      seeApi.cdp = cdp(tabOut, evalOut({ ...meta, ...(hidden ? { hidden: true } : {}), nodes }));
      const json = await (await post(pickCapture, { mode: "page" })).json();
      expect(json.code).toBe("timeout");
      expect(json.error).toContain("The browser didn't respond in time: Operation timeout after 10000ms");
      expect(json.error).not.toContain("connect");
      expect(json.error.includes(BACKGROUND_TAB_NOTE)).toBe(hidden);
      expect(connectCalls).toBe(1);
    }
  });

  it("a recovering daemon (stuck call, chrome-devtools-mcp restarted) is a timeout too: one attempt, no reconnect, the note says so", async () => {
    const recovering = "call 'evaluate_script' timed out after 28s \u2014 daemon is recovering, retry the command";
    seeApi.see = () => async () => {
      throw new Error("no screenshot after a failed dump");
    };
    seeApi.cdp = cdp(tabOut, JSON.stringify({ success: false, error: recovering }), tabOut, evalOut({ ...meta, nodes }), evalOut({ x: 0, y: 0 }));
    const json = await (await post(pickCapture, { mode: "page" })).json();
    expect(json.code).toBe("timeout");
    expect(json.error).toBe(`${recovering} ${DAEMON_RECOVERING_NOTE}`);
    expect(connectCalls).toBe(1);
    expect(cdpCalls).toHaveLength(2);
  });

  it("rect: a probe that times out answers code timeout, once", async () => {
    seeApi.cdp = cdp(timedOut, evalOut({ count: 1, rects: [] }));
    const json = await (await post(rect, { selector: "#x" })).json();
    expect(json.code).toBe("timeout");
    expect(cdpCalls).toHaveLength(1);
  });

  it("count and rect: a >>> selector that times out is not a bad request (200, code timeout)", async () => {
    for (const handler of [count, rect]) {
      seeApi.cdp = cdp(timedOut);
      const response = await post(handler, { selector: "#host >>> .x" });
      expect([response.status, (await response.json()).code]).toEqual([200, "timeout"]);
    }
  });

  it("the unreachable path is unchanged: a dropped connection still reconnects once and retries", async () => {
    seeApi.see = seeWith({ success: true, path: shotFile });
    seeApi.cdp = cdp(tabOut, JSON.stringify({ success: false, error: "No browser connected" }), tabOut, evalOut({ ...meta, nodes }), evalOut({ x: 0, y: 0 }), tabOut);
    expect((await (await post(pickCapture, { mode: "page" })).json()).success).toBe(true);
    expect(connectCalls).toBe(2);
  });
});

describe("every picker request answers for the captured tab only", () => {
  const P5 = { index: 5, titleFragment: "Addons (http://localhost/my/addon)" };
  const LINES: Record<number, string> = { 2: "Session (http://localhost/my/session/a)", 5: P5.titleFragment };
  /** A fake browser: tab lists name `front`, and a read runs on `front`, like the real tool. */
  let front: number;
  let lines: Record<number, string>;
  /** Runs before the n-th read (eval / get count / screenshot): another session switching tabs. */
  let duringRead: () => void;
  const uploads = () => readdirSync(uploadsDir()).filter((f) => f.startsWith("see-"));
  const answers: Record<string, unknown> = {
    rect: { count: 3, rects: [] },
    pick: { i: 1, selector: "#a", kind: "id", matchCount: 1, tag: "a", rect: { x: 0, y: 0, w: 1, h: 1 }, verified: true, adjusted: false },
    rank: [{ i: 1, miss: true }],
  };
  let op: string;
  beforeEach(() => {
    front = 5;
    lines = { ...LINES };
    duringRead = () => {};
    seeApi.connect = async () => true;
    seeApi.cdp = async (args) => {
      cdpCalls.push(args);
      const ok = (result: unknown) => ({ stdout: JSON.stringify({ success: true, result }), stderr: "" });
      if (args[0] === "tab") return ok(Object.entries(lines).map(([i, t]) => `${Number(i) === front ? "* " : "  "}${i}. ${t}`).join("\n"));
      if (args[0] === "select-page") return (front = Number(args[2])), ok({ result: "## Pages" });
      duringRead();
      return args[0] === "get" ? ok({ count: 1 }) : { stdout: evalOut(answers[op]), stderr: "" };
    };
    seeApi.see = () => async (a) => {
      duringRead();
      return seeWith({ success: true, path: shotFile })()(a);
    };
  });
  const steps = () => cdpCalls.map((c) => c[0]);
  const reads: [string, typeof rect, Record<string, unknown>][] = [
    ["rect", rect, { selector: "#a" }],
    ["pick", pick, { i: 1 }],
    ["rank", rank, { is: [1] }],
  ];

  for (const [name, handler, body] of reads) {
    it(`${name}: the captured tab in front answers, with one list read on each side`, async () => {
      op = name;
      expect((await (await post(handler, { ...body, tab: P5 })).json()).success).toBe(true);
      expect(steps()).toEqual(["tab", "eval", "tab"]);
    });

    it(`${name}: another tab in front is tab-not-front: nothing is read and no tab is switched`, async () => {
      op = name;
      front = 2;
      const json = await (await post(handler, { ...body, tab: P5 })).json();
      expect(json).toEqual({ success: false, error: "Tab 5 is not in front, so this can't be checked.", code: "tab-not-front" });
      expect([steps(), front]).toEqual([["tab"], 2]);
    });

    it(`${name}: a switch while it runs drops the answer`, async () => {
      op = name;
      duringRead = () => (front = 2);
      expect((await (await post(handler, { ...body, tab: P5 })).json()).code).toBe("tab-not-front");
      expect(steps()).not.toContain("select-page");
    });
  }

  it("a closed tab, or another page at its index, is tab-gone on every route", async () => {
    for (const change of [() => delete lines[5], () => (lines[5] = "Other (http://localhost/other)")]) {
      lines = { ...LINES };
      change();
      for (const [name, handler, body] of [...reads, ["count", count, { selector: "#a" }], ["capture", capture, {}]] as typeof reads) {
        op = name;
        cdpCalls = [];
        const json = await (await post(handler, { ...body, tab: P5 })).json();
        expect([name, json]).toEqual([name, { success: false, error: "Tab 5 is gone or changed.", code: "tab-gone" }]);
        expect(steps()).toEqual(["tab"]);
      }
    }
  });

  it("count (Add to message) and capture are explicit: they bring the captured tab to the front first", async () => {
    front = 2;
    expect((await (await post(count, { selector: "#a", tab: P5 })).json()).data).toEqual({ count: 1 });
    expect([steps(), front]).toEqual([["tab", "select-page", "get", "tab"], 5]);
    front = 2;
    let shotOn = 0;
    duringRead = () => (shotOn = front);
    expect((await (await post(capture, { selector: "#a", tab: P5 })).json()).success).toBe(true);
    expect(shotOn).toBe(5);
  });

  it("capture: a picture taken while another tab came to the front is deleted, never returned", async () => {
    const before = uploads();
    duringRead = () => (front = 2);
    expect((await (await post(capture, { full: true, tab: P5 })).json()).code).toBe("tab-not-front");
    expect(uploads()).toEqual(before);
  });

  it("pick-capture: the same for the scan's own picture, with and without a chosen tab", async () => {
    const before = uploads();
    const run = seeApi.cdp;
    seeApi.cdp = async (args) => (args[0] === "eval" ? { stdout: evalOut({ dpr: 1, scroll: { x: 0, y: 0 }, viewport: { w: 1, h: 1 }, doc: { w: 1, h: 1 }, nodes: [], x: 0, y: 0 }), stderr: "" } : run(args));
    expect((await (await post(pickCapture, {})).json()).data).toMatchObject({ tab: 5, tabTitle: P5.titleFragment });
    const kept = uploads();
    duringRead = () => (front = 2);
    for (const tab of [null, P5]) {
      front = 5;
      expect((await (await post(pickCapture, { tab })).json()).code).toBe("tab-not-front");
    }
    expect(uploads()).toEqual(kept);
    expect(kept.length).toBe(before.length + 1);
  });

  it("a malformed tab is 400 on every route, before the browser is touched", async () => {
    for (const [, handler, body] of [...reads, ["count", count, { selector: "#a" }], ["capture", capture, {}]] as typeof reads) {
      expect((await post(handler, { ...body, tab: { index: 5 } })).status).toBe(400);
    }
    expect(cdpCalls).toEqual([]);
  });
});
