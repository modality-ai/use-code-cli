/**
 * OQ-12: the selector-picker API against a REAL browser (opt-in, slow).
 *
 *   bun run test:see-it
 *
 * Named *.cdp.ts so a plain `bun test` never picks it up; only an explicit path runs it.
 *
 * Isolation (never the user's browser):
 * - a throwaway headless Chromium (Helium/Chrome/Chromium, or SEE_IT_BROWSER)
 *   with its own temp profile and a random debugging port;
 * - `use-cdp-cli` on PATH is a shim to a renamed copy of the runner, so its
 *   daemon state lives in /tmp/.chrome-devtools-mcp-seeit, not the user's
 *   /tmp/.chrome-devtools-mcp (whose files are hashed before and after);
 * - the fixture page is served from 127.0.0.1; no external network.
 * The routes run unmodified (default cdp runner + real `see`), end to end.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, closeSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { imageSize } from "../../../../../lib/image-size";
import type { PickNode } from "../../../../../lib/see-pick";
import { POST as capture } from "../capture/route";
import { POST as count } from "../count/route";
import { POST as pick } from "../pick/route";
import { POST as pickCapture } from "../pick-capture/route";
import { POST as rank } from "../rank/route";
import { seeApi } from "../see-runner";
import { scopedEnv } from "../../../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

const USER_STATE_DIR = "/tmp/.chrome-devtools-mcp";
const ISOLATED_STATE_DIR = "/tmp/.chrome-devtools-mcp-seeit";
const PROBE = "__seeit_probe";
const BROWSERS = [
  process.env.SEE_IT_BROWSER,
  "/Applications/Helium.app/Contents/MacOS/Helium",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/chromium",
  "/usr/bin/google-chrome",
];

// Absolute layout so every rect below is known. #toast covers the article's
// <code> (V3a), and its <span> lies inside the article <p> by area while its
// DOM parent is #toast (F2).
const FIXTURE = `<!doctype html><html><head><meta charset="utf-8"><title>see-it</title><style>
body{margin:0;min-height:3200px;position:relative;font:16px sans-serif}
*{box-sizing:border-box}
header,nav,button,a,section,.card,.card span,article,p,code,#toast,#toast span,#far{position:absolute;margin:0;padding:0;border:0}
header{left:0;top:0;width:900px;height:80px;background:#eee}
nav{left:0;top:0;width:400px;height:40px}
nav button{top:0;width:100px;height:40px}
nav button:nth-of-type(2){left:110px}
a{left:500px;top:20px;width:100px;height:40px;background:#9cf}
article{left:20px;top:200px;width:600px;height:100px;background:#f5f5f5}
p{left:10px;top:10px;width:560px;height:40px}
code{left:300px;top:5px;width:120px;height:30px;background:#ddd}
#toast{left:300px;top:190px;width:300px;height:80px;background:#222;color:#fff;z-index:10}
#toast span{left:10px;top:20px;width:250px;height:30px}
section{left:0;top:320px;width:900px;height:120px}
.card{top:10px;width:200px;height:100px;background:#cde}
.card span{left:10px;top:10px;width:50px;height:20px}
#zero{width:0;height:0;overflow:hidden}
#hidden{display:none}
#far{left:20px;top:2500px;width:150px;height:60px;background:#fc9}
</style></head><body>
<header id="top"><nav><button>One</button><button>Two</button></nav><a href="#s" data-testid="send">Send</a></header>
<article><p>text <code>bun test</code></p></article>
<div id="toast"><span>Copied to clipboard</span></div>
<section class="cards">
  <div class="card" data-testid="card-a" style="left:0"></div>
  <div class="card" id="card-c" style="left:220px"></div>
  <div class="card" id=":r1:" style="left:440px"><span>D</span></div>
</section>
<div id="zero">zero</div><div id="hidden">hidden</div>
<div id="far" data-testid="far-box">far</div>
</body></html>`;

const env = { tmp: "", runner: "", isolated: false, path: process.env.PATH, browser: null as ReturnType<typeof Bun.spawn> | null, server: null as ReturnType<typeof Bun.serve> | null, userState: "" };

/** The renamed runner by absolute path: connect/stop never depend on PATH resolution. */
async function isolated(args: string[]): Promise<any> {
  const proc = Bun.spawn([process.execPath, env.runner, ...args, "--json"], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
  const stdout = await new Response(proc.stdout).text();
  await proc.exited;
  return JSON.parse(stdout);
}

function hashUserState(): string {
  if (!existsSync(USER_STATE_DIR)) return "absent";
  const h = createHash("sha256");
  for (const name of readdirSync(USER_STATE_DIR).sort()) {
    if (name.endsWith(".sock")) continue;
    h.update(name).update(readFileSync(join(USER_STATE_DIR, name)));
  }
  return h.digest("hex");
}

async function cdpRaw(args: string[]): Promise<any> {
  const { stdout } = await seeApi.cdp(args);
  return JSON.parse(stdout);
}

/** Evaluate a function expression in the fixture page and return its value. */
async function inPage<T>(fn: string): Promise<T> {
  const out = await cdpRaw(["eval", fn]);
  const match = /```json\n([\s\S]*)\n```/.exec(String(out.result));
  if (!match) throw new Error(`eval failed: ${JSON.stringify(out)}`);
  return JSON.parse(match[1]!) as T;
}

const scrollTo = (y: number) => inPage<number>(`() => { window.scrollTo(0, ${y}); return window.scrollY; }`);

const post = async (handler: (r: Request) => Promise<Response>, body: unknown) => {
  const res = await handler(new Request("http://localhost/my/api/see/it", { method: "POST", body: JSON.stringify(body) }));
  return { status: res.status, json: (await res.json()) as any };
};

async function dump(mode: "page" | "full" = "page") {
  const { json } = await post(pickCapture, { mode });
  if (!json.success) throw new Error(`pick-capture failed: ${JSON.stringify(json)}`);
  return json.data as { capture: any; nodes: PickNode[]; scrollAfter: { x: number; y: number } };
}

/** The dump row of the element `selector` matches, found by its document rect. */
async function rowOf(nodes: PickNode[], selector: string): Promise<PickNode> {
  const r = await inPage<number[]>(`() => { const e = document.querySelector(${JSON.stringify(selector)}); const b = e.getBoundingClientRect(); return [Math.round(b.left + scrollX), Math.round(b.top + scrollY), Math.round(b.width), Math.round(b.height), e.localName]; }`);
  const rows = nodes.filter((n) => n[1] === r[0] && n[2] === r[1] && n[3] === r[2] && n[4] === r[3] && n[6] === (r[4] as unknown as string));
  if (rows.length !== 1) throw new Error(`${selector}: ${rows.length} rows match ${JSON.stringify(r)}`);
  return rows[0]!;
}

const center = (n: PickNode) => ({ x: n[1] + n[3] / 2, y: n[2] + n[4] / 2 });

function pngSize(path: string): [number, number] {
  const b = Buffer.alloc(24);
  const fd = openSync(path, "r");
  readSync(fd, b, 0, 24, 0);
  closeSync(fd);
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
}

describe("selector picker against a real browser (OQ-12)", () => {
  beforeAll(async () => {
    env.userState = hashUserState();
    const browser = BROWSERS.find((p) => p && existsSync(p));
    if (!browser) throw new Error("no Chromium found; set SEE_IT_BROWSER");
    const real = Bun.which("use-cdp-cli");
    if (!real) throw new Error("use-cdp-cli is not installed");
    env.tmp = mkdtempSync(join(tmpdir(), "see-it-"));

    // Renamed runner -> its own daemon state dir; the shim makes `use-cdp-cli` resolve to it.
    const runnerDir = dirname(realpathSync(real));
    const bin = join(env.tmp, "bin");
    mkdirSync(bin);
    env.runner = join(bin, "use-cdp-seeit.js");
    copyFileSync(join(runnerDir, "cli.js"), env.runner);
    for (const f of ["cli-ref.js", "daemon.js"]) if (existsSync(join(runnerDir, f))) copyFileSync(join(runnerDir, f), join(bin, f));
    const shimDir = join(env.tmp, "path");
    mkdirSync(shimDir);
    const shim = join(shimDir, "use-cdp-cli");
    // The probe answers for both spawn sites: the cdp runner ($1) and see's screenshot ($2).
    writeFileSync(shim, [
      "#!/bin/sh",
      `if [ "$1" = "${PROBE}" ]; then echo '{"success":true,"result":"seeit"}'; exit 0; fi`,
      `if [ "$2" = "${PROBE}" ]; then echo '{"success":false,"error":"seeit-probe"}'; exit 0; fi`,
      `exec "${process.execPath}" "${env.runner}" "$@"`,
      "",
    ].join("\n"));
    chmodSync(shim, 0o755);
    testEnv.set("PATH", `${shimDir}:${env.path}`);
    // Hard stop before any browser action if either product spawn would not reach the shim.
    // (Against a real use-cdp-cli the first probe is an unknown command: no browser contact.)
    const probe = await cdpRaw([PROBE]).catch(() => null);
    if (probe?.result !== "seeit") throw new Error("the cdp runner does not resolve to the isolation shim; aborting");
    const seeProbe = await post(capture, { selector: PROBE });
    if (!String(seeProbe.json.error).includes("seeit-probe")) throw new Error("see does not resolve to the isolation shim; aborting");
    env.isolated = true;

    env.server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(FIXTURE, { headers: { "content-type": "text/html" } }) });
    const url = `http://127.0.0.1:${env.server.port}/`;
    const profile = join(env.tmp, "profile");
    env.browser = Bun.spawn([browser, "--headless=new", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", "--window-size=1000,800", "--force-device-scale-factor=2", url], { stdout: "ignore", stderr: "ignore" });
    const portFile = join(profile, "DevToolsActivePort");
    for (let t = 0; t < 100 && !existsSync(portFile); t++) await Bun.sleep(100);
    const port = readFileSync(portFile, "utf8").split("\n")[0];
    const connected = await isolated(["connect", `127.0.0.1:${port}`]);
    if (!connected.success) throw new Error(`connect failed: ${JSON.stringify(connected)}`);
    expect(await inPage<string>("() => location.href")).toBe(url);
  }, 60_000);

  afterAll(async () => {
    // Only the isolated runner, by absolute path, and only once isolation was proven.
    if (env.isolated) await isolated(["connect", "--stop"]).catch(() => undefined);
    env.browser?.kill();
    await env.browser?.exited;
    env.server?.stop(true);
    testEnv.set("PATH", env.path);
    rmSync(env.tmp, { recursive: true, force: true });
    rmSync(ISOLATED_STATE_DIR, { recursive: true, force: true });
    expect(hashUserState()).toBe(env.userState);
  }, 30_000);

  beforeEach(async () => {
    await scrollTo(0);
  });

  it("pick-capture: meta matches the PNG, rows carry tag + true DOM parent, scroll before == after", async () => {
    const { capture: cap, nodes, scrollAfter } = await dump("page");
    expect(cap.dpr).toBe(2);
    expect(pngSize(cap.path)).toEqual([cap.viewport.w * cap.dpr, cap.viewport.h * cap.dpr]);
    expect(scrollAfter).toEqual(cap.scroll);
    expect(nodes[0]!.slice(5, 7)).toEqual([-1, "html"]);
    // §3c columns from a real browser: [role, name, flags]; names never carry <style> text.
    expect(nodes[0]![8]).not.toContain("margin");
    expect((await rowOf(nodes, '[data-testid="send"]')).slice(7)).toEqual(["link", "Send", 1]);
    expect((await rowOf(nodes, "#card-c")).slice(7)).toEqual(["div", "", 2]);
    expect((await rowOf(nodes, '[id=":r1:"]')).slice(7)).toEqual(["div", "D", 0]);
    expect((await rowOf(nodes, "nav > button:nth-of-type(1)")).slice(7)).toEqual(["button", "One", 0]);
    expect((await rowOf(nodes, "#top")).slice(7)).toEqual(["banner", "OneTwoSend", 2]);
    for (const n of nodes) expect(n[5]).toBeLessThan(n[0]);

    const span = await rowOf(nodes, "#toast span");
    const toast = await rowOf(nodes, "#toast");
    const p = await rowOf(nodes, "article p");
    // F2: by area the toast text sits inside the article <p>; its DOM parent is #toast.
    expect(span[1] >= p[1] && span[2] >= p[2] && span[1] + span[3] <= p[1] + p[3] && span[2] + span[4] <= p[2] + p[4]).toBe(true);
    expect(span[5]).toBe(toast[0]);
    expect([span[6], toast[6]]).toEqual(["span", "div"]);
  }, 30_000);

  it("full capture: PNG is doc x dpr", async () => {
    const { capture: cap } = await dump("full");
    expect(cap.mode).toBe("full");
    expect(pngSize(cap.path)).toEqual([cap.doc.w * cap.dpr, cap.doc.h * cap.dpr]);
  }, 30_000);

  it("V4: a scroll between the screenshot and the second read shows up as scrollAfter != scroll", async () => {
    const realSee = seeApi.see;
    seeApi.see = () => async (args) => {
      const shot = await realSee()(args);
      await scrollTo(500);
      return shot;
    };
    try {
      const { capture: cap, scrollAfter } = await dump("page");
      expect(cap.scroll.y).toBe(0);
      expect(scrollAfter.y).toBe(500);
    } finally {
      seeApi.see = realSee;
    }
  }, 30_000);

  it("click pick: verified, with the ranker's kind (testid, stable id, structural, generated id rejected)", async () => {
    const { nodes } = await dump();
    const cases: [string, string, string][] = [
      ['[data-testid="send"]', '[data-testid="send"]', "testid"],
      ["#card-c", "#card-c", "id"],
      ["nav button:nth-of-type(2)", "#top > nav > button:nth-of-type(2)", "structural"],
      ['[id=":r1:"]', "body > section > div:nth-of-type(3)", "structural"],
      ['[id=":r1:"] span', "body > section > div:nth-of-type(3) > span", "structural"],
    ];
    for (const [find, selector, kind] of cases) {
      const row = await rowOf(nodes, find);
      const { json } = await post(pick, { i: row[0], ...center(row) });
      expect([find, json.data.selector, json.data.kind, json.data.matchCount, json.data.verified, json.data.adjusted, json.data.i]).toEqual([find, selector, kind, 1, true, false, row[0]]);
      expect(await inPage<number>(`() => document.querySelectorAll(${JSON.stringify(selector)}).length`)).toBe(1);
    }
  }, 60_000);

  it("V3a: a click on an element covered by an overlay is adjusted to the element on top", async () => {
    const { nodes } = await dump();
    const code = await rowOf(nodes, "article code");
    const span = await rowOf(nodes, "#toast span");
    const { json } = await post(pick, { i: code[0], ...center(code) });
    expect([json.data.i, json.data.selector, json.data.tag, json.data.verified, json.data.adjusted]).toEqual([span[0], "#toast > span", "span", true, true]);
  }, 30_000);

  it("list picks (§3c): keep:true holds the covered row unverified; an off-view row needs no point and never scrolls", async () => {
    const { nodes, capture: cap } = await dump();
    const code = await rowOf(nodes, "article code");
    const covered = (await post(pick, { i: code[0], ...center(code), keep: true })).json.data;
    expect([covered.i, covered.tag, covered.verified, covered.adjusted]).toEqual([code[0], "code", false, false]);
    expect(await inPage<number>(`() => document.querySelectorAll(${JSON.stringify(covered.selector)}).length`)).toBe(1);

    const send = await rowOf(nodes, '[data-testid="send"]');
    const onTop = (await post(pick, { i: send[0], ...center(send), keep: true })).json.data;
    expect([onTop.i, onTop.kind, onTop.verified, onTop.adjusted]).toEqual([send[0], "testid", true, false]);

    // #far sits at y=2500, below the 800px viewport: no point is sent.
    const far = await rowOf(nodes, "#far");
    const off = (await post(pick, { i: far[0], keep: true })).json.data;
    expect([off.i, off.selector, off.verified, off.adjusted]).toEqual([far[0], '[data-testid="far-box"]', false, false]);
    expect(await inPage<{ x: number; y: number }>("() => ({ x: scrollX, y: scrollY })")).toEqual(cap.scroll);
  }, 30_000);

  it("Parent/Child via {i} walks the DOM parent column, not area order", async () => {
    const { nodes } = await dump();
    const span = await rowOf(nodes, "#toast span");
    const up = await post(pick, { i: span[5] });
    expect([up.json.data.selector, up.json.data.verified, up.json.data.adjusted]).toEqual(["#toast", false, false]);
    const child = nodes.find((n) => n[5] === span[5])!;
    expect((await post(pick, { i: child[0] })).json.data.selector).toBe("#toast > span");
  }, 30_000);

  it("scrolled page: rows stay in document px and a click verifies through the scroll offset", async () => {
    expect(await scrollTo(2300)).toBe(2300);
    const { capture: cap, nodes } = await dump("page");
    expect(cap.scroll.y).toBe(2300);
    const far = await rowOf(nodes, "#far");
    expect(far.slice(1, 5)).toEqual([20, 2500, 150, 60]);
    const { json } = await post(pick, { i: far[0], ...center(far) });
    expect([json.data.selector, json.data.kind, json.data.verified, json.data.adjusted]).toEqual(['[data-testid="far-box"]', "testid", true, false]);
  }, 30_000);

  it("rank batch (§3c): one call returns each row's selector, unique in the page, matching single picks", async () => {
    const { nodes } = await dump("page");
    const targets = ['[data-testid="send"]', "#card-c", "nav > button:nth-of-type(2)", '[id=":r1:"] > span'];
    const is = await Promise.all(targets.map(async (t) => (await rowOf(nodes, t))[0]));
    const started = performance.now();
    const { json } = await post(rank, { is: [...is, nodes.length + 5] });
    const ms = performance.now() - started;
    expect(json.success).toBe(true);
    const rows = json.data.rows;
    expect(rows.map((r: any) => [r.i, r.kind])).toEqual([[is[0], "testid"], [is[1], "id"], [is[2], "structural"], [is[3], "structural"], [nodes.length + 5, undefined]]);
    expect(rows.at(-1)).toEqual({ i: nodes.length + 5, miss: true });
    for (const row of rows.slice(0, -1)) {
      expect(await inPage<number>(`() => document.querySelectorAll(${JSON.stringify(row.selector)}).length`)).toBe(1);
      const single = (await post(pick, { i: row.i })).json.data;
      expect([row.selector, row.kind, row.matchCount, row.tag]).toEqual([single.selector, single.kind, single.matchCount, single.tag]);
    }
    expect(ms).toBeLessThan(3000);
  }, 60_000);

  it("count: 1, >1, 0 and an invalid selector", async () => {
    expect((await post(count, { selector: '[data-testid="send"]' })).json.data.count).toBe(1);
    expect((await post(count, { selector: ".card" })).json.data.count).toBe(3);
    expect((await post(count, { selector: "#nope" })).json.data.count).toBe(0);
    const bad = await post(count, { selector: "div[" });
    expect([bad.json.success, bad.json.code]).toEqual([false, "invalid-selector"]);
    expect(bad.json.error).toStartWith('Invalid selector "div[": ');
  }, 30_000);

  it("capture: MATCH for a real element, distinct codes with verbatim messages for each failure", async () => {
    const ok = (await post(capture, { selector: '[data-testid="card-a"]' })).json;
    expect([ok.success, ok.data.mode, ok.data.pixels]).toEqual([true, "element", { width: 400, height: 200 }]);
    expect(ok.data.prompt).toContain("-> MATCH.");

    const failures: [string, string, string][] = [
      ["#zero", "zero-size", 'Cannot capture "#zero": Element "#zero" has zero width or height; nothing to capture'],
      ["#hidden", "not-rendered", 'Cannot capture "#hidden": Element "#hidden" is not rendered (display:none, visibility:hidden or a hidden ancestor); nothing to capture'],
      ["#nope", "not-found", 'No element matches selector "#nope".'],
    ];
    for (const [selector, code, message] of failures) {
      const { json } = await post(capture, { selector });
      expect([selector, json.success, json.code]).toEqual([selector, false, code]);
      expect(json.error).toStartWith(message);
      expect(json.error).not.toContain("connect --auto");
    }

    // Unreachable: no use-cdp-cli on PATH (the CLI-missing half of S8a). A dead
    // browser is not provoked: use-cdp-cli could fall back to auto-connecting.
    testEnv.set("PATH", join(env.tmp, "empty"));
    try {
      const { json } = await post(capture, { selector: "#card-c" });
      expect([json.success, json.code]).toEqual([false, "unreachable"]);
      expect(json.error).toBe("Screenshot failed: use-cdp-cli not found on PATH. Run `use-cdp-cli connect` (or install use-cdp-cli) and retry.");
    } finally {
      testEnv.set("PATH", `${join(env.tmp, "path")}:${env.path}`);
    }
  }, 60_000);

  // Last: it grows the page. Noise canvases are incompressible as PNG (~10 MB per
  // 1000 CSS px at dpr 2) but ~1.6 MB as JPEG quality 80.
  it("too-large: a long image-heavy page and a tall element fall back to JPEG at full size", async () => {
    await inPage(`() => {
      const box = document.createElement("div");
      box.id = "noise";
      box.style.width = "900px";
      for (let y = 0; y < 3000; y += 1000) {
        const c = document.createElement("canvas");
        c.width = 900; c.height = 1000; c.style.display = "block";
        const ctx = c.getContext("2d"), img = ctx.createImageData(900, 1000);
        for (let k = 0; k < img.data.length; k++) img.data[k] = k % 4 === 3 ? 255 : (Math.random() * 256) | 0;
        ctx.putImageData(img, 0, 0);
        box.appendChild(c);
      }
      document.body.appendChild(box);
      return true;
    }`);

    const full = (await post(capture, { full: true })).json;
    expect([full.success, full.data.mode, full.data.jpegQuality]).toEqual([true, "full", 80]);
    expect(full.data.path).toMatch(/\.jpe?g$/);
    const doc = await inPage<{ w: number; h: number; dpr: number }>(
      "() => ({ w: document.documentElement.scrollWidth, h: document.documentElement.scrollHeight, dpr: devicePixelRatio })");
    expect(imageSize(full.data.path)).toEqual({ width: doc.w * doc.dpr, height: doc.h * doc.dpr });

    // Taller than the 800px viewport: the element capture still covers all of it.
    const el = (await post(capture, { selector: "#noise" })).json;
    expect([el.success, el.data.mode, el.data.jpegQuality, el.data.pixels]).toEqual([true, "element", 80, { width: 1800, height: 6000 }]);
    expect(imageSize(el.data.path)).toEqual({ width: 1800, height: 6000 });
    expect(el.data.prompt).toContain("-> MATCH.");

    const both = (await post(capture, { selector: "#noise", full: true })).json;
    expect([both.success, both.code]).toEqual([false, "invalid-args"]);
  }, 120_000);
});
