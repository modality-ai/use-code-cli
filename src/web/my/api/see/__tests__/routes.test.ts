import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_UPLOAD_BYTES } from "../../../../../config/constants";
import type { CdpRunner } from "../../../../../lib/see-pick";
import type { ScreenshotResult, SeeDeps } from "../../../../../scripts/commands/see";
import { POST as capture } from "../capture/route";
import { POST as count } from "../count/route";
import { POST as pick } from "../pick/route";
import { POST as pickCapture } from "../pick-capture/route";
import { POST as rank } from "../rank/route";
import { seeApi, seeAsJson } from "../see-runner";

// Uploads already point into the preload's temp HOME; the screenshot source is a temp PNG too.
const shotFile = join(mkdtempSync(join(tmpdir(), "see-routes-")), "shot.png");
writeFileSync(shotFile, Buffer.from("89504e470d0a1a0a0000000d4948445200000003000000020806000000", "hex"));

const original = { ...seeApi };
let cdpCalls: string[][];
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
  return () => seeAsJson({ screenshot: async () => result, ...deps });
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
    ["unreachable", "#app", { success: false, error: "No browser connected" }, {}, "Screenshot failed: No browser connected Run `use-cdp-cli connect --auto`"],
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
    seeApi.cdp = cdp(evalOut({ ...meta, nodes }), evalOut({ x: 0, y: 1150 }));
    seeApi.see = seeWith({ success: true, path: shotFile });
    const json = await (await post(pickCapture, { mode: "page" })).json();
    expect(json.success).toBe(true);
    expect(Object.keys(json.data).sort()).toEqual(["capture", "nodes", "scrollAfter"]);
    expect(json.data.nodes).toEqual(nodes);
    expect(json.data.scrollAfter).toEqual({ x: 0, y: 1150 });
    expect(json.data.capture).toMatchObject({ mode: "page", ...meta });
    expect(json.data.capture.url).toStartWith("/my/api/upload-list/see-");
    expect(cdpCalls.map((c) => c[0])).toEqual(["eval", "eval"]);
  });

  it("an unreachable browser fails before any screenshot", async () => {
    seeApi.cdp = cdp(JSON.stringify({ success: false, error: "No browser connected" }));
    const json = await (await post(pickCapture, {})).json();
    expect(json).toEqual({ success: false, error: "No browser connected", code: "unreachable" });
  });

  it("rejects an unknown mode", async () => {
    expect((await post(pickCapture, { mode: "element" })).status).toBe(400);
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
});
