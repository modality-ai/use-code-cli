import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateCLICommandArgs } from "modality-cli-kit";
import { MAX_UPLOAD_BYTES } from "../../../config/constants";
import { isUploaded, uploadsDir } from "../../../lib/uploads";
import { seeCommand, type SeeDeps } from "../see";
import { named } from "../../../lib/__tests__/named-cases";
import { scopedEnv } from "../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

// REASON: The override points into a temp dir so the suite never touches the real uploads directory.
const testHome = mkdtempSync(join(tmpdir(), "see-command-"));
const originalUploadsDir = process.env.USE_CODE_CLI_UPLOADS_DIR;
const testUploads = join(testHome, "uploads");
testEnv.set("USE_CODE_CLI_UPLOADS_DIR", testUploads);

const srcDir = join(testHome, "src");
mkdirSync(srcDir, { recursive: true });

/** INFO: A 3x2 PNG header (signature + IHDR); enough for size sniffing, not a decodable image. */
function pngBytes(width = 3, height = 2): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from("89504e470d0a1a0a", "hex").copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

const tempShot = join(srcDir, "screenshot-1.png");
writeFileSync(tempShot, pngBytes());

/** INFO: A minimal JPEG: SOI, then a SOF0 frame header carrying 5x4 dimensions. */
const tempJpeg = join(srcDir, "screenshot-2.jpeg");
writeFileSync(tempJpeg, Buffer.from("ffd8ffc0000b08000400050301220000", "hex"));

let logSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  logSpy = spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  logSpy.mockRestore();
  rmSync(uploadsDir(), { recursive: true, force: true });
});
afterAll(() => {
  if (originalUploadsDir === undefined) testEnv.unset("USE_CODE_CLI_UPLOADS_DIR");
  else testEnv.set("USE_CODE_CLI_UPLOADS_DIR", originalUploadsDir);
  rmSync(testHome, { recursive: true, force: true });
});

type Call = { full: boolean; selector?: string; jpegQuality?: number };
function shooter(result: Awaited<ReturnType<NonNullable<SeeDeps["screenshot"]>>> = { success: true, path: tempShot }) {
  const calls: Call[] = [];
  const screenshot = async (o: Call) => {
    calls.push(o);
    return result;
  };
  return { calls, screenshot };
}

function run(args: Record<string, unknown>, deps: SeeDeps = {}) {
  // REASON: pageUrl defaults to null here so no test shells out to the real use-cdp-cli.
  return seeCommand.create!({ isJsonMode: () => false, pageUrl: async () => null, ...deps })(args as any) as Promise<any>;
}

/** INFO: An element capture as use-cdp-cli reports it, with rect, dpr and pixel dimensions. */
function elementShot(pixels: { width: number; height: number }) {
  return { success: true as const, path: tempShot, rect: { x: 0, y: 0, width: 923, height: 4465.5 }, dpr: 2, pixels };
}

/** INFO: Everything the command printed in human mode, as one string. */
const printed = () => logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");

const uploadsFiles = () => (existsSync(uploadsDir()) ? readdirSync(uploadsDir()) : []);

/** INFO: Resets the log spy and uploaded files between the cases of one test. */
function resetSee() {
  logSpy.mockClear();
  rmSync(uploadsDir(), { recursive: true, force: true });
}

