import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_UPLOAD_BYTES } from "../../../config/constants";
import { isUploaded, uploadsDir } from "../../../lib/uploads";
import { seeCommand, type SeeDeps } from "../see";

// Never touch the real uploads dir: the override points into a temp dir.
const testHome = mkdtempSync(join(tmpdir(), "see-command-"));
const originalUploadsDir = process.env.USE_CODE_CLI_UPLOADS_DIR;
const testUploads = join(testHome, "uploads");
process.env.USE_CODE_CLI_UPLOADS_DIR = testUploads;

const srcDir = join(testHome, "src");
mkdirSync(srcDir, { recursive: true });

/** A real 3x2 PNG header (signature + IHDR); enough for size sniffing. */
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

let logSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  logSpy = spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  logSpy.mockRestore();
  rmSync(uploadsDir(), { recursive: true, force: true });
});
afterAll(() => {
  if (originalUploadsDir === undefined) delete process.env.USE_CODE_CLI_UPLOADS_DIR;
  else process.env.USE_CODE_CLI_UPLOADS_DIR = originalUploadsDir;
  rmSync(testHome, { recursive: true, force: true });
});

type Call = { full: boolean; selector?: string };
function shooter(result: Awaited<ReturnType<NonNullable<SeeDeps["screenshot"]>>> = { success: true, path: tempShot }) {
  const calls: Call[] = [];
  const screenshot = async (o: Call) => {
    calls.push(o);
    return result;
  };
  return { calls, screenshot };
}

function run(args: Record<string, unknown>, deps: SeeDeps = {}) {
  return seeCommand.create!({ isJsonMode: () => false, ...deps })(args as any) as Promise<any>;
}

/** An element capture as use-cdp-cli reports it (real numbers from a body capture). */
function elementShot(pixels: { width: number; height: number }) {
  return { success: true as const, path: tempShot, rect: { x: 0, y: 0, width: 923, height: 4465.5 }, dpr: 2, pixels };
}

/** Everything the command printed in human mode, as one string. */
const printed = () => logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");

const uploadsFiles = () => (existsSync(uploadsDir()) ? readdirSync(uploadsDir()) : []);

describe("see: screenshot modes", () => {
  it("page mode copies the temp png into uploads; --quiet prints only the marker", async () => {
    const { calls, screenshot } = shooter();
    const r = await run({ quiet: true }, { screenshot });
    expect(r.success).toBe(true);
    expect(calls).toEqual([{ full: false, selector: undefined }]);
    const path: string = r.data.path;
    expect(path.startsWith(uploadsDir() + "/")).toBe(true);
    expect(path.endsWith(".png")).toBe(true);
    expect(isUploaded(path)).toBe(true);
    expect(existsSync(path)).toBe(true);
    expect(existsSync(tempShot)).toBe(true); // copied, not moved
    expect(r.data.marker).toBe(`[image: ${path}]`);
    expect(r.data.mode).toBe("page");
    expect(r.message).toBe("");
    expect(logSpy.mock.calls).toEqual([[`[image: ${path}]`]]);
  });

  it("--json returns the envelope and prints nothing itself", async () => {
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

  it("--json adds the prompt and omits geometry the tool did not report", async () => {
    const { screenshot } = shooter();
    const r = await run({}, { screenshot, isJsonMode: () => true });
    expect(r.message).toBe(r.data.marker);
    expect(typeof r.data.prompt).toBe("string");
    expect(r.data.prompt).toContain("SEEN");
    expect("rect" in r.data).toBe(false);
    expect("dpr" in r.data).toBe(false);
    expect("pixels" in r.data).toBe(false);
  });

  it("--json passes element geometry through when the tool reports it", async () => {
    const { screenshot } = shooter(elementShot({ width: 1846, height: 8932 }));
    const r = await run({ selector: "body" }, { screenshot, isJsonMode: () => true });
    expect(r.data.rect).toEqual({ x: 0, y: 0, width: 923, height: 4465.5 });
    expect(r.data.dpr).toBe(2);
    expect(r.data.pixels).toEqual({ width: 1846, height: 8932 });
  });

  it("--full passes the full-page flag through", async () => {
    const { calls, screenshot } = shooter();
    const r = await run({ full: true }, { screenshot });
    expect(calls[0]?.full).toBe(true);
    expect(r.data.mode).toBe("full");
  });

  it("--selector passes the selector through and reports element mode", async () => {
    const { calls, screenshot } = shooter();
    const r = await run({ selector: "#app header" }, { screenshot });
    expect(calls[0]?.selector).toBe("#app header");
    expect(r.data.mode).toBe("element");
  });

  it("--selector matching nothing names the selector", async () => {
    const { screenshot } = shooter({ success: false, error: 'Element not found for selector "#nope"' });
    const r = await run({ selector: "#nope" }, { screenshot });
    expect(r.success).toBe(false);
    expect(r.message).toContain('"#nope"');
    expect(uploadsFiles()).toEqual([]);
  });

  it("--selector with use-cdp-cli missing reports the install hint, not a selector miss", async () => {
    const { screenshot } = shooter({ success: false, error: "use-cdp-cli not found on PATH." });
    const r = await run({ selector: "#app" }, { screenshot });
    expect(r.success).toBe(false);
    expect(r.message).not.toContain("No element matches");
    expect(r.message).toContain("connect --auto");
  });

  // Real use-cdp-cli wording (SPIKE 1): the element exists but cannot be captured.
  for (const [label, selector, error] of [
    ["zero-size", "#zero", 'Element "#zero" has zero width or height; nothing to capture'],
    ["hidden", "#hidden", 'Element "#hidden" is not rendered (display:none, visibility:hidden or a hidden ancestor); nothing to capture'],
    ["zero-size @ref", "@e11", 'Screenshot produced no image for "@e11"'],
  ] as const) {
    it(`a ${label} element reports the original error without the connect --auto hint`, async () => {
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

  it("rejects a selector that would parse as an option", async () => {
    const { calls, screenshot } = shooter();
    const r = await run({ selector: "--full" }, { screenshot });
    expect(r.success).toBe(false);
    expect(calls).toEqual([]);
  });

  it("two consecutive calls produce two distinct files", async () => {
    const { screenshot } = shooter();
    const a = await run({}, { screenshot });
    const b = await run({}, { screenshot });
    expect(a.data.path).not.toBe(b.data.path);
    expect(uploadsFiles().length).toBe(2);
  });
});

describe("see: visual-verify prompt", () => {
  it("default human output: marker, blank line, then the five-step protocol", async () => {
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

  it("--no-prompt (prompt: false) prints only the marker", async () => {
    const { screenshot } = shooter();
    const r = await run({ prompt: false }, { screenshot });
    expect(logSpy.mock.calls).toEqual([[`[image: ${r.data.path}]`]]);
  });

  it("page capture: no size invariant to reconcile", async () => {
    const { screenshot } = shooter();
    await run({}, { screenshot });
    expect(printed()).toContain("2. RECONCILE. This is a page capture (no element rect), so there is no size invariant to reconcile");
  });

  it("element capture with matching geometry reconciles to MATCH with the computed size", async () => {
    const { screenshot } = shooter(elementShot({ width: 1846, height: 8932 }));
    await run({ selector: "body" }, { screenshot });
    expect(printed()).toContain(
      '2. RECONCILE. This is an element capture (selector: "body"): rect 923x4465.5 at dpr 2, so the file must be 1846x8932 px; it is 1846x8932 -> MATCH.',
    );
  });

  it("element capture with a size mismatch is declared void", async () => {
    const { screenshot } = shooter(elementShot({ width: 1846, height: 8930 }));
    await run({ selector: "body" }, { screenshot });
    const out = printed();
    expect(out).toContain("it is 1846x8930 -> MISMATCH");
    expect(out).toContain("void");
  });
});

describe("see: failures", () => {
  it("runner returning success:false surfaces its error and the recovery hint", async () => {
    const { screenshot } = shooter({ success: false, error: "Not connected" });
    const r = await run({}, { screenshot });
    expect(r.success).toBe(false);
    expect(r.message).toContain("Not connected");
    expect(r.message).toContain("use-cdp-cli connect --auto");
    expect(uploadsFiles()).toEqual([]);
  });

  it("runner throwing never escapes the command", async () => {
    const r = await run({}, { screenshot: async () => { throw new Error("spawn ENOENT"); } });
    expect(r.success).toBe(false);
    expect(r.message).toContain("spawn ENOENT");
    expect(r.message).toContain("use-cdp-cli connect --auto");
    expect(uploadsFiles()).toEqual([]);
  });

  it("an oversized screenshot fails with the limit and a --selector hint", async () => {
    const { screenshot } = shooter();
    const r = await run({ full: true }, { screenshot, fileSize: () => MAX_UPLOAD_BYTES + 1 });
    expect(r.success).toBe(false);
    expect(r.message).toContain(`${MAX_UPLOAD_BYTES / (1024 * 1024)} MB`);
    expect(r.message).toContain("--selector");
    expect(uploadsFiles()).toEqual([]);
  });

  it("a failed copy leaves no partial file behind", async () => {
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

  it("an uploads dir that cannot be created fails clearly", async () => {
    const blocker = join(testHome, "not-a-dir");
    writeFileSync(blocker, "x");
    const { screenshot } = shooter();
    const r = await run({}, { screenshot, uploadsDir: () => join(blocker, "uploads") });
    expect(r.success).toBe(false);
    expect(r.message).toContain("uploads directory");
  });
});

describe("see: selector echo and discovery", () => {
  it("element capture echoes the trimmed selector in data, reconcile, and the re-capture command", async () => {
    const { calls, screenshot } = shooter(elementShot({ width: 1846, height: 8932 }));
    const r = await run({ selector: "  body#socrates  " }, { screenshot });
    expect(calls[0]?.selector).toBe("body#socrates");
    expect(r.data.selector).toBe("body#socrates");
    const out = printed();
    expect(out).toContain('This is an element capture (selector: "body#socrates"): rect 923x4465.5');
    expect(out).toContain("`use-code-cli see --selector 'body#socrates'` for this same component");
    expect(out).not.toContain('--selector "<css>"');
  });

  it("--json exposes data.selector, and the re-capture command survives single quotes", async () => {
    const { screenshot } = shooter();
    const r = await run({ selector: "[data-testid='hero']" }, { screenshot, isJsonMode: () => true });
    expect(r.message).toBe(r.data.marker);
    expect(r.data.selector).toBe("[data-testid='hero']");
    expect(r.data.prompt).toContain(`\`use-code-cli see --selector '[data-testid='\\''hero'\\'']'\``);
  });

  it("page, full, and file captures carry no selector field and keep the generic hint", async () => {
    const page = await run({}, { screenshot: shooter().screenshot, isJsonMode: () => true });
    const full = await run({ full: true }, { screenshot: shooter().screenshot, isJsonMode: () => true });
    const src = join(srcDir, "no-selector.png");
    writeFileSync(src, pngBytes());
    const file = await run({ file: src }, { isJsonMode: () => true });
    for (const r of [page, full, file]) {
      expect(r.success).toBe(true);
      expect("selector" in r.data).toBe(false);
      expect(r.data.prompt).toContain('`use-code-cli see --selector "<css>"` for one component');
    }
  });

  it("the prompt gives a selector-discovery route and warns that @ref captures have no size invariant", async () => {
    const { screenshot } = shooter();
    const r = await run({}, { screenshot, isJsonMode: () => true });
    expect(r.data.prompt).toContain("`use-cdp-cli snapshot`");
    // use-cdp-cli v0.1.0 rejects -i ("Unknown flag -i") although its help lists it.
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

  it("rejects a non-image extension", async () => {
    const src = join(srcDir, "notes.txt");
    writeFileSync(src, "hi");
    const r = await run({ file: src });
    expect(r.success).toBe(false);
    expect(r.message).toContain(".png");
    expect(uploadsFiles()).toEqual([]);
  });

  it("rejects a file over MAX_UPLOAD_BYTES", async () => {
    const src = join(srcDir, "huge.png");
    writeFileSync(src, Buffer.alloc(MAX_UPLOAD_BYTES + 1));
    const r = await run({ file: src });
    expect(r.success).toBe(false);
    expect(r.message).toContain(`${MAX_UPLOAD_BYTES / (1024 * 1024)} MB`);
    expect(uploadsFiles()).toEqual([]);
  });

  it("rejects a missing path", async () => {
    const r = await run({ file: join(srcDir, "gone.png") });
    expect(r.success).toBe(false);
    expect(r.message).toContain("no readable file");
  });

  it("a traversal path never shapes the upload name", async () => {
    const r = await run({ file: join(srcDir, "..", "src", "..", "src", "screenshot-1.png") });
    expect(r.success).toBe(true);
    const name: string = r.data.path.split("/").pop();
    expect(name).toMatch(/^see-\d+-[0-9a-f]{12}\.png$/);
    expect(r.data.path).toBe(join(uploadsDir(), name));
  });

  it("cannot be combined with screenshot flags", async () => {
    const r = await run({ file: tempShot, full: true });
    expect(r.success).toBe(false);
  });
});

describe("see: default deps", () => {
  it("writes into the real uploadsDir() and the path passes isUploaded()", async () => {
    // Default copy/stat/uploads deps; only the browser runner is faked.
    const r = await seeCommand.create!({ isJsonMode: () => true, screenshot: async () => ({ success: true, path: tempShot }) })({} as any) as any;
    expect(r.success).toBe(true);
    expect(r.data.path.startsWith(testUploads + "/")).toBe(true);
    expect(isUploaded(r.data.path)).toBe(true);
  });
});