describe("see: screenshot modes", () => {
  it("page mode copies the temp png into uploads; --quiet prints only the marker", async () => {
    const { calls, screenshot } = shooter();
    const r = await run({ quiet: true }, { screenshot });
    expect(r.success).toBe(true);
    expect(calls).toEqual([{ full: false, selector: undefined }]);
    const path: string = r.data.path;
    expect(path.startsWith(uploadsDir() + "/")).toBe(true);
    expect(path.endsWith(".png")).toBe(true);
    expect(uploadsDir()).toBe(testUploads); // REASON: The override keeps the real uploads directory untouched.
    expect(isUploaded(path)).toBe(true);
    expect(existsSync(path)).toBe(true);
    expect(existsSync(tempShot)).toBe(true); // INFO: The source screenshot is copied, not moved.
    expect(r.data.marker).toBe(`[image: ${path}]`);
    expect(r.data.mode).toBe("page");
    expect(r.message).toBe("");
    expect(logSpy.mock.calls).toEqual([[`[image: ${path}]`]]);
  });

  it("JSON mode returns the marker, prompt, size and geometry, and prints nothing", async () => {
    await named("--json returns the envelope and prints nothing itself", async () => {
      const { screenshot } = shooter();
      const r = await run({}, { screenshot, isJsonMode: () => true });
      const name = r.data.path.split("/").pop();
      expect(r).toMatchObject({
        success: true,
        message: `[image: ${r.data.path}]`,
        data: { url: `/my/api/upload-list/${name}`, marker: `[image: ${r.data.path}]`, mode: "page", bytes: 33, width: 3, height: 2 },
      });
      expect(logSpy).not.toHaveBeenCalled();
    });
    resetSee();
    await named("--json adds the prompt and omits geometry the tool did not report", async () => {
      const { screenshot } = shooter();
      const r = await run({}, { screenshot, isJsonMode: () => true });
      expect(r.message).toBe(r.data.marker);
      expect(typeof r.data.prompt).toBe("string");
      expect(r.data.prompt).toContain("SEEN");
      expect("rect" in r.data).toBe(false);
      expect("dpr" in r.data).toBe(false);
      expect("pixels" in r.data).toBe(false);
    });
    resetSee();
    await named("--json passes element geometry through when the tool reports it", async () => {
      const { screenshot } = shooter(elementShot({ width: 1846, height: 8932 }));
      const r = await run({ selector: "body" }, { screenshot, isJsonMode: () => true });
      expect(r.data.rect).toEqual({ x: 0, y: 0, width: 923, height: 4465.5 });
      expect(r.data.dpr).toBe(2);
      expect(r.data.pixels).toEqual({ width: 1846, height: 8932 });
    });
    resetSee();
    await named("an incomplete picture: the tool's warning goes along, and stands in the printed prompt", async () => {
      const warning = "The picture is incomplete: it shows 2560x65500 px of 2560x70000 px, from the top left (a JPEG cannot hold more).";
      const { screenshot } = shooter({ success: true, path: tempShot, warning });
      const r = await run({ full: true }, { screenshot, isJsonMode: () => true });
      expect(r.data.warning).toBe(warning);
      expect(r.data.prompt).toContain(warning);
      const whole = await run({ full: true }, { screenshot: shooter().screenshot, isJsonMode: () => true });
      expect("warning" in whole.data).toBe(false);
    });
    resetSee();
    await named("json: true (the aiTool.execute caller's JSON mode) returns the marker without printing", async () => {
      const { screenshot } = shooter();
      const r = await run({ json: true }, { screenshot });
      expect([r.success, r.message]).toEqual([true, `[image: ${r.data.path}]`]);
      expect(logSpy).not.toHaveBeenCalled();
    });
  });

  it("--pixels renders the saved image after the marker, and only when asked", async () => {
    await named("--pixels prints the text rendering of the saved image after the marker", async () => {
      const { screenshot } = shooter();
      const rendered: string[] = [];
      const r = await run(
        { pixels: true },
        {
          screenshot,
          printPixels: async (imagePath: string) => {
            rendered.push(imagePath);
            return { success: true };
          },
        }
      );
      expect(r.success).toBe(true);
      expect(rendered).toEqual([r.data.path]);
      // REASON: The marker stays the first line, so a pipe still sees it first.
      expect(logSpy.mock.calls[0]?.[0]).toContain(`[image: ${r.data.path}]`);
    });
    resetSee();
    await named("--pixels reports a render failure without failing the capture", async () => {
      const { screenshot } = shooter();
      const r = await run(
        { pixels: true },
        { screenshot, printPixels: async () => ({ success: false, message: "not an image" }) }
      );
      expect(r.success).toBe(true);
      const printed = logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join("\n");
      expect(printed).toContain("pixels could not read the image: not an image");
    });
    resetSee();
    await named("--pixels with no printPixels runs the pixels command through aiTool.execute", async () => {
      // REASON: The shared tempShot is only a PNG header, which sips cannot decode.
      const realPng = join(testHome, "real-1x1.png");
      writeFileSync(realPng, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"));
      const { screenshot } = shooter({ success: true, path: realPng });
      const r = await run({ pixels: true }, { screenshot });
      expect(r.success).toBe(true);
      const printed = logSpy.mock.calls.map((call: unknown[]) => String(call[0]));
      // INFO: The marker is first, followed by the real pixels output with no render failure.
      expect(printed[0]).toContain(`[image: ${r.data.path}]`);
      expect(printed.length).toBeGreaterThan(1);
      expect(printed.join("\n")).not.toContain("pixels could not read the image");
    });
    resetSee();
    await named("does not render pixels unless --pixels was given", async () => {
      const { screenshot } = shooter();
      let calls = 0;
      await run({}, { screenshot, printPixels: async () => { calls += 1; return { success: true }; } });
      expect(calls).toBe(0);
    });
  });

  it("--full, --selector and a positional selector reach the capture", async () => {
    await named("--full passes the full-page flag through", async () => {
      const { calls, screenshot } = shooter();
      const r = await run({ full: true }, { screenshot, pageUrl: async () => null });
      expect(calls[0]?.full).toBe(true);
      expect(r.data.mode).toBe("full");
    });
    resetSee();
    await named("--selector passes the selector through and reports element mode", async () => {
      const { calls, screenshot } = shooter();
      const r = await run({ selector: "#app header" }, { screenshot });
      expect(calls[0]?.selector).toBe("#app header");
      expect(r.data.mode).toBe("element");
    });
    resetSee();
    await named("a positional selector behaves exactly like --selector", async () => {
      const { calls, screenshot } = shooter();
      const r = await run({ target: " #app header " }, { screenshot });
      expect(calls[0]?.selector).toBe("#app header");
      expect(r.data).toMatchObject({ mode: "element", selector: "#app header" });
    });
  });

  it("the page URL is read for page captures only, and never invented", async () => {
    await named("page and full captures carry the focused page URL as pageUrl", async () => {
      for (const args of [{}, { full: true }]) {
        const { screenshot } = shooter();
        const r = await run(args, { screenshot, pageUrl: async () => "https://example.com/app?tab=1", isJsonMode: () => true });
        expect(r.success).toBe(true);
        expect(r.data.pageUrl).toBe("https://example.com/app?tab=1");
      }
    });
    resetSee();
    await named("S7: pageUrl:false (--no-page-url) skips the page-URL browser call; the default makes it", async () => {
      let lookups = 0;
      const { screenshot } = shooter();
      const pageUrl = async () => (lookups++, "https://example.com/");
      const skipped = await run({ pageUrl: false }, { screenshot, pageUrl, isJsonMode: () => true });
      expect(skipped.success).toBe(true);
      expect(skipped.data.pageUrl).toBeUndefined();
      expect(lookups).toBe(0);
      const looked = await run({}, { screenshot, pageUrl, isJsonMode: () => true });
      expect(looked.data.pageUrl).toBe("https://example.com/");
      expect(lookups).toBe(1);
    });
    resetSee();
    await named("omits pageUrl when the browser cannot report one (never invented)", async () => {
      for (const args of [{}, { full: true }]) {
        const { screenshot } = shooter();
        const r = await run(args, { screenshot, pageUrl: async () => null, isJsonMode: () => true });
        expect(r.success).toBe(true);
        expect(Object.hasOwn(r.data, "pageUrl")).toBe(false);
      }
    });
    resetSee();
    await named("a throwing URL read never fails the capture", async () => {
      const { screenshot } = shooter();
      const r = await run({}, { screenshot, pageUrl: async () => { throw new Error("cdp gone"); }, isJsonMode: () => true });
      expect(r.success).toBe(true);
      expect(Object.hasOwn(r.data, "pageUrl")).toBe(false);
    });
    resetSee();
    await named("an element capture never reads the page URL (its line is unchanged)", async () => {
      let reads = 0;
      const { screenshot } = shooter(elementShot({ width: 1846, height: 8931 }));
      const r = await run({ selector: "#app" }, { screenshot, pageUrl: async () => { reads++; return "https://example.com/"; }, isJsonMode: () => true });
      expect(r.success).toBe(true);
      expect(reads).toBe(0);
      expect(Object.hasOwn(r.data, "pageUrl")).toBe(false);
    });
  });

  it("S10: a screenshot that ran out of time is code timeout, with no 'connect' advice", async () => {
    const r = await run({}, { screenshot: async () => ({ success: false, error: "Operation timeout after 10000ms" }), isJsonMode: () => true });
    expect(r).toEqual({ success: false, message: "The browser didn't respond in time: Operation timeout after 10000ms", code: "timeout" });
    const recovering = "call 'take_screenshot' timed out after 28s \u2014 daemon is recovering, retry the command";
    const rec = await run({}, { screenshot: async () => ({ success: false, error: recovering }), isJsonMode: () => true });
    expect(rec.code).toBe("timeout");
    expect(rec.message).toContain("tab numbers may have changed");
    const other = await run({}, { screenshot: async () => ({ success: false, error: "No browser connected" }), isJsonMode: () => true });
    expect(other.code).toBe("unreachable");
    expect(other.message).toContain("connect");
  });

  it("§3f.9.4: only a >>> path is resolved first, and an error stops the capture", async () => {
    await named("§3f.9.4: a >>> path is pre-resolved: an honest error stops before any capture", async () => {
      const { calls, screenshot } = shooter();
      const resolveShadow = async () => ({ success: false as const, error: '"#closed" has no accessible shadow root (it is closed or absent), so the >>> path cannot resolve.', code: "not-found" });
      const r = await run({ selector: "#closed >>> b" }, { screenshot, resolveShadow });
      expect(calls).toEqual([]); // REASON: A failed >>> resolution stops before any browser or host capture.
      expect(r.success).toBe(false);
      expect(r.message).toContain("no accessible shadow root");
      expect(r.code).toBe("not-found");
    });
    resetSee();
    await named("§3f.9.4: a resolvable >>> path proceeds to the capture (measurable only once upstream learns >>>)", async () => {
      const { calls, screenshot } = shooter();
      const seen: string[] = [];
      const resolveShadow = async (s: string) => (seen.push(s), { success: true as const, data: { count: 1, tag: "button" } });
      const r = await run({ selector: "#host >>> button" }, { screenshot, resolveShadow });
      expect(seen).toEqual(["#host >>> button"]);
      expect(calls[0]?.selector).toBe("#host >>> button");
      expect(r.data.mode).toBe("element");
    });
    resetSee();
    await named("a plain selector never calls the resolver", async () => {
      const { screenshot } = shooter();
      let called = 0;
      const resolveShadow = async () => (called++, { success: true as const, data: { count: 1, tag: "a" } });
      await run({ selector: "#app" }, { screenshot, resolveShadow });
      expect(called).toBe(0);
    });
  });

  it("the CLI maps a bare positional to target and keeps --selector separate", () => {
    const parse = (...argv: string[]) => validateCLICommandArgs(seeCommand as any, argv).data;
    expect(parse("#toast").target).toBe("#toast");
    expect(parse("@e5").target).toBe("@e5");
    expect(parse("--selector", "#toast")).toMatchObject({ selector: "#toast" });
    expect(parse("--selector", "#a", "#b")).toMatchObject({ selector: "#a", target: "#b" });
    expect(parse("--desktop")).toMatchObject({ desktop: true });
    expect(parse("--region", "0,0,800,600")).toMatchObject({ region: "0,0,800,600", desktop: false });
    expect(parse("--display", "2")).toMatchObject({ display: "2" });
  });

  it("selector arguments that conflict or look like an option are refused before any capture", async () => {
    await named("a selector with --full is invalid-args: use-cdp-cli would drop the selector", async () => {
      const { calls, screenshot } = shooter();
      for (const args of [{ target: "#a", full: true }, { selector: "#a", full: true }]) {
        const r = await run(args, { screenshot });
        expect(r).toMatchObject({ success: false, code: "invalid-args" });
        expect(r.message).toContain("drop --full");
      }
      expect(calls).toEqual([]);
    });
    resetSee();
    await named("a positional and --selector together, or with --file, are invalid-args", async () => {
      const { calls, screenshot } = shooter();
      const both = await run({ target: "#a", selector: "#b" }, { screenshot });
      expect(both).toMatchObject({ success: false, code: "invalid-args" });
      expect(both.message).toBe("Use either a positional selector or --selector, not both.");
      const withFile = await run({ target: "#a", file: tempShot }, { screenshot });
      expect(withFile).toMatchObject({ success: false, code: "invalid-args" });
      for (const bad of ["   ", "-x"]) expect(await run({ target: bad }, { screenshot })).toMatchObject({ success: false, code: "invalid-args" });
      expect(calls).toEqual([]);
    });
    resetSee();
    await named("rejects a selector that would parse as an option", async () => {
      const { calls, screenshot } = shooter();
      const r = await run({ selector: "--full" }, { screenshot });
      expect(r.success).toBe(false);
      expect(calls).toEqual([]);
    });
  });

  it("a failed capture says what went wrong and how to recover, and saves nothing", async () => {
    await named("--selector matching nothing names the selector", async () => {
      const { screenshot } = shooter({ success: false, error: 'Element not found for selector "#nope"' });
      const r = await run({ selector: "#nope" }, { screenshot });
      expect(r.success).toBe(false);
      expect(r.message).toContain('"#nope"');
      expect(uploadsFiles()).toEqual([]);
    });
    resetSee();
    await named("--selector with use-cdp-cli missing reports the install hint, not a selector miss", async () => {
      const { screenshot } = shooter({ success: false, error: "use-cdp-cli not found on PATH." });
      const r = await run({ selector: "#app" }, { screenshot });
      expect(r.success).toBe(false);
      expect(r.message).not.toContain("No element matches");
      expect(r.message).toContain("use-cdp-cli connect");
    });
    resetSee();
    await named("runner returning success:false surfaces its error and the recovery hint", async () => {
      const { screenshot } = shooter({ success: false, error: "Not connected" });
      const r = await run({}, { screenshot });
      expect(r.success).toBe(false);
      expect(r.message).toContain("Not connected");
      expect(r.message).toContain("Run `use-cdp-cli connect`");
      expect(uploadsFiles()).toEqual([]);
    });
    resetSee();
    await named("runner throwing never escapes the command", async () => {
      const r = await run({}, { screenshot: async () => { throw new Error("spawn ENOENT"); } });
      expect(r.success).toBe(false);
      expect(r.message).toContain("spawn ENOENT");
      expect(r.message).toContain("Run `use-cdp-cli connect`");
      expect(uploadsFiles()).toEqual([]);
    });
  });

  // INFO: These are use-cdp-cli's own error strings for an existing element that cannot be captured.
  it("an element that cannot be captured reports the original error without the connect --auto hint", async () => {
    for (const [label, selector, error] of [
      ["zero-size", "#zero", 'Element "#zero" has zero width or height; nothing to capture'],
      ["hidden", "#hidden", 'Element "#hidden" is not rendered (display:none, visibility:hidden or a hidden ancestor); nothing to capture'],
      ["zero-size @ref", "@e11", 'Screenshot produced no image for "@e11"'],
    ] as const) {
      await named(label, async () => {
        const { screenshot } = shooter({ success: false, error });
        const r = await run({ selector }, { screenshot });
        expect(r.success).toBe(false);
        expect(r.message).toContain(error);
        expect(r.message).toContain(`Cannot capture "${selector}"`);
        expect(r.message).not.toContain("connect --auto");
        expect(r.message).not.toContain("No element matches");
        expect(uploadsFiles()).toEqual([]);
      });
    }
  });

  // REASON: The selector picker branches on `code`, so each failure class must keep its own code while the message stays verbatim.
  it("every failure class carries its own code", async () => {
    const shot = (error: string) => shooter({ success: false, error }).screenshot;
    const cases: [string, Record<string, unknown>, SeeDeps][] = [
      ["not-found", { selector: "#gone" }, { screenshot: shot('Element not found for selector "#gone"') }],
      ["zero-size", { selector: "#zero" }, { screenshot: shot('Element "#zero" has zero width or height; nothing to capture') }],
      ["not-rendered", { selector: "#hidden" }, { screenshot: shot('Element "#hidden" is not rendered (display:none, visibility:hidden or a hidden ancestor); nothing to capture') }],
      ["no-image", { selector: "@e11" }, { screenshot: shot('Screenshot produced no image for "@e11"') }],
      ["unreachable", { selector: "#app" }, { screenshot: shot("use-cdp-cli not found on PATH.") }],
      ["unreachable", {}, { screenshot: shot("No browser connected") }],
      ["too-large", { full: true }, { screenshot: shooter().screenshot, fileSize: () => MAX_UPLOAD_BYTES + 1 }],
      ["invalid-args", { selector: "--full" }, { screenshot: shooter().screenshot }],
      ["file-error", { file: join(srcDir, "missing.png") }, {}],
    ];
    const codes = [];
    for (const [, args, deps] of cases) codes.push((await run(args, deps)).code);
    expect(codes).toEqual(cases.map(([code]) => code));
  });

  it("two consecutive calls produce two distinct files", async () => {
    const { screenshot } = shooter();
    const a = await run({}, { screenshot });
    const b = await run({}, { screenshot });
    expect(a.data.path).not.toBe(b.data.path);
    expect(uploadsFiles().length).toBe(2);
  });
});

describe("see: --tab (paired with the SelectorPicker's tab chip)", () => {
  // INFO: The `tab --json` shape parsed by see-pick's listTabs: index + titleFragment + focused.
  const rows = [
    { index: 1, titleFragment: "New", focused: true },
    { index: 2, titleFragment: "my/session/abc", focused: false },
  ];
  it("switches to the tab first, then captures: list -> select -> screenshot", async () => {
    const order: string[] = [];
    const { calls, screenshot } = shooter();
    const r = await run({ tab: "2", selector: "#app" }, {
      screenshot: async (o) => { order.push("shot"); return screenshot(o); },
      listTabs: async () => { order.push("list"); return { success: true, value: rows }; },
      selectTab: async (n) => { order.push(`select ${n}`); return { success: true }; },
    });
    expect(r.success).toBe(true);
    expect(order).toEqual(["list", "select 2", "shot"]);
    expect(calls[0]?.selector).toBe("#app");
  });

  it("a tab that cannot be switched to is an error, never a capture of the wrong tab", async () => {
    await named("a tab that is not open is not-found with the open indexes, before any switch or capture", async () => {
      const switched: number[] = [];
      const { calls, screenshot } = shooter();
      const r = await run({ tab: "9" }, {
        screenshot,
        listTabs: async () => ({ success: true, value: rows }),
        selectTab: async (n) => { switched.push(n); return { success: true }; },
      });
      expect([r.success, r.code]).toEqual([false, "not-found"]);
      expect(r.message).toContain("No browser tab 9. Open tabs: 1, 2.");
      expect(switched).toEqual([]);
      expect(calls).toEqual([]);
    });
    resetSee();
    await named("a failed switch is reported with the nested CLI error and no capture runs", async () => {
      const { calls, screenshot } = shooter();
      const r = await run({ tab: "2" }, {
        screenshot,
        listTabs: async () => ({ success: true, value: rows }),
        selectTab: async () => ({ success: false, error: "No page found", code: "switch-failed" }),
      });
      expect([r.success, r.code]).toEqual([false, "unreachable"]);
      expect(r.message).toContain("No page found");
      expect(calls).toEqual([]);
    });
    resetSee();
    await named("an unreachable browser fails honestly instead of capturing the wrong tab", async () => {
      const { calls, screenshot } = shooter();
      const r = await run({ tab: "2" }, {
        screenshot,
        listTabs: async () => ({ success: false, error: "No browser connected", code: "unreachable" }),
      });
      expect([r.success, r.code]).toEqual([false, "unreachable"]);
      expect(r.message).toContain("No browser connected");
      expect(calls).toEqual([]);
    });
  });

  it("rejects a bad number, and refuses --file and desktop captures", async () => {
    const { calls, screenshot } = shooter();
    const listed: SeeDeps = { listTabs: async () => ({ success: true, value: rows }) };
    for (const tab of ["", "x", "1.5", "-1"]) {
      const r = await run({ tab }, { screenshot, ...listed });
      expect([tab, r.success, r.code]).toEqual([tab, false, "invalid-args"]);
    }
    expect((await run({ tab: "2", file: tempShot }, { screenshot, ...listed })).code).toBe("invalid-args");
    expect((await run({ tab: "2", desktop: true }, { screenshot, ...listed })).code).toBe("invalid-args");
    expect(calls).toEqual([]);
  });

  it("no --tab: no tab calls at all (the focused tab, unchanged)", async () => {
    let tabCalls = 0;
    const { screenshot } = shooter();
    const r = await run({}, {
      screenshot,
      listTabs: async () => { tabCalls++; return { success: true, value: rows }; },
      selectTab: async () => { tabCalls++; return { success: true }; },
    });
    expect(r.success).toBe(true);
    expect(tabCalls).toBe(0);
  });
});

describe("see: visual-verify prompt", () => {
  it("the printed prompt: marker first, then the five steps, unless --no-prompt", async () => {
    await named("default human output: marker, blank line, then the five-step protocol", async () => {
      const { screenshot } = shooter();
      const r = await run({}, { screenshot });
      const lines = printed().split("\n");
      expect(lines[0]).toBe(`[image: ${r.data.path}]`);
      expect(lines[1]).toBe("");
      const rest = lines.slice(2).join("\n");
      for (const step of ["1. SEE IT.", "2. RECONCILE.", "3. JUDGE AT REAL SIZE.", "4. STATE A VERDICT", "5. RE-CAPTURE, DO NOT COMPROMISE."]) {
        expect(rest).toContain(step);
      }
      for (const word of ["SEEN", "NOT-SEEN", "BLOCKED"]) expect(rest).toContain(word);
      expect(r.message).toBe("");
    });
    resetSee();
    await named("NOT-SEEN gives a runnable Bash path that works for PNG and JPEG, with no browser or skill file", async () => {
      const { screenshot } = shooter();
      await run({}, { screenshot });
      const out = printed();
      expect(out).toContain("sips -s format bmp <image> --out /tmp/see.bmp");
      expect(out).toContain("24-bit BMP: pixel offset u32@10");
      expect(out).toContain("state the basis (pixel read + DOM");
      expect(out).not.toContain("canvas");
      expect(out).not.toContain("Decode the PNG");
      expect(out).not.toContain(".md");
    });
    resetSee();
    await named("--no-prompt (prompt: false) prints only the marker", async () => {
      const { screenshot } = shooter();
      const r = await run({ prompt: false }, { screenshot });
      expect(logSpy.mock.calls).toEqual([[`[image: ${r.data.path}]`]]);
    });
  });

  it("RECONCILE compares the file size with the element rect", async () => {
    await named("page capture: no size invariant to reconcile", async () => {
      const { screenshot } = shooter();
      await run({}, { screenshot });
      expect(printed()).toContain("2. RECONCILE. This is a page capture (no element rect), so there is no size invariant to reconcile");
    });
    resetSee();
    await named("element capture with matching geometry reconciles to MATCH with the computed size", async () => {
      const { screenshot } = shooter(elementShot({ width: 1846, height: 8932 }));
      await run({ selector: "body" }, { screenshot });
      expect(printed()).toContain(
        '2. RECONCILE. This is an element capture (selector: "body"): rect 923x4465.5 at dpr 2, so the file must be 1846x8932 px; it is 1846x8932 -> MATCH.',
      );
    });
    resetSee();
    await named("an element at a fractional x reconciles by its rounded edges, not its rounded width", async () => {
      const shot = { ...elementShot({ width: 890, height: 40 }), rect: { x: 643.6875, y: 10.75, width: 445.625, height: 20.5 } };
      const { screenshot } = shooter(shot);
      await run({ selector: "body" }, { screenshot });
      expect(printed()).toContain("rect 445.625x20.5 at dpr 2, so the file must be 890x40 px; it is 890x40 -> MATCH.");
    });
    resetSee();
    await named("element capture with a size mismatch is declared void", async () => {
      const { screenshot } = shooter(elementShot({ width: 1846, height: 8930 }));
      await run({ selector: "body" }, { screenshot });
      const out = printed();
      expect(out).toContain("it is 1846x8930 -> MISMATCH");
      expect(out).toContain("void");
    });
  });
});

describe("see: failures", () => {
  it("an image over the size limit says how big it is and what to capture instead", async () => {
    await named("an oversized screenshot fails with the limit and a --selector hint", async () => {
      const { screenshot } = shooter();
      const r = await run({ full: true }, { screenshot, fileSize: () => MAX_UPLOAD_BYTES + 1 });
      expect(r.success).toBe(false);
      expect(r.message).toContain(`${MAX_UPLOAD_BYTES / (1024 * 1024)} MB`);
      expect(r.message).toContain("--selector");
      expect(uploadsFiles()).toEqual([]);
    });
    resetSee();
    await named("an element still over the limit as JPEG says so and suggests a smaller element", async () => {
      const { calls, screenshot } = shooter();
      const r = await run({ selector: "#huge" }, { screenshot, fileSize: () => 12 * 1024 * 1024 });
      expect(calls.map((c) => c.jpegQuality)).toEqual([undefined, 80, 60]);
      expect(r).toMatchObject({ success: false, code: "too-large" });
      expect(r.message).toBe("Image is 12.0 MB even as JPEG (quality 60); the limit is 10 MB. Capture a smaller element inside it.");
    });
    resetSee();
    await named("a failed JPEG retry keeps the PNG too-large verdict instead of an unreachable error", async () => {
      const calls: Call[] = [];
      const screenshot = async (o: Call) => {
        calls.push(o);
        return o.jpegQuality === undefined ? { success: true as const, path: tempShot } : { success: false as const, error: "JPEG too tall" };
      };
      const r = await run({}, { screenshot, fileSize: () => MAX_UPLOAD_BYTES + 1 });
      expect(calls).toHaveLength(2);
      expect(r).toMatchObject({ success: false, code: "too-large" });
      expect(r.message).toBe("Image is 10.1 MB; the limit is 10 MB. Use --selector to capture one element, or a smaller viewport.");
    });
    resetSee();
    await named("rounds the oversize MB figure up, so it never reads as within the limit", async () => {
      const { screenshot } = shooter();
      const shown = [];
      // REASON: 10,507,728 bytes rounds to 10.1 MB, so it never reads as "10.0 MB" beside a 10 MB limit.
      for (const bytes of [MAX_UPLOAD_BYTES + 1, 10_507_728, 14_889_779, 12 * 1024 * 1024 + 1]) {
        const r = await run({ full: true }, { screenshot, fileSize: () => bytes });
        shown.push(/Image is (\S+) MB even as JPEG \(quality 60\); the limit is 10 MB\. Use --selector/.exec(r.message)?.[1]);
      }
      expect(shown).toEqual(["10.1", "10.1", "14.2", "12.1"]);
    });
  });

  it("an over-limit PNG is re-captured as JPEG, best quality first", async () => {
    const calls: Call[] = [];
    const screenshot = async (o: Call) => {
      calls.push(o);
      return { success: true as const, path: o.jpegQuality === undefined ? tempShot : tempJpeg };
    };
    const fileSize = (path: string) => (path === tempShot ? MAX_UPLOAD_BYTES + 1 : 2048);
    const r = await run({ full: true }, { screenshot, fileSize, isJsonMode: () => true });
    expect(calls).toEqual([{ full: true, selector: undefined }, { full: true, selector: undefined, jpegQuality: 80 }]);
    expect(r.data).toMatchObject({ mode: "full", jpegQuality: 80, bytes: 2048, width: 5, height: 4 });
    expect(r.data.path).toEndWith(".jpeg");
    expect(r.data.prompt).toContain("This capture is a JPEG (quality 80) because the PNG was over the 10 MB limit.");
  });

  it("a capture that cannot be saved fails clearly and leaves no partial file", async () => {
    await named("a failed copy leaves no partial file behind", async () => {
      const { screenshot } = shooter();
      const r = await run({}, {
        screenshot,
        copyFile: (_from, to) => {
          writeFileSync(to, "partial");
          throw new Error("disk full");
        },
      });
      expect(r.success).toBe(false);
      expect(r.message).toContain("disk full");
      expect(uploadsFiles()).toEqual([]);
    });
    resetSee();
    await named("an uploads dir that cannot be created fails clearly", async () => {
      const blocker = join(testHome, "not-a-dir");
      writeFileSync(blocker, "x");
      const { screenshot } = shooter();
      const r = await run({}, { screenshot, uploadsDir: () => join(blocker, "uploads") });
      expect(r.success).toBe(false);
      expect(r.message).toContain("uploads directory");
    });
  });
});

describe("see: selector echo and discovery", () => {
  it("the selector is echoed in the data and in the re-capture command", async () => {
    await named("element capture echoes the trimmed selector in data, reconcile, and the re-capture command", async () => {
      const { calls, screenshot } = shooter(elementShot({ width: 1846, height: 8932 }));
      const r = await run({ selector: "  body#socrates  " }, { screenshot });
      expect(calls[0]?.selector).toBe("body#socrates");
      expect(r.data.selector).toBe("body#socrates");
      const out = printed();
      expect(out).toContain('This is an element capture (selector: "body#socrates"): rect 923x4465.5');
      expect(out).toContain("`use-code-cli see 'body#socrates'` for this same component");
      expect(out).not.toContain('--selector "<css>"');
    });
    resetSee();
    await named("--json exposes data.selector, and the re-capture command survives single quotes", async () => {
      const { screenshot } = shooter();
      const r = await run({ selector: "[data-testid='hero']" }, { screenshot, isJsonMode: () => true });
      expect(r.message).toBe(r.data.marker);
      expect(r.data.selector).toBe("[data-testid='hero']");
      expect(r.data.prompt).toContain(`\`use-code-cli see '[data-testid='\\''hero'\\'']'\``);
    });
    resetSee();
    await named("page, full, and file captures carry no selector field and keep the generic hint", async () => {
      const page = await run({}, { screenshot: shooter().screenshot, isJsonMode: () => true });
      const full = await run({ full: true }, { screenshot: shooter().screenshot, isJsonMode: () => true });
      const src = join(srcDir, "no-selector.png");
      writeFileSync(src, pngBytes());
      const file = await run({ file: src }, { isJsonMode: () => true });
      for (const r of [page, full, file]) {
        expect(r.success).toBe(true);
        expect("selector" in r.data).toBe(false);
        expect(r.data.prompt).toContain('`use-code-cli see "<css>"` for one component');
      }
    });
  });

  it("the prompt gives a selector-discovery route and warns that @ref captures have no size invariant", async () => {
    const { screenshot } = shooter();
    const r = await run({}, { screenshot, isJsonMode: () => true });
    expect(r.data.prompt).toContain("`use-cdp-cli snapshot`");
    // REASON: use-cdp-cli rejects -i with "Unknown flag -i" although its help lists it, so the prompt must not suggest it.
    expect(r.data.prompt).not.toContain("snapshot -i");
    expect(r.data.prompt).toContain("[data-testid=...], #id");
    expect(r.data.prompt).toContain("@ref captures are content-only: no rect/dpr/pixels, so no size invariant");
  });
});

describe("see --file", () => {
  it("copies an existing image into uploads", async () => {
    const src = join(srcDir, "mock.jpg");
    writeFileSync(src, "jpeg-bytes");
    const r = await run({ file: src });
    expect(r.success).toBe(true);
    expect(r.data.mode).toBe("file");
    expect(r.data.path.endsWith(".jpg")).toBe(true);
    expect(isUploaded(r.data.path)).toBe(true);
    expect(r.data.bytes).toBe(10);
    expect("width" in r.data).toBe(false);
  });

  it("--file refuses what is not a readable image within the limit", async () => {
    await named("rejects a non-image extension", async () => {
      const src = join(srcDir, "notes.txt");
      writeFileSync(src, "hi");
      const r = await run({ file: src });
      expect(r.success).toBe(false);
      expect(r.message).toContain(".png");
      expect(uploadsFiles()).toEqual([]);
    });
    resetSee();
    await named("rejects a file over MAX_UPLOAD_BYTES", async () => {
      const src = join(srcDir, "huge.png");
      writeFileSync(src, Buffer.alloc(MAX_UPLOAD_BYTES + 1));
      const r = await run({ file: src });
      expect(r.success).toBe(false);
      expect(r.message).toContain(`${MAX_UPLOAD_BYTES / (1024 * 1024)} MB`);
      expect(uploadsFiles()).toEqual([]);
    });
    resetSee();
    await named("rejects a missing path", async () => {
      const r = await run({ file: join(srcDir, "gone.png") });
      expect(r.success).toBe(false);
      expect(r.message).toContain("no readable file");
    });
    resetSee();
    await named("cannot be combined with screenshot flags", async () => {
      const r = await run({ file: tempShot, full: true });
      expect(r.success).toBe(false);
    });
  });

  it("a traversal path never shapes the upload name", async () => {
    const r = await run({ file: join(srcDir, "..", "src", "..", "src", "screenshot-1.png") });
    expect(r.success).toBe(true);
    const name: string = r.data.path.split("/").pop();
    expect(name).toMatch(/^see-\d+-[0-9a-f]{12}\.png$/);
    expect(r.data.path).toBe(join(uploadsDir(), name));
  });
});

describe("see: --desktop / --region", () => {
  type DesktopCall = { path: string; region?: { x: number; y: number; width: number; height: number }; display?: number };

  /** INFO: A fake screencapture that writes a PNG header of the given dimensions into the temp path. */
  function desktop(result?: { success: false; error: string }) {
    const calls: DesktopCall[] = [];
    const desktopCapture = async (path: string, region?: DesktopCall["region"], display?: number) => {
      calls.push({ path, ...(region ? { region } : {}), ...(display !== undefined ? { display } : {}) });
      if (result) return result;
      writeFileSync(path, pngBytes(1600, 1200));
      return { success: true as const, path };
    };
    return { calls, desktopCapture };
  }
  const mac = () => "darwin";

  it("--desktop captures the main display once (-D 1, never every display merged), copies it into uploads and deletes the temp file", async () => {
    const { calls, desktopCapture } = desktop();
    const screenshot = async () => { throw new Error("the browser must not be used"); };
    const r = await run({ desktop: true, quiet: true }, { desktopCapture, platform: mac, screenshot });
    expect(r.success).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.region).toBeUndefined();
    expect(calls[0]!.display).toBe(1);
    expect(r.data).toMatchObject({ mode: "desktop", width: 1600, height: 1200, marker: `[image: ${r.data.path}]` });
    expect(isUploaded(r.data.path)).toBe(true);
    expect(existsSync(r.data.path)).toBe(true);
    expect(existsSync(calls[0]!.path)).toBe(false);
    expect(r.data.pageUrl).toBeUndefined();
    expect(logSpy.mock.calls).toEqual([[r.data.marker]]);
  });

  it("--region implies --desktop and passes the parsed rectangle", async () => {
    const { calls, desktopCapture } = desktop();
    const r = await run({ region: "0,0,800,600" }, { desktopCapture, platform: mac });
    expect(r.success).toBe(true);
    expect(calls[0]!.region).toEqual({ x: 0, y: 0, width: 800, height: 600 });
    expect(printed()).toContain("real desktop capture");
    expect(printed()).toContain("This is a desktop capture");
    // REASON: A desktop capture may be a JPEG, so the prompt uses the sips -> BMP path that reads both formats.
    expect(printed()).toContain("sips -s format bmp <image> --out /tmp/see.bmp");
    expect(printed()).not.toContain("canvas");
  });

  it("a desktop request that cannot be served is refused before any capture", async () => {
    await named("an invalid --region is invalid-args before any capture", async () => {
      const { calls, desktopCapture } = desktop();
      const r = await run({ region: "0,0,800" }, { desktopCapture, platform: mac });
      expect(r).toMatchObject({ success: false, code: "invalid-args" });
      expect(r.message).toContain("--region");
      expect(calls).toHaveLength(0);
    });
    resetSee();
    await named("cannot be combined with --file, --full or a selector", async () => {
      const { calls, desktopCapture } = desktop();
      for (const args of [{ desktop: true, file: tempShot }, { desktop: true, full: true }, { region: "0,0,1,1", target: "#app" }, { desktop: true, selector: "#app" }]) {
        const r = await run(args, { desktopCapture, platform: mac });
        expect(r).toMatchObject({ success: false, code: "invalid-args" });
      }
      expect(calls).toHaveLength(0);
    });
    resetSee();
    await named("is unsupported off macOS", async () => {
      const { calls, desktopCapture } = desktop();
      const r = await run({ desktop: true }, { desktopCapture, platform: () => "linux" });
      expect(r).toMatchObject({ success: false, code: "unsupported" });
      expect(calls).toHaveLength(0);
    });
    resetSee();
    await named("--display + --region with an unknown origin is refused before any capture (never 0,0)", async () => {
      const { calls, desktopCapture } = desktop();
      const r = await run({ display: "2", region: "10,20,300,200" }, { desktopCapture, platform: mac, displayOrigin: async () => null });
      expect(r).toMatchObject({ success: false, code: "invalid-args" });
      expect(r.message).toBe("Region selection is unavailable on screen 2: its position on the desktop could not be read.");
      expect(calls).toHaveLength(0);
    });
    resetSee();
    await named("an invalid --display is invalid-args before any capture", async () => {
      const { calls, desktopCapture } = desktop();
      for (const bad of ["0", "-1", "x", "1.5"]) {
        const r = await run({ display: bad }, { desktopCapture, platform: mac });
        expect(r).toMatchObject({ success: false, code: "invalid-args" });
      }
      expect(calls).toHaveLength(0);
    });
  });

  it("a failed desktop capture gives its reason and code", async () => {
    await named("a failed capture is reported with its reason (e.g. the Screen Recording hint)", async () => {
      const { desktopCapture } = desktop({ success: false, error: "screencapture failed (exit 1). Grant Screen Recording" });
      const r = await run({ desktop: true }, { desktopCapture, platform: mac });
      expect(r).toMatchObject({ success: false, code: "unreachable" });
      expect(r.message).toContain("Screen Recording");
    });
    resetSee();
    await named("still too large after both JPEG qualities suggests --region", async () => {
      const { desktopCapture } = desktop();
      const desktopJpeg = async (_src: string, dest: string) => {
        writeFileSync(dest, "x");
        return { success: true as const, path: dest };
      };
      const r = await run({ desktop: true }, { desktopCapture, desktopJpeg, fileSize: () => MAX_UPLOAD_BYTES + 1, platform: mac });
      expect(r).toMatchObject({ success: false, code: "too-large" });
      expect(r.message).toContain("--region");
    });
  });

  it("an over-limit PNG is re-encoded from the same capture as JPEG, and both temps are deleted", async () => {
    const { calls, desktopCapture } = desktop();
    const jpegCalls: { src: string; dest: string; quality: number }[] = [];
    const desktopJpeg = async (src: string, dest: string, quality: number) => {
      jpegCalls.push({ src, dest, quality });
      writeFileSync(dest, Buffer.from("ffd8ffc0000b08000400050301220000", "hex"));
      return { success: true as const, path: dest };
    };
    const fileSize = (path: string) => (path.endsWith(".png") ? MAX_UPLOAD_BYTES + 1 : 2048);
    const r = await run({ desktop: true, quiet: true }, { desktopCapture, desktopJpeg, fileSize, platform: mac });
    expect(r.success).toBe(true);
    expect(calls).toHaveLength(1);
    expect(jpegCalls).toEqual([{ src: calls[0]!.path, dest: jpegCalls[0]!.dest, quality: 80 }]);
    expect(r.data).toMatchObject({ mode: "desktop", jpegQuality: 80 });
    expect(r.data.path.endsWith(".jpeg")).toBe(true);
    expect(existsSync(calls[0]!.path)).toBe(false);
    expect(existsSync(jpegCalls[0]!.dest)).toBe(false);
  });

  it("--display captures that display, or a region placed on it", async () => {
    await named("--display implies --desktop and captures that display alone (-D), no region", async () => {
      const { calls, desktopCapture } = desktop();
      const r = await run({ display: "2", quiet: true }, { desktopCapture, platform: mac });
      expect(r.success).toBe(true);
      expect(calls[0]).toMatchObject({ display: 2 });
      expect(calls[0]!.region).toBeUndefined();
    });
    resetSee();
    await named("--display + --region: a region relative to the display, captured at its global position", async () => {
      const { calls, desktopCapture } = desktop();
      const r = await run({ display: "2", region: "10,20,300,200", quiet: true }, { desktopCapture, platform: mac, displayOrigin: async () => ({ x: 1512, y: -458 }) });
      expect(r.success).toBe(true);
      expect(calls[0]!.region).toEqual({ x: 1522, y: -438, width: 300, height: 200 });
      expect(calls[0]!.display).toBeUndefined();
    });
  });
});
