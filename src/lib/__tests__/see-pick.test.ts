import { afterEach, describe, expect, it } from "bun:test";
import { Window } from "happy-dom";
import { named } from "./named-cases";
import {
  countMatches,
  evalInPage,
  isStableId,
  NODE_FLAG_STABLE_ID,
  NODE_FLAG_TESTID,
  pageScript,
  isShadowSelector,
  shadowParts,
  shadowResolve,
  shadowScript,
  resolveShadow,
  rectsScript,
  abortableRunner,
  CDP_ABORTED,
  pickCapture,
  pickElement,
  pickerPage,
  rankElements,
  parseTabList,
  focusedTabIndex,
  tabPinMismatch,
  tabSwitchError,
  listTabs,
  selectTab,
  focusedTabUrl,
  type CdpRunner,
  type PickNode,
  type SeeRunner, isCdpTimeoutText, DAEMON_RECOVERING_NOTE } from "../see-pick";

type Rect = [number, number, number, number];

// happy-dom windows share Element.prototype: put the real layout stub back so it never leaks into other test files.
const realRect = new Window().Element.prototype.getBoundingClientRect;
afterEach(() => {
  new Window().Element.prototype.getBoundingClientRect = realRect;
});

/**
 * A page whose layout is given per element (data-r="x,y,w,h", viewport CSS px)
 * since happy-dom has no layout engine. `top` decides elementFromPoint.
 */
function page(body: string, opts: { scroll?: { x: number; y: number }; top?: (x: number, y: number) => Element | null } = {}) {
  const win = new Window({ width: 1000, height: 800 });
  const doc = win.document;
  doc.write(`<!doctype html><html><head><title>t</title><style>p{}</style></head><body data-r="0,0,1000,3000">${body}<script>1</script></body></html>`);
  doc.documentElement.setAttribute("data-r", "0,0,1000,3000");
  const scroll = opts.scroll ?? { x: 0, y: 0 };
  Object.defineProperty(win, "scrollX", { value: scroll.x, configurable: true });
  Object.defineProperty(win, "scrollY", { value: scroll.y, configurable: true });
  Object.defineProperty(win, "devicePixelRatio", { value: 2, configurable: true });
  (win as any).Element.prototype.getBoundingClientRect = function (this: Element) {
    const [x, y, w, h] = (this.getAttribute("data-r") ?? "0,0,0,0").split(",").map(Number) as Rect;
    return { left: x, top: y, width: w, height: h, x, y, right: x + w, bottom: y + h, toJSON() {} } as any;
  };
  (doc as unknown as { elementFromPoint: (x: number, y: number) => Element | null }).elementFromPoint = opts.top ?? (() => null);
  return { win: win as unknown as globalThis.Window, doc: doc as unknown as Document };
}

const run = (win: globalThis.Window, request: Parameters<typeof pageScript>[0]) => pickerPage(win, isStableId, request) as any;

describe("isStableId", () => {
  it("keeps hand-written ids and rejects generated ones", async () => {
    await named("keeps hand-written ids", async () => {
      for (const id of ["composer", "send-btn", "top", "main_nav", "h1", "step2", "jump-latest"]) expect([id, isStableId(id)]).toEqual([id, true]);
    });
    await named("rejects generated ids (React useId, library prefixes, hashes, uuids, long numbers)", async () => {
      for (const id of [":r1:", "«r1»", ":R2a:", "ember123", "radix-:r3:-content", "headlessui-menu-button-4", "mui-42", "react-select-2-input", "a3f9c2e1d4", "123e4567-e89b-12d3-a456-426614174000", "item-12345", "x7k2p9", "", "two words"]) {
        expect([id, isStableId(id)]).toEqual([id, false]);
      }
    });
  });
});

describe("dump (pick-capture rows)", () => {
  const body = `
    <main id="transcript" data-r="0,64,1000,1700">
      <article data-r="40,100,900,130"><p data-r="56,140,800,24">text <code data-r="600,140,80,24">bun</code></p></article>
    </main>
    <div id="toast" data-r="560,130,300,72"><span data-r="576,150,250,20">Copied</span></div>`;

  it("S10: marks a background (hidden) page with hidden: true, and a visible one with nothing", () => {
    const { win } = page(body);
    const state = (v: string) => Object.defineProperty(win.document, "visibilityState", { value: v, configurable: true });
    state("visible");
    expect(Object.hasOwn(run(win, { op: "dump" }), "hidden")).toBe(false);
    state("hidden");
    expect(run(win, { op: "dump" }).hidden).toBe(true);
  });

  it("rows are in DOM order, in document px, with the true DOM parent", async () => {
    await named("returns meta plus [i,x,y,w,h,parent,tag] rows in DOM order, in document px, skipping head/script", async () => {
      const { win } = page(body, { scroll: { x: 0, y: 1200 } });
      const dump = run(win, { op: "dump" });
      expect(dump.dpr).toBe(2);
      expect(dump.scroll).toEqual({ x: 0, y: 1200 });
      expect(dump.viewport).toEqual({ w: 1000, h: 800 });
      expect(Object.keys(dump.doc)).toEqual(["w", "h"]);
      // html, body, main, article, p, code, div#toast, span: head/title/style/script are skipped.
      expect(dump.nodes.map((n: PickNode) => n.slice(0, 7))).toEqual([
        [0, 0, 1200, 1000, 3000, -1, "html"],
        [1, 0, 1200, 1000, 3000, 0, "body"],
        [2, 0, 1264, 1000, 1700, 1, "main"],
        [3, 40, 1300, 900, 130, 2, "article"],
        [4, 56, 1340, 800, 24, 3, "p"],
        [5, 600, 1340, 80, 24, 4, "code"],
        [6, 560, 1330, 300, 72, 1, "div"],
        [7, 576, 1350, 250, 20, 6, "span"],
      ]);
    });
    await named("F2: the parent column is true DOM ancestry, not rect containment", async () => {
      const { win } = page(body);
      const nodes: PickNode[] = run(win, { op: "dump" }).nodes;
      const span = nodes[7]!;
      const p = nodes[4]!;
      // By area the toast text sits inside the article <p>; its DOM parent is #toast.
      const inside = (a: PickNode, b: PickNode) => a[1] >= b[1] && a[2] >= b[2] && a[1] + a[3] <= b[1] + b[3] && a[2] + a[4] <= b[2] + b[4];
      expect(inside(span, nodes[3]!)).toBe(true);
      expect(span[5]).toBe(6);
      expect(p[5]).toBe(3);
      // Every parent comes before its child, so a client can walk up without a lookup.
      for (const n of nodes) expect(n[5]).toBeLessThan(n[0]);
    });
  });

  it("role, name and flags columns (§3c)", async () => {
    await named("role, name and flags columns (§3c): approximate role, 40-char name, presence-only flags", async () => {
      const { win } = page(`
        <nav aria-label="Primary"><a href="#a">Home</a><a>No href</a></nav>
        <h2 id="title">Release notes</h2>
        <section aria-label="Notes"><p>${"word ".repeat(30)}</p></section><section>plain</section>
        <input placeholder="Search" type="search"><input type="checkbox"><input type="submit" value="Go"><input type="email"><input type="date">
        <select><option>One</option></select><textarea aria-label="Message"></textarea>
        <button data-testid="send" id=":r1:">  Send\n  now </button><div role="tab button">Tab</div><summary>More</summary>
        <header>Top</header><footer>End</footer><aside>Side</aside><main>Body</main><form>F</form><div data-testid="">empty testid</div>`);
      const rows: PickNode[] = run(win, { op: "dump" }).nodes;
      // Row i is the i-th element in DOM order, once head and its contents are skipped.
      const order = Array.from(win.document.querySelectorAll("*")).filter((e) => !e.closest("head"));
      // slice(7, 10): role, name, flags (index 10 is the shadow-root column, -1 on a page without roots).
      const at = (selector: string) => rows[order.indexOf(win.document.querySelector(selector)!)]!.slice(7, 10);
      expect(at("nav")).toEqual(["navigation", "Primary", 0]);
      expect(at("a[href]")).toEqual(["link", "Home", 0]);
      expect(at("nav a:not([href])")).toEqual(["a", "No href", 0]);
      expect(at("h2")).toEqual(["heading", "Release notes", NODE_FLAG_STABLE_ID]);
      expect(at("section[aria-label]")).toEqual(["region", "Notes", 0]);
      expect(at("section:not([aria-label])")).toEqual(["section", "plain", 0]);
      expect(at("section p")[1]).toBe("word ".repeat(8).trim());
      expect(at("input[type=search]")).toEqual(["searchbox", "Search", 0]);
      expect(at("input[type=checkbox]")[0]).toBe("checkbox");
      expect(at("input[type=submit]")[0]).toBe("button");
      expect(at("input[type=email]")[0]).toBe("textbox");
      expect(at("input[type=date]")[0]).toBe("input");
      expect(at("select")[0]).toBe("combobox");
      expect(at("textarea")).toEqual(["textbox", "Message", 0]);
      // Generated id (:r1:) does not set the stable-id bit; whitespace collapses.
      expect(at("button")).toEqual(["button", "Send now", NODE_FLAG_TESTID]);
      expect(at("[role]")[0]).toBe("tab");
      expect(at("summary")[0]).toBe("button");
      expect(["header", "footer", "aside", "main", "form"].map((t) => at(t)[0])).toEqual(["banner", "contentinfo", "complementary", "main", "form"]);
      expect(at("div[data-testid]")[2]).toBe(0);
    });
    await named("names skip <style>/<script> text, so <html> and <body> read as visible text", async () => {
      const { win } = page(`<style>.x{color:red}</style><p>Hello</p><script>var secret = 1;</script> world`);
      const rows: PickNode[] = run(win, { op: "dump" }).nodes;
      expect(rows[0]![8]).toBe("Hello world");
      expect(rows[1]![8]).toBe("Hello world");
    });
    await named("the in-page flag bits match the exported constants", async () => {
      const { win } = page(`<div data-testid="a" id="stable-box">x</div>`);
      const row = (run(win, { op: "dump" }).nodes as PickNode[]).find((n) => n[6] === "div")!;
      expect(row[9]).toBe(NODE_FLAG_TESTID | NODE_FLAG_STABLE_ID);
      expect([NODE_FLAG_TESTID, NODE_FLAG_STABLE_ID]).toEqual([1, 2]);
    });
  });

  it("scroll op returns the current scroll and viewport, no nodes", () => {
    const { win } = page(body, { scroll: { x: 5, y: 1150 } });
    expect(run(win, { op: "scroll" })).toEqual({ x: 5, y: 1150, viewport: { w: 1000, h: 800 } });
  });
});

describe("shadow DOM (§3f)", () => {
  const body = `
    <div id="host" data-r="0,100,400,200"><p id="light" data-r="0,100,100,20">light</p></div>
    <div id="closed" data-r="0,400,400,100"></div>`;

  function shadowPage() {
    const view = page(body);
    const host = view.doc.getElementById("host")!;
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = `<button id="inner-btn" data-r="10,120,120,40">Inner</button><span id="deep" data-r="10,170,60,20"><em id="leaf" data-r="15,175,20,10">x</em></span>`;
    const nestedHost = view.doc.createElement("div");
    nestedHost.id = "nested-host";
    nestedHost.setAttribute("data-r", "10,200,200,60");
    root.appendChild(nestedHost);
    const nested = nestedHost.attachShadow({ mode: "open" });
    nested.innerHTML = `<a id="nested-link" data-r="20,210,80,30">deep</a>`;
    view.doc.getElementById("closed")!.attachShadow({ mode: "closed" }).innerHTML = `<b>hidden</b>`;
    return view;
  }

  it("the dump walks the composed tree: shadow children follow their host, with the host as parent and the root index", () => {
    const view = shadowPage();
    const rows: PickNode[] = run(view.win, { op: "dump" }).nodes;
    const byTag = (tag: string) => rows.filter((n) => n[6] === tag);
    const btn = rows.find((n) => n[6] === "button")!;
    const leaf = rows.find((n) => n[6] === "em")!;
    const nestedLink = rows.find((n) => n[6] === "a")!;
    // The host is whatever row is the button's parent.
    const hostRow = rows.find((n) => n[0] === btn[5])!;
    // The shadow root is its own tree index (>= 0; -1 is the document), and the
    // host is the parent of its top-level children.
    expect(btn[10]).toBeGreaterThanOrEqual(0);
    expect(btn[5]).toBe(hostRow[0]);
    expect(leaf[10]).toBe(btn[10]);
    expect(nestedLink[10]).toBeGreaterThan(btn[10]);
    // Closed roots are never entered: no <b> row.
    expect(byTag("b")).toHaveLength(0);
    // Light DOM still there, with root -1.
    expect(rows.find((n) => n[6] === "p")![10]).toBe(-1);
    // A page without shadow roots gains only the constant column.
    const plain: PickNode[] = run(page(`<div data-r="0,0,10,10"></div>`).win, { op: "dump" }).nodes;
    expect(plain.every((n) => n[10] === -1)).toBe(true);
  });

  it("a lookup through a shadow root names the scan's row too", () => {
    const view = shadowPage();
    const dump = run(view.win, { op: "dump" });
    const row = (dump.nodes as PickNode[]).find((n) => n[6] === "button")!;
    const out = new Function("window", `return (${shadowScript("#host >>> #inner-btn", 50)})()`)(view.win);
    expect(out.first).toEqual({ scan: dump.scanId, i: row[0] });
  });

  it("an element in a shadow root is ranked in its own root, and shows its host path", async () => {
    await named("per-root rank: an element in a shadow root is ranked against its own root, not the document", async () => {
      const view = shadowPage();
      const rows: PickNode[] = run(view.win, { op: "dump" }).nodes;
      const btnI = rows.find((n) => n[6] === "button")![0];
      // #inner-btn is unique inside the shadow root; the document cannot see it at all.
      expect(view.doc.querySelector("#inner-btn")).toBeNull();
      const out = run(view.win, { op: "pick", i: btnI });
      expect([out.selector, out.kind, out.matchCount]).toEqual(["#inner-btn", "id", 1]);
      expect(out.shadowSelector).toBe("#host >>> #inner-btn");
    });
    await named("nested roots chain their hosts in the display selector", async () => {
      const view = shadowPage();
      const rows: PickNode[] = run(view.win, { op: "dump" }).nodes;
      const linkI = rows.find((n) => n[6] === "a")![0];
      const out = run(view.win, { op: "pick", i: linkI });
      expect(out.shadowSelector).toBe("#host >>> #nested-host >>> #nested-link");
    });
    await named("rank batch marks shadow rows with their display path", async () => {
      const view = shadowPage();
      const rows: PickNode[] = run(view.win, { op: "dump" }).nodes;
      const btnI = rows.find((n) => n[6] === "button")![0];
      const pI = rows.find((n) => n[6] === "p")![0];
      const out = run(view.win, { op: "rank", is: [btnI, pI] });
      expect(out[0].shadowSelector).toBe("#host >>> #inner-btn");
      expect(out[1].shadowSelector).toBeUndefined();
    });
  });

  it("the hit-test enters open roots and stops at a closed one", async () => {
    await named("the hit-test recurses into open roots with the same coordinates", async () => {
      const view = shadowPage();
      const inner = view.doc.getElementById("host")!.shadowRoot!.getElementById("inner-btn")!;
      const seen: number[][] = [];
      view.doc.elementFromPoint = (x, y) => {
        seen.push([x, y]);
        // The document only ever sees the host; the root sees the button.
        return view.doc.getElementById("host");
      };
      const hostRoot = view.doc.getElementById("host")!.shadowRoot!;
      (hostRoot as unknown as { elementFromPoint: (x: number, y: number) => Element | null }).elementFromPoint = () => inner;
      const out = run(view.win, { op: "pick", x: 50, y: 150 });
      expect(out.tag).toBe("button");
      expect(out.i).toBe(run(view.win, { op: "dump" }).nodes.find((n: PickNode) => n[6] === "button")![0]);
      expect(seen).toEqual([[50, 150]]);
    });
    await named("a closed root stops the recursion at its host (out of scope, honest host)", async () => {
      const view = shadowPage();
      const closedHost = view.doc.getElementById("closed")!;
      view.doc.elementFromPoint = () => closedHost;
      const out = run(view.win, { op: "pick", x: 10, y: 410 });
      expect(out.tag).toBe("div");
      expect(out.shadowHost).toBeUndefined(); // closed roots read null, so they are never flagged
    });
  });

  it("shadow parts split on the separator and only a >>> selector is a shadow selector", () => {
    expect(shadowParts("#host >>> #inner >>> a")).toEqual(["#host", "#inner", "a"]);
    expect(isShadowSelector("#host >>> #inner")).toBe(true);
    expect(isShadowSelector("#host > #inner")).toBe(false);
  });
});

describe(">>> resolver (§3f.9.2 parser grammar)", () => {
  function resolverPage() {
    const view = page(`<div id="host" data-r="0,0,10,10"></div><div id="closed" data-r="0,20,10,10"></div><div id="plain" data-r="0,40,10,10"></div><two id="twins"></two><two></two>`);
    view.doc.getElementById("host")!.attachShadow({ mode: "open" }).innerHTML = `<button class="a">one</button><button class="a">two</button><span id="inner"></span>`;
    view.doc.getElementById("closed")!.attachShadow({ mode: "closed" }).innerHTML = `<b>x</b>`;
    return view;
  }
  const resolve = (view: ReturnType<typeof resolverPage>, sel: string) => shadowResolve(view.win, sel);

  it("returns the last segment's count in its root", () => {
    const view = resolverPage();
    expect(resolve(view, "#host >>> button.a")).toEqual({ ok: true, count: 2, tag: "button" });
    // A plain CSS path still resolves through the document (one root, no separator).
    expect(resolve(view, "two")).toEqual({ ok: true, count: 2, tag: "two" });
    expect(resolve(view, "#host >>> #inner")).toEqual({ ok: true, count: 1, tag: "span" });
  });

  it("a >>> path that cannot be resolved says why, and never falls back to the host", async () => {
    await named("empty segment: trailing and leading separators", async () => {
      const view = resolverPage();
      for (const sel of ["#host >>>", ">>> #inner"]) {
        expect(resolve(view, sel)).toEqual({ ok: false, code: "invalid-selector", error: `Invalid selector "${sel}": empty segment in a >>> path.` });
      }
      // 'a >>>> b' splits on '>>>' into ['a', '> b'], so the second segment is invalid CSS
      // and is named with its position, not reported as an empty segment.
      const doubled = resolve(view, "#host >>>> #inner");
      expect(doubled.ok).toBe(false);
      if (!doubled.ok) expect([doubled.code, doubled.error.startsWith('Invalid selector "#host >>>> #inner": ')]).toEqual(["invalid-selector", true]);
    });
    await named("segment is not valid CSS, named with its 1-based position", async () => {
      const view = resolverPage();
      const out = resolve(view, "#host >>> div[");
      expect(out.ok).toBe(false);
      if (out.ok) return;
      expect(out.code).toBe("invalid-selector");
      expect(out.error).toStartWith('Invalid selector "#host >>> div[": ');
      expect(out.error).toEndWith("(segment 2).");
      expect(out.error).toContain("is not a valid selector");
    });
    await named("host missing, ambiguous, and no accessible root are each honest, never the host", async () => {
      const view = resolverPage();
      expect(resolve(view, "#nope >>> span")).toEqual({ ok: false, code: "not-found", error: 'No element matches "#nope": shadow host not found.' });
      expect(resolve(view, "two >>> span")).toEqual({ ok: false, code: "invalid-selector", error: 'Shadow host "two" matches 2 elements; use a more specific host selector.' });
      // One message covers a closed root and an absent root (§3f.9.2, WANDA): in the
      // DOM both read shadowRoot === null, and the host is never what gets captured.
      expect(resolve(view, "#closed >>> b")).toEqual({
        ok: false,
        code: "not-found",
        error: '"#closed" has no accessible shadow root (it is closed or absent), so the >>> path cannot resolve.',
      });
      expect(resolve(view, "#plain >>> span")).toEqual({
        ok: false,
        code: "not-found",
        error: '"#plain" has no accessible shadow root (it is closed or absent), so the >>> path cannot resolve.',
      });
    });
  });

  it("shadowScript is a self-contained function expression around the resolver", () => {
    const view = resolverPage();
    const evaluate = (sel: string) => new Function("window", `return (${shadowScript(sel)})()`)(view.win);
    expect(evaluate("#host >>> button.a")).toEqual(shadowResolve(view.win, "#host >>> button.a"));
    expect(evaluate("#nope >>> b")).toMatchObject({ ok: false, code: "not-found" });
  });

  it("rects come only with a rectsCap, capped, for the last segment", async () => {
    await named("no rectsCap -> no rects key at all, so the count route's shape is unchanged", async () => {
      const view = resolverPage();
      const out = resolve(view, "#host >>> button.a");
      expect(out.ok).toBe(true);
      expect("rects" in out).toBe(false);
    });
    await named("rectsCap collects the LAST segment's rects in DOM order, in document px, capped", async () => {
      const view = resolverPage();
      // The resolver page's buttons carry data-r; scroll shifts them into doc px.
      Object.defineProperty(view.win, "scrollY", { value: 100, configurable: true });
      const out = shadowResolve(view.win, "#host >>> button.a", 50);
      expect(out).toMatchObject({ ok: true, tag: "button" });
      if (!out.ok) return;
      // Both inner buttons, never the host's rect, and the scroll added (happy-dom's
      // stubbed getBoundingClientRect yields 0×0 here, so only the shape is pinned).
      expect(out.rects).toHaveLength(2);
      expect(out.rects![0]).toMatchObject({ x: expect.any(Number), y: expect.any(Number), w: expect.any(Number), h: expect.any(Number) });
      // Capped at the count that fits, whole count still reported.
      const capped = shadowResolve(view.win, "#host >>> button.a", 1);
      expect(capped).toMatchObject({ ok: true, count: 2 });
      if (!capped.ok) return;
      expect(capped.rects).toHaveLength(1);
    });
  });

  it("a lookup names the scan's row of the first match, whatever became of its place", () => {
    const { win, doc } = page('<p data-r="0,0,1453,200">one</p><p id="band" data-r="0,10000,1453,200">Band 50 at 10000px</p>');
    const lookup = (sel: string) => new Function("window", `return (${rectsScript(sel)})()`)(win);
    const band = doc.querySelector("#band")!;
    expect("first" in lookup("#band")).toBe(false); // no scan yet
    const dump = run(win, { op: "dump" });
    const row = (dump.nodes as PickNode[]).find((n) => n[8] === "Band 50 at 10000px")!;
    // WANDA's case: the page is narrower now than when it was scanned.
    band.setAttribute("data-r", "0,10000,1280,200");
    expect(lookup("#band")).toEqual({ count: 1, rects: [{ x: 0, y: 10000, w: 1280, h: 200 }], first: { scan: dump.scanId, i: row[0] } });
    // An element put in later takes the old one's place, not its row.
    doc.querySelector("p")!.insertAdjacentHTML("afterend", '<p id="late" data-r="0,10000,1453,200">Band 50 at 10000px</p>');
    expect(lookup("#late").first).toEqual({ scan: dump.scanId, i: null });
    expect(lookup("#band").first.i).toBe(row[0]);
    // The same element with other text, as a list that uses its rows again: not what was scanned.
    band.textContent = "Band 51";
    expect(lookup("#band").first.i).toBeNull();
    // A newer scan answers for itself.
    const next = run(win, { op: "dump" });
    expect(next.scanId).not.toBe(dump.scanId);
    expect(lookup("#band").first).toMatchObject({ scan: next.scanId, i: expect.any(Number) });
    expect("first" in lookup("#none")).toBe(false);
  });

  it("rectsScript resolves plain CSS in the document with the same cap", () => {
    const view = resolverPage();
    const evaluate = (sel: string, cap?: number) => new Function("window", `return (${rectsScript(sel, cap)})()`)(view.win);
    // 'two' matches the two <two> elements (never a >>> path).
    const out = evaluate("two", 50);
    expect(out).toMatchObject({ count: 2 });
    expect(out.rects).toHaveLength(2);
    expect(evaluate("two", 1).rects).toHaveLength(1);
    // A CSS SyntaxError is reported, never a silent zero.
    expect(evaluate("div[")).toMatchObject({ error: expect.any(String) });
  });
});

describe("pick: ranker", () => {
  const body = `
    <form data-testid="composer" data-r="0,600,1000,200">
      <button data-testid="send" data-r="800,640,180,50"><span data-r="820,650,100,30">Send</span></button>
      <button id="composer" data-r="20,640,100,50">Attach</button>
      <button id=":r1:" data-r="140,640,100,50">Gen</button>
    </form>
    <nav id="radix-:r5:" data-r="0,0,1000,40"><a data-r="0,0,100,40">A</a><a data-r="100,0,100,40">B</a></nav>
    <ul data-testid="dup" data-r="0,100,10,10"></ul><ul data-testid="dup" data-r="0,120,10,10"><li data-r="0,120,10,10">x</li></ul>`;
  // Dump order: html, body, then body's descendants (the trailing <script> is skipped).
  const pickTag = (win: globalThis.Window, doc: Document, el: Element) =>
    run(win, { op: "pick", i: [doc.documentElement, doc.body, ...Array.from(doc.body.querySelectorAll("*"))].indexOf(el) });

  it("rank batch (§3c): the same selectors as single picks, in request order, with no verify and a miss for unknown rows", () => {
    let probes = 0;
    const { win, doc } = page(body, { top: () => (probes++, null) });
    const order = [doc.documentElement, doc.body, ...Array.from(doc.body.querySelectorAll("*"))];
    const is = ['[data-testid="send"]', "#composer", 'nav a:nth-of-type(2)', '[id=":r1:"]'].map((sel) => order.indexOf(doc.querySelector(sel)!));
    const rows = run(win, { op: "rank", is: [...is, 9999] });
    const single = is.map((i) => {
      const { selector, kind, matchCount, tag } = run(win, { op: "pick", i });
      return { i, tag, selector, kind, matchCount };
    });
    expect(rows).toEqual([...single, { i: 9999, miss: true }]);
    expect(rows.map((r: { kind: string }) => r.kind)).toEqual(["testid", "id", "structural", "structural", undefined]);
    expect(probes).toBe(0);
  });

  it("a unique testid wins, then a stable id, then the structural path", async () => {
    await named("data-testid first", async () => {
      const { win, doc } = page(body);
      const out = pickTag(win, doc, doc.querySelector('[data-testid="send"]')!);
      expect([out.selector, out.kind, out.matchCount, out.tag]).toEqual(['[data-testid="send"]', "testid", 1, "button"]);
    });
    await named("stable #id next", async () => {
      const { win, doc } = page(body);
      const out = pickTag(win, doc, doc.getElementById("composer")!);
      expect([out.selector, out.kind, out.matchCount]).toEqual(["#composer", "id", 1]);
    });
    await named("a generated id is rejected: structural nth-of-type anchored at the nearest stable ancestor", async () => {
      const { win, doc } = page(body);
      const out = pickTag(win, doc, doc.getElementById(":r1:")!);
      expect([out.selector, out.kind, out.matchCount]).toEqual(['[data-testid="composer"] > button:nth-of-type(3)', "structural", 1]);
      expect(doc.querySelectorAll(out.selector)[0]).toBe(doc.getElementById(":r1:"));
    });
    await named("structural under a generated-id ancestor walks up to body; single-of-type steps get no nth", async () => {
      const { win, doc } = page(body);
      const a = doc.querySelectorAll("nav a")[1]!;
      const out = pickTag(win, doc, a);
      expect([out.selector, out.kind]).toEqual(["body > nav > a:nth-of-type(2)", "structural"]);
      const span = pickTag(win, doc, doc.querySelector('[data-testid="send"] span')!);
      expect(span.selector).toBe('[data-testid="send"] > span');
    });
    await named("a duplicated data-testid is not unique, so structural wins over it", async () => {
      const { win, doc } = page(body);
      const li = pickTag(win, doc, doc.querySelector("li")!);
      expect([li.selector, li.kind]).toEqual(["body > ul:nth-of-type(2) > li", "structural"]);
      const ul = pickTag(win, doc, doc.querySelectorAll("ul")[1]!);
      expect([ul.selector, ul.kind]).toEqual(["body > ul:nth-of-type(2)", "structural"]);
    });
  });

  it("OQ-26: a form or link pick reports its request, anything else none", async () => {
    await named("OQ-26: picked element inside a form reports the form method + action target (default GET)", async () => {
      const { win, doc } = page(`
        <form id="f1" action="https://example.com/submit?x=1" method="post" data-r="0,600,400,200">
          <button id="pay" type="submit" data-r="10,610,80,30">Pay</button>
        </form>
        <form id="f2" action="/search?q=hi" data-r="0,900,400,100"><input id="q" data-r="10,910,80,30" /></form>`);
      const post = pickTag(win, doc, doc.getElementById("pay")!);
      expect(post.pageRequest.method).toBe("POST");
      expect(post.pageRequest.target).toContain("/submit?x=1");
      // method omitted => HTML default GET
      const get = pickTag(win, doc, doc.getElementById("q")!);
      expect(get.pageRequest.method).toBe("GET");
      expect(get.pageRequest.target).toContain("/search?q=hi");
    });
    await named("OQ-26: picked anchor reports GET + href; non-link/non-form yields no pageRequest (never guessed)", async () => {
      const { win, doc } = page(`
        <a id="doc" href="https://example.com/docs?tab=api" data-r="0,600,100,30">Docs</a>
        <div id="plain" data-r="0,700,100,30">just a div</div>`);
      const a = pickTag(win, doc, doc.getElementById("doc")!);
      expect(a.pageRequest).toEqual({ method: "GET", target: "https://example.com/docs?tab=api" });
      const div = pickTag(win, doc, doc.getElementById("plain")!);
      expect(div.pageRequest).toBeUndefined();
    });
  });

  it("a selector that matches several elements is never sent", async () => {
    await named("ambiguous only when no unique selector exists: the structural path, with the best candidate's real matchCount", async () => {
      // In light DOM a structural path is always unique, so this is the fallback
      // for documents where querySelectorAll cannot single the element out.
      const { win, doc } = page(body);
      const send = doc.querySelector('[data-testid="send"]')!;
      const twin = doc.createElement("button");
      doc.querySelectorAll = (() => [send, twin]) as never;
      const out = pickTag(win, doc, send);
      // The selector sent is the structural path, never the shared testid: a
      // shared testid measures every match (the whole-page capture bug). The
      // testid only feeds the count hint on the card.
      expect([out.selector, out.kind, out.matchCount]).toEqual(["body > form > button:nth-of-type(1)", "ambiguous", 2]);
    });
    await named("a testid shared by several siblings ranks as the structural path, and the capture body resolves that path", async () => {
      const { win, doc } = page(body);
      // Two <ul data-testid="dup">: the second one's testid is not unique.
      const second = doc.querySelectorAll('[data-testid="dup"]')[1]!;
      const out = pickTag(win, doc, second);
      expect([out.selector, out.kind]).toEqual(["body > ul:nth-of-type(2)", "structural"]);
      expect(out.matchCount).toBe(1);
      // The capture body measures with the selector it was sent: the path is the
      // second <ul> alone, where the shared testid would have been both.
      const rects = (sel: string) => new Function("window", `return (${rectsScript(sel)})()`)(win) as { count: number; rects: unknown[] };
      expect(rects('[data-testid="dup"]')).toMatchObject({ count: 2 });
      expect(rects(out.selector)).toMatchObject({ count: 1 });
      expect(rects(out.selector).rects).toHaveLength(1);
      // A shared testid that nothing can pin: even then the selector is the path,
      // never the shared testid (here every query "matches" everything).
      const shared = doc.querySelector("form button")!;
      shared.setAttribute("data-testid", "same");
      const els = [doc.documentElement, doc.body, ...Array.from(doc.body.querySelectorAll("*"))];
      doc.querySelectorAll = (() => els) as never;
      const ambiguous = pickTag(win, doc, shared);
      expect(ambiguous.kind).toBe("ambiguous");
      expect(ambiguous.selector).not.toContain("data-testid");
      expect(ambiguous.selector).toBe("body > form > button:nth-of-type(1)");
    });
  });

  it("a point resolves into open shadow content, and is a miss outside the dump", async () => {
    await named("a point resolving into open shadow content picks the inner element (§3f), not a miss", async () => {
      const { win, doc } = page(body);
      const inner = doc.createElement("a");
      const host = doc.createElement("div");
      doc.body.appendChild(host);
      host.attachShadow({ mode: "open" }).appendChild(inner);
      doc.elementFromPoint = () => inner;
      const out = run(win, { op: "pick", x: 1, y: 1 });
      expect(out.tag).toBe("a");
      expect(out.shadowSelector).toBe("body > div >>> a");
      expect(out.shadowHost).toBeUndefined();
    });
    await named("a point resolving outside the dump is still a miss", async () => {
      const { win, doc } = page(body);
      doc.elementFromPoint = () => doc.createElement("section");
      expect(run(win, { op: "pick", x: 1, y: 1 })).toEqual({ miss: true });
    });
  });
});

describe("pick: elementFromPoint verify (V3 / V3a)", () => {
  const body = `
    <article data-r="40,100,900,130"><p data-r="56,140,800,24">text <code id="code" data-r="600,140,80,24">bun</code></p></article>
    <div id="toast" data-r="560,130,300,72"><span data-r="576,150,250,20">Copied</span></div>`;
  // DOM order: 0 html, 1 body, 2 article, 3 p, 4 code, 5 div#toast, 6 span
  const CODE = 4;

  it("the element on top at the point is the pick (V3 / V3a)", async () => {
    await named("the element on top at the point is the pick: verified, not adjusted", async () => {
      const view = page(body, { top: (x, y) => (x === 610 && y === 145 ? view.doc.getElementById("code") : null) });
      const out = run(view.win, { op: "pick", i: CODE, x: 610, y: 145 });
      expect([out.i, out.selector, out.verified, out.adjusted]).toEqual([CODE, "#code", true, false]);
      expect(out.rect).toEqual({ x: 600, y: 140, w: 80, h: 24 });
    });
    await named("a covered element is swapped for the one actually on top (V3a)", async () => {
      const view = page(body, { top: () => view.doc.querySelector("#toast span") });
      const out = run(view.win, { op: "pick", i: CODE, x: 610, y: 155 });
      expect([out.i, out.selector, out.tag, out.verified, out.adjusted]).toEqual([6, "#toast > span", "span", true, true]);
    });
    await named("walking up to a parent on purpose is kept: the parent contains what is on top", async () => {
      const view = page(body, { top: () => view.doc.getElementById("code") });
      const out = run(view.win, { op: "pick", i: 3, x: 610, y: 145 });
      expect([out.i, out.verified, out.adjusted]).toEqual([3, true, false]);
    });
    await named("uses viewport coordinates: document y minus scroll", async () => {
      const seen: number[][] = [];
      const view = page(body, { scroll: { x: 0, y: 1000 }, top: (x, y) => (seen.push([x, y]), view.doc.getElementById("code")) });
      run(view.win, { op: "pick", i: CODE, x: 610, y: 1145 });
      expect(seen).toEqual([[610, 145]]);
    });
    await named("G5: an iframe on top is itself a dumped element, so the click picks the iframe, not a miss", async () => {
      const view = page(`${body}<iframe class="preview" data-r="24,300,600,52"></iframe>`, { top: () => view.doc.querySelector("iframe") });
      const out = run(view.win, { op: "pick", i: CODE, x: 30, y: 310 });
      expect([out.tag, out.selector, out.kind, out.verified, out.adjusted]).toEqual(["iframe", "body > iframe", "structural", true, true]);
    });
  });

  it("without a point inside the viewport the pick is unverified and never adjusted", async () => {
    await named("no point (Parent/Child step) or a point outside the viewport (full capture): unverified, never adjusted", async () => {
      let calls = 0;
      const view = page(body, { top: () => (calls++, view.doc.querySelector("#toast span")) });
      expect([run(view.win, { op: "pick", i: CODE }).verified, run(view.win, { op: "pick", i: CODE }).adjusted]).toEqual([false, false]);
      const far = run(view.win, { op: "pick", i: CODE, x: 610, y: 2500 });
      expect([far.i, far.verified, far.adjusted]).toEqual([CODE, false, false]);
      expect(calls).toBe(0);
    });
    await named("full mode: a point past any viewport edge is returned unverified without probing elementFromPoint", async () => {
      // Viewport 1000x800 scrolled to (100, 1000): visible doc x in [100, 1100), y in [1000, 1800).
      const probes: number[][] = [];
      const view = page(body, { scroll: { x: 100, y: 1000 }, top: (x, y) => (probes.push([x, y]), view.doc.querySelector("#toast span")) });
      for (const [x, y] of [[99, 1400], [500, 999], [1100, 1400], [500, 1800]]) {
        const out = run(view.win, { op: "pick", i: CODE, x, y });
        expect([x, y, out.i, out.selector, out.verified, out.adjusted]).toEqual([x, y, CODE, "#code", false, false]);
      }
      expect(probes).toEqual([]);
      // The first and last in-view points do probe, in viewport coordinates.
      run(view.win, { op: "pick", i: CODE, x: 100, y: 1000 });
      run(view.win, { op: "pick", i: CODE, x: 1099, y: 1799 });
      expect(probes).toEqual([[0, 0], [999, 799]]);
    });
  });

  it("keep (§3c list picks): the row stays the pick, verified only when on top", async () => {
    await named("keep (§3c list picks, verify-only): a covered row stays the pick, unverified and never adjusted", async () => {
      const view = page(body, { top: () => view.doc.querySelector("#toast span") });
      const out = run(view.win, { op: "pick", i: CODE, x: 610, y: 155, keep: true });
      expect([out.i, out.selector, out.tag, out.verified, out.adjusted]).toEqual([CODE, "#code", "code", false, false]);
    });
    await named("keep: verified when the row is on top, or contains what is on top", async () => {
      const view = page(body, { top: () => view.doc.getElementById("code") });
      const self = run(view.win, { op: "pick", i: CODE, x: 610, y: 145, keep: true });
      const parent = run(view.win, { op: "pick", i: 3, x: 610, y: 145, keep: true });
      expect([self.i, self.verified, self.adjusted, parent.i, parent.verified, parent.adjusted]).toEqual([CODE, true, false, 3, true, false]);
    });
    await named("keep: an off-view row or an empty point is unverified without probing; an unknown row is a miss, never the element on top", async () => {
      let probes = 0;
      const view = page(body, { top: () => (probes++, null) });
      const far = run(view.win, { op: "pick", i: CODE, x: 610, y: 2500, keep: true });
      expect([far.i, far.verified, far.adjusted, probes]).toEqual([CODE, false, false, 0]);
      expect(run(view.win, { op: "pick", i: CODE, x: 610, y: 145, keep: true }).verified).toBe(false);
      const covered = page(body, { top: () => covered.doc.getElementById("code") });
      expect(run(covered.win, { op: "pick", i: 999, x: 610, y: 145, keep: true })).toEqual({ miss: true });
    });
  });

  it("a pick that stops at an open shadow host is flagged shadowHost; closed roots and plain elements are not", () => {
    // No inner element at the point: elementFromPoint returns the host itself,
    // so the recursion has nothing deeper to resolve and the host is the honest pick.
    let topEl: Element | null = null;
    const view = page(`${body}<div id="open-host" data-r="0,400,300,100"></div><div id="closed-host" data-r="0,520,300,100"></div>`, { top: () => topEl });
    const openHost = view.doc.getElementById("open-host")!;
    openHost.attachShadow({ mode: "open" });
    const closedHost = view.doc.getElementById("closed-host")!;
    closedHost.attachShadow({ mode: "closed" });
    topEl = openHost;
    const open = run(view.win, { op: "pick", x: 10, y: 410 });
    expect([open.i, open.verified, open.shadowHost]).toEqual([7, true, true]);
    topEl = closedHost;
    const closed = run(view.win, { op: "pick", x: 10, y: 530 });
    expect([closed.i, closed.verified, "shadowHost" in closed]).toEqual([8, true, false]);
    topEl = view.doc.getElementById("code");
    const plain = run(view.win, { op: "pick", x: 610, y: 145 });
    expect([plain.i, "shadowHost" in plain]).toEqual([CODE, false]);
  });

  it("a point alone picks the element on top; nothing there is a miss (V5)", () => {
    const view = page(body, { top: () => view.doc.getElementById("toast") });
    const out = run(view.win, { op: "pick", x: 600, y: 140 });
    expect([out.selector, out.verified, out.adjusted]).toEqual(["#toast", true, false]);
    const empty = page(body);
    expect(run(empty.win, { op: "pick", x: 1, y: 1 })).toEqual({ miss: true });
    expect(run(empty.win, { op: "pick", i: 999 })).toEqual({ miss: true });
  });
});

describe("pageScript", () => {
  it("is a self-contained function expression, called the way use-cdp-cli eval calls it", () => {
    const view = page(`<button data-testid="send" data-r="1,2,3,4">x</button>`, { top: () => view.doc.querySelector("button") });
    // evaluate_script: fn = eval(`(${script})`); fn(). Only `window` is in scope.
    const evaluate = (req: Parameters<typeof pageScript>[0]) => new Function("window", `return (${pageScript(req)})()`)(view.win);
    expect(evaluate({ op: "dump" })).toEqual({ ...run(view.win, { op: "dump" }), scanId: expect.any(String) });
    expect(evaluate({ op: "pick", x: 2, y: 3 })).toMatchObject({ selector: '[data-testid="send"]', kind: "testid", verified: true });
  });

  it("reports an in-page exception as pageError instead of throwing", () => {
    const view = page("");
    (view.win as any).Element.prototype.getBoundingClientRect = () => {
      throw new Error("layout gone");
    };
    expect(run(view.win, { op: "dump" })).toEqual({ pageError: "Error: layout gone" });
  });
});

// use-cdp-cli output, recorded from v0.1.0 against a throwaway browser.
const evalOut = (value: unknown) => JSON.stringify({ success: true, result: `Script ran on page and returned:\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`` });
const runner = (...outs: (string | Error)[]): CdpRunner & { calls: string[][] } => {
  const calls: string[][] = [];
  const fn = (async (args: string[]) => {
    calls.push(args);
    const next = outs.shift();
    if (next instanceof Error) throw next;
    return { stdout: next ?? "", stderr: "" };
  }) as CdpRunner & { calls: string[][] };
  fn.calls = calls;
  return fn;
};

describe("evalInPage / countMatches (cdp output parsing)", () => {
  it("unwraps eval's fenced JSON value", async () => {
    const r = runner(evalOut({ x: 0, y: 12 }));
    expect(await evalInPage(r, { op: "scroll" })).toEqual({ success: true, value: { x: 0, y: 12 } });
    expect(r.calls[0]![0]).toBe("eval");
    expect(r.calls[0]![1]).toContain('{"op":"scroll"}');
  });

  it("every cdp failure is unreachable with its text verbatim", async () => {
    const cases: [string | Error, string][] = [
      [new Error("ENOENT"), "use-cdp-cli not found on PATH."],
      [JSON.stringify({ success: false, error: "No browser connected. Run use-cdp-cli connect" }), "No browser connected. Run use-cdp-cli connect"],
      [JSON.stringify({ success: true, result: "Error: boom" }), "Error: boom"],
      ["not json", "not json"],
      [evalOut({ pageError: "TypeError: x" }), "TypeError: x"],
    ];
    for (const [out, error] of cases) {
      expect(await evalInPage(runner(out), { op: "dump" })).toEqual({ success: false, error, code: "unreachable" });
    }
  });

  it("get count returns the number; an invalid selector is its own code", async () => {
    const ok = runner(JSON.stringify({ success: true, result: { count: 3, selector: "nav a" } }));
    expect(await countMatches(ok, "nav a")).toEqual({ success: true, value: 3 });
    expect(ok.calls[0]).toEqual(["get", "count", "nav a"]);
    expect(await countMatches(runner(JSON.stringify({ success: true, result: { count: 0, selector: "#nope" } })), "#nope")).toEqual({ success: true, value: 0 });
    const invalid = JSON.stringify({
      success: true,
      result: { success: true, tool: "evaluate_script", result: "Error: SyntaxError: Failed to execute 'querySelectorAll' on 'Document': 'div[' is not a valid selector." },
    });
    expect(await countMatches(runner(invalid), "div[")).toEqual({
      success: false,
      error: `Invalid selector "div[": Failed to execute 'querySelectorAll' on 'Document': 'div[' is not a valid selector.`,
      code: "invalid-selector",
    });
    expect((await countMatches(runner(new Error("x")), "a")) as unknown).toMatchObject({ code: "unreachable" });
  });

  it("resolveShadow unwraps the resolver value; an honest error keeps its code, a cdp failure is unreachable", async () => {
    const ok = runner(evalOut({ ok: true, count: 2, tag: "button" }));
    expect(await resolveShadow(ok, "#host >>> button")).toEqual({ success: true, value: { count: 2, tag: "button" } });
    expect(ok.calls[0]![1]).toContain('"#host >>> button"');
    expect(await resolveShadow(runner(evalOut({ ok: false, code: "not-found", error: "host gone" })), "#h >>> b")).toEqual({
      success: false,
      error: "host gone",
      code: "not-found",
    });
    expect(await resolveShadow(runner(new Error("ENOENT")), "#h >>> b")).toEqual({ success: false, error: "use-cdp-cli not found on PATH.", code: "unreachable" });
    expect(await resolveShadow(runner("not json"), "#h >>> b")).toMatchObject({ success: false, code: "unreachable" });
  });
});

describe("S3d: pickCapture stops when its web request is aborted", () => {
  const meta = { dpr: 2, scroll: { x: 0, y: 0 }, viewport: { w: 1280, h: 800 }, doc: { w: 1280, h: 2000 } };
  const nodes: PickNode[] = [[0, 0, 0, 1280, 2000, -1, "div", "", "", 0, 0]];
  const SHOT = "/u/see-aborted.png";
  /** A mocked CDP with a call log: each step's name, and the signal it was handed. */
  function setup(abortAt?: { step: "tab" | "dump" | "see" | "scroll" | "select-page"; during?: boolean }) {
    const ac = new AbortController();
    const log: string[] = [];
    const discarded: string[] = [];
    const stepOf = (args: string[]) => (args[0] === "eval" ? /"op":"(\w+)"/.exec(args[1]!)![1]! : args[0]!);
    const raw: CdpRunner = async (args, signal) => {
      const step = stepOf(args);
      log.push(step);
      expect(signal).toBe(ac.signal);
      if (abortAt?.step === step) ac.abort();
      if (step === "tab") return { stdout: JSON.stringify({ success: true, result: "* 2. Example" }), stderr: "" };
      if (step === "select-page") return { stdout: JSON.stringify({ success: true, result: "ok" }), stderr: "" };
      return { stdout: evalOut(step === "dump" ? { ...meta, nodes } : { x: 0, y: 0 }), stderr: "" };
    };
    const see: SeeRunner = async () => {
      log.push("see");
      if (abortAt?.step === "see") ac.abort();
      return { success: true, data: { path: SHOT, url: "/u", marker: `[image: ${SHOT}]` } };
    };
    const run = () =>
      pickCapture("page", abortableRunner(raw, ac.signal), see, null, { signal: ac.signal, discard: (p) => discarded.push(p) });
    return { ac, log, discarded, run, raw, see };
  }

  it("a normal (never aborted) capture is unchanged: every step runs, nothing discarded", async () => {
    const t = setup();
    const out = await t.run();
    expect(out.success).toBe(true);
    expect(t.log).toEqual(["tab", "dump", "see", "scroll", "tab"]);
    expect(t.discarded).toEqual([]);
  });

  it("aborted during a step: no later step runs and a screenshot already taken is discarded", async () => {
    await named("aborted before it starts: no CDP step and no screenshot run", async () => {
      const t = setup();
      t.ac.abort();
      expect(await t.run()).toEqual({ success: false, error: "The request was cancelled.", code: CDP_ABORTED });
      expect(t.log).toEqual([]);
      expect(t.discarded).toEqual([]);
    });
    await named("aborted during the tab read: the dump, screenshot and scroll never run", async () => {
      const t = setup({ step: "tab" });
      expect(await t.run()).toMatchObject({ success: false, code: CDP_ABORTED });
      expect(t.log).toEqual(["tab"]);
      expect(t.discarded).toEqual([]);
    });
    await named("aborted during the dump: no screenshot is taken (nothing written), no scroll read", async () => {
      const t = setup({ step: "dump" });
      expect(await t.run()).toMatchObject({ success: false, code: CDP_ABORTED });
      expect(t.log).toEqual(["tab", "dump"]);
      expect(t.discarded).toEqual([]);
    });
    await named("aborted after the dump, while the tab list is still out: no screenshot is taken", async () => {
      const t = setup();
      const raw: CdpRunner = async (args, signal) => {
        const out = await t.raw(args, signal);
        if (args[0] === "tab") {
          await new Promise((r) => setTimeout(r, 0)); // the dump ends first
          t.ac.abort();
        }
        return out;
      };
      const out = await pickCapture("page", abortableRunner(raw, t.ac.signal), t.see, null, { signal: t.ac.signal, discard: (p) => t.discarded.push(p) });
      expect(out).toMatchObject({ success: false, code: CDP_ABORTED });
      expect(t.log).toEqual(["tab", "dump"]);
    });
    await named("aborted while the screenshot ran: its file is discarded and the scroll read never runs", async () => {
      const t = setup({ step: "see" });
      expect(await t.run()).toMatchObject({ success: false, code: CDP_ABORTED });
      expect(t.log).toEqual(["tab", "dump", "see"]);
      expect(t.discarded).toEqual([SHOT]);
    });
    await named("aborted during the last scroll read: the screenshot taken is discarded", async () => {
      const t = setup({ step: "scroll" });
      expect(await t.run()).toMatchObject({ success: false, code: CDP_ABORTED });
      expect(t.log).toEqual(["tab", "dump", "see", "scroll"]);
      expect(t.discarded).toEqual([SHOT]);
    });
  });

  it("a pinned capture aborted at the tab switch never dumps or captures", async () => {
    const t = setup({ step: "select-page" });
    const out = await pickCapture("page", abortableRunner(t.raw, t.ac.signal), t.see, { index: 2, titleFragment: "Example" }, { signal: t.ac.signal, discard: (p) => t.discarded.push(p) });
    expect(out).toMatchObject({ success: false, code: CDP_ABORTED });
    expect(t.log).toEqual(["tab", "select-page"]);
  });

  it("a runner that throws mid-call after the abort never leaks a rejection", async () => {
    const ac = new AbortController();
    const raw: CdpRunner = async () => {
      ac.abort();
      throw new Error("killed");
    };
    const r = abortableRunner(raw, ac.signal);
    expect(await listTabs(r)).toMatchObject({ success: false, code: CDP_ABORTED });
  });
});

describe("pickCapture / pickElement", () => {
  const meta = { dpr: 2, scroll: { x: 0, y: 1200 }, viewport: { w: 1280, h: 800 }, doc: { w: 1280, h: 2000 } };
  const nodes: PickNode[] = [[0, 0, 0, 1280, 2000, -1, "div", "", "", 0, 0], [1, 0, 0, 1280, 2000, 0, "div", "", "", 0, 0]];
  const shot: SeeRunner = async () => ({ success: true, data: { path: "/u/see-1.png", url: "/my/api/upload-list/see-1.png", marker: "[image: /u/see-1.png]", mode: "page" } });

  it("S7: with no pin, the tab list and the dump run together; with a pin, the list and switch still come first", async () => {
    const tabOut = { stdout: JSON.stringify({ success: true, result: "* 2. A" }), stderr: "" };
    const log: string[] = [];
    let releaseTab!: () => void;
    const tabHeld = new Promise<void>((r) => (releaseTab = r));
    const run: CdpRunner = async (args) => {
      const step = args[0] === "eval" ? JSON.parse(/\{"op":"(\w+)"/.exec(args[1]!)![0] + "}").op : args[0]!;
      log.push(`start ${step}`);
      if (step === "tab") {
        await tabHeld;
        log.push("end tab");
        return tabOut;
      }
      if (step === "dump") {
        // The dump started while the tab list is still out: they overlap.
        releaseTab();
        return { stdout: evalOut({ ...meta, nodes }), stderr: "" };
      }
      if (step === "select-page") return { stdout: JSON.stringify({ success: true, result: "ok" }), stderr: "" };
      return { stdout: evalOut(meta.scroll), stderr: "" };
    };
    const out = await pickCapture("page", run, shot);
    expect(out.success && out.data.tab).toBe(2);
    expect(log.slice(0, 3)).toEqual(["start tab", "start dump", "end tab"]);
    // Pinned: list, then switch, then dump (the dump must read the switched tab).
    log.length = 0;
    const pinned = await pickCapture("page", async (args) => (args[0] === "tab" ? (log.push("tab"), tabOut) : run(args)), shot, { index: 2, titleFragment: "A" });
    expect(pinned.success).toBe(true);
    expect(log.slice(0, 3)).toEqual(["tab", "start select-page", "start dump"]);
  });

  it("dumps, captures through see, then reads scroll again", async () => {
    await named("dumps, captures through see, then reads scroll again", async () => {
      const order: string[] = [];
      const r = runner(evalOut({ ...meta, nodes }), evalOut({ x: 0, y: 1150 }));
      const see: SeeRunner = async (args) => (order.push(`see:${JSON.stringify(args)}`), shot(args));
      // The no-pin capture reads the tab list once (best effort); it is not part of the capture order.
      const wrapped: CdpRunner = async (args) =>
        args[0] === "tab" ? { stdout: JSON.stringify({ success: true, result: "* 2. A" }), stderr: "" } : (order.push(`eval:${JSON.parse(/\{"op":"(\w+)"/.exec(args[1]!)![0] + "}").op}`), r(args));
      const out = await pickCapture("full", wrapped, see);
      // S7: see skips its own page-URL read (the dump has the URL).
      expect(order).toEqual(["eval:dump", 'see:{"full":true,"pageUrl":false}', "eval:scroll"]);
      if (!out.success) throw new Error(out.error);
      expect(out.data.nodes).toEqual(nodes);
      expect(out.data.scrollAfter).toEqual({ x: 0, y: 1150 });
      const { capturedAt, ...capture } = out.data.capture;
      expect(capture).toEqual({ path: "/u/see-1.png", url: "/my/api/upload-list/see-1.png", marker: "[image: /u/see-1.png]", mode: "full", ...meta });
      expect(Number.isNaN(Date.parse(capturedAt))).toBe(false);
    });
    await named("passes see's jpegQuality into capture only when the JPEG retry was used", async () => {
      const jpeg: SeeRunner = async () => ({ success: true, data: { path: "/u/see-2.jpg", url: "/my/api/upload-list/see-2.jpg", marker: "[image: /u/see-2.jpg]", mode: "full", jpegQuality: 60, width: 2530, height: 19364, warning: "The picture is incomplete." } });
      const r = runner(JSON.stringify({ success: true, result: "* 2. A" }), evalOut({ ...meta, nodes }), evalOut({ x: 0, y: 1200 }), JSON.stringify({ success: true, result: "* 2. A" }));
      const out = await pickCapture("full", r, jpeg);
      if (!out.success) throw new Error(out.error);
      expect(out.data.capture.jpegQuality).toBe(60);
      // The file's size and the tool's warning go along: the picker shows what is missing.
      expect(out.data.capture).toMatchObject({ width: 2530, height: 19364, warning: "The picture is incomplete." });
      // The PNG path (see test above) asserts the capture with toEqual, so the key is absent there.
    });
  });

  it("says when the picture was laid out or scrolled differently than the scan", async () => {
    const list = JSON.stringify({ success: true, result: "* 2. A" });
    const differs = async (mode: "page" | "full", after: object, size: object = {}) => {
      const see: SeeRunner = async () => ({ success: true, data: { path: "/u/s.png", url: "/s.png", marker: "", mode, ...size } });
      const out = await pickCapture(mode, runner(list, evalOut({ ...meta, nodes }), evalOut(after), list), see);
      if (!out.success) throw new Error(out.error);
      return out.data.pictureDiffers ?? false;
    };
    const same = { ...meta.scroll, viewport: meta.viewport };
    const whole = { width: meta.doc.w * meta.dpr, height: meta.doc.h * meta.dpr };
    const cases: Record<string, [Promise<boolean>, boolean]> = {
      "the same": [differs("full", same, whole), false],
      "rounded another way": [differs("full", same, { width: whole.width + 1, height: whole.height - 1 }), false],
      "the page is narrower afterwards": [differs("full", { ...same, viewport: { w: 1100, h: 800 } }, whole), true],
      "a picture of a narrower page": [differs("full", same, { ...whole, width: 2200 }), true],
      "a picture of a longer page": [differs("full", same, { ...whole, height: whole.height + 400 }), true],
      "a cut picture says so itself": [differs("full", same, { width: 100, height: 100, warning: "The picture is incomplete." }), false],
      "a full picture does not depend on the scroll position": [differs("full", { ...same, y: 7 }, whole), false],
      "a visible-part picture of a narrower page": [differs("page", { ...same, viewport: { w: 1100, h: 800 } }), true],
    };
    for (const [name, [got, want]] of Object.entries(cases)) await named(name, async () => { expect(await got).toBe(want); });
  });

  it("a page that moved while its visible part was pictured is read and pictured once more, both together", async () => {
    // Measured in Chrome: at the far right the picture shows x 1162, and the page is at 1147 after it.
    const at = (x: number, y: number) => ({ x, y });
    const capture = async (mode: "page" | "full", reads: { dump: object; after: object }[], shots: (number | string)[] = [1, 2, 3]) => {
      const taken: string[] = [], discarded: string[] = [];
      const evals = reads.flatMap((r) => [evalOut(r.dump), evalOut(r.after)]);
      const run = (async (args: string[]) => ({ stdout: args[0] === "tab" ? JSON.stringify({ success: true, result: "* 2. A" }) : evals.shift() ?? "", stderr: "" })) as CdpRunner;
      const see: SeeRunner = async () => {
        const n = shots.shift()!;
        if (typeof n === "string") return { success: false, message: n, code: "timeout" };
        taken.push(`/u/${n}.png`);
        return { success: true, data: { path: `/u/${n}.png`, url: `/${n}.png`, marker: "", mode } };
      };
      const out = await pickCapture(mode, run, see, null, { signal: new AbortController().signal, discard: (p) => discarded.push(p) });
      return { out, data: out.success ? out.data : null, taken, discarded };
    };
    const scan = (scroll: { x: number; y: number }, scanId: string) => ({ ...meta, scroll, scanId, nodes });
    const ways: Record<string, [{ x: number; y: number }, { x: number; y: number }]> = {
      sideways: [at(1162, 0), at(1147, 0)],
      down: [at(0, 2302), at(0, 2287)],
    };
    for (const [name, [from, to]] of Object.entries(ways)) await named(name, async () => {
      const r = await capture("page", [{ dump: scan(from, "one"), after: to }, { dump: scan(to, "two"), after: to }]);
      expect([r.data?.capture.scroll, r.data?.capture.scanId, r.data?.capture.path, r.data?.scrollAfter]).toEqual([to, "two", "/u/2.png", to]);
      expect("pictureDiffers" in r.data!).toBe(false);
      expect(r.discarded).toEqual(["/u/1.png"]);
    });
    await named("still moving: refused, not tried a third time", async () => {
      const r = await capture("page", [{ dump: scan(at(0, 10), "one"), after: at(0, 20) }, { dump: scan(at(0, 20), "two"), after: at(0, 21) }]);
      expect([r.data?.pictureDiffers, r.taken, r.discarded]).toEqual([true, ["/u/1.png", "/u/2.png"], ["/u/1.png"]]);
    });
    await named("a page that also got another width is not tried again", async () => {
      const r = await capture("page", [{ dump: scan(at(0, 10), "one"), after: { ...at(0, 0), viewport: { w: 1100, h: 800 } } }]);
      expect([r.data?.pictureDiffers, r.taken.length, r.discarded]).toEqual([true, 1, []]);
    });
    await named("a full picture does not depend on the scroll position", async () => {
      const r = await capture("full", [{ dump: scan(at(0, 10), "one"), after: at(0, 0) }]);
      expect([r.data?.pictureDiffers, r.taken.length, r.discarded]).toEqual([undefined, 1, []]);
    });
    await named("a second try that fails says why, and leaves no picture behind", async () => {
      const r = await capture("page", [{ dump: scan(at(0, 10), "one"), after: at(0, 0) }, { dump: scan(at(0, 0), "two"), after: at(0, 0) }], [1, "Timed out."]);
      expect([r.out, r.discarded]).toEqual([{ success: false, error: "Timed out.", code: "timeout" }, ["/u/1.png"]]);
    });
  });

  it("passes see's verbatim message and code through; a dump failure stops before the screenshot", async () => {
    const failing: SeeRunner = async () => ({ success: false, message: "Image is 12.0 MB; the limit is 10 MB.", code: "too-large" });
    expect(await pickCapture("full", runner(JSON.stringify({ success: true, result: "* 2. A" }), evalOut({ ...meta, nodes })), failing)).toEqual({ success: false, error: "Image is 12.0 MB; the limit is 10 MB.", code: "too-large" });
    let shots = 0;
    const counted: SeeRunner = async (a) => (shots++, shot(a));
    // Two throws: the best-effort tab read (ignored) and then the dump, which decides.
    expect(await pickCapture("page", runner(new Error("x"), new Error("x")), counted)).toEqual({ success: false, error: "use-cdp-cli not found on PATH.", code: "unreachable" });
    expect(shots).toBe(0);
  });

  it("rankElements sends one rank op and returns its rows", async () => {
    const rows = [{ i: 4, tag: "a", selector: "#top > a", kind: "structural" as const, matchCount: 1 }, { i: 99, miss: true as const }];
    const calls: string[][] = [];
    const out = await rankElements(async (args) => (calls.push(args), runner(evalOut(rows))(args)), [4, 99]);
    expect(out).toEqual({ success: true, data: { rows } });
    expect(calls).toHaveLength(1);
    expect(calls[0]![1]).toContain('{"op":"rank","is":[4,99]}');
  });

  it("pickElement maps a miss to the V5 copy", async () => {
    expect(await pickElement(runner(evalOut({ miss: true })), { x: 1, y: 1 })).toEqual({
      success: false,
      error: "Can't identify an element here. Try typing a selector.",
      code: "miss",
    });
    const hit = { i: 3, selector: "#a", kind: "id", matchCount: 1, tag: "a", rect: { x: 0, y: 0, w: 1, h: 1 }, verified: true, adjusted: false };
    expect(await pickElement(runner(evalOut(hit)), { i: 3, x: 0, y: 0 })).toEqual({ success: true, data: hit } as never);
  });
});

describe("browser tab selector (parseTabList / pin / selectTab)", () => {
  // The real `use-cdp-cli tab --json` result: ONE string, one line per tab.
  const twoTabs = "* 2. my/session/6e43e7c5-4870-40f5-8297-5764884ab255\n  3. Example";
  const meta = { dpr: 2, scroll: { x: 0, y: 1200 }, viewport: { w: 1280, h: 800 }, doc: { w: 1280, h: 2000 } };
  const nodes: PickNode[] = [[0, 0, 0, 1280, 2000, -1, "div", "", "", 0, 0], [1, 0, 0, 1280, 2000, 0, "div", "", "", 0, 0]];
  const shot: SeeRunner = async () => ({ success: true, data: { path: "/u/see-1.png", url: "/my/api/upload-list/see-1.png", marker: "[image: /u/see-1.png]", mode: "page" } });

  it("parses the real tab list, skipping what is not a tab line", async () => {
    await named("parses the real tab --json string: multi-line, focused marker, index and fragment", async () => {
      expect(parseTabList(twoTabs)).toEqual([
        { index: 2, titleFragment: "my/session/6e43e7c5-4870-40f5-8297-5764884ab255", focused: true },
        { index: 3, titleFragment: "Example", focused: false },
      ]);
      expect(focusedTabIndex(parseTabList(twoTabs))).toBe(2);
    });
    await named("skips a malformed line and a duplicate index, never half-parsing", async () => {
      const rows = parseTabList("  2. A\nnot a tab line\n  2. dup\n  x. bad\n  4. B\n");
      expect(rows).toEqual([
        { index: 2, titleFragment: "A", focused: false },
        { index: 4, titleFragment: "B", focused: false },
      ]);
    });
    await named("an empty list parses to []", async () => {
      expect(parseTabList("")).toEqual([]);
    });
  });

  it("a pin holds only for the same tab and page", async () => {
    await named("a pin re-verifies by index AND title fragment: matching, shifted, changed, closed", async () => {
      const rows = parseTabList("  2. A\n  3. B");
      expect(tabPinMismatch({ index: 3, titleFragment: "B" }, rows)).toBeNull();
      // Tab 2 closed: the list is now 2: B, so index 3 is gone.
      expect(tabPinMismatch({ index: 3, titleFragment: "B" }, parseTabList("  2. B"))).toBe("gone");
      // Same index, another page: the fragment differs.
      expect(tabPinMismatch({ index: 3, titleFragment: "B" }, parseTabList("  2. A\n  3. C"))).toBe("changed");
    });
    await named("a page that only renamed itself is the same page; another URL, or the same URL twice, is not a guess", async () => {
      const pin = { index: 3, titleFragment: "Inbox (https://mail.test/a)" };
      expect(tabPinMismatch(pin, parseTabList("  2. A (https://a.test/)\n* 3. (1) Inbox (https://mail.test/a)"))).toBeNull();
      expect(tabPinMismatch(pin, parseTabList("* 3. Inbox (https://mail.test/b)"))).toBe("changed");
      expect(tabPinMismatch(pin, parseTabList("* 2. Inbox (https://mail.test/a)\n  3. (1) Inbox (https://mail.test/a)"))).toBe("changed");
    });
  });

  it("the nested error decides, never the outer success", async () => {
    await named("the nested error decides, never the outer success: No page found", async () => {
      const nested = { success: true, operation: "execute", tool: "select_page", params: { pageId: 99 }, result: "Error: No page found" };
      expect(tabSwitchError(nested)).toBe("No page found");
      expect(tabSwitchError("Error: No page found")).toBe("No page found");
      // A successful selection block is a Markdown list, not an error.
      expect(tabSwitchError({ result: "## Pages\n2: A (http://a/) [selected]" })).toBeNull();
      expect(tabSwitchError("## Pages\n2: A [selected]")).toBeNull();
    });
    await named("selectTab treats a nested Error as a failure even though the outer success is true", async () => {
      const r = runner(JSON.stringify({ success: true, result: { success: true, result: "Error: No page found" } }));
      expect(await selectTab(r, 99)).toEqual({ success: false, error: "No page found", code: "switch-failed" });
      expect(r.calls[0]).toEqual(["select-page", "--page-id", "99"]);
      // A real switch succeeds.
      expect(await selectTab(runner(JSON.stringify({ success: true, result: { result: "## Pages\n2: A [selected]" } })), 2)).toEqual({ success: true, value: null });
    });
  });

  it("listTabs reads the list and the focused tab, or passes the error through", async () => {
    await named("listTabs parses the list and falls back to tab focused when no line marks one", async () => {
      const r = runner(JSON.stringify({ success: true, result: twoTabs }));
      expect(await listTabs(r)).toEqual({ success: true, value: parseTabList(twoTabs) });
      expect(r.calls[0]).toEqual(["tab"]);
      // No `*` line: one extra call names the focused tab.
      const r2 = runner(JSON.stringify({ success: true, result: "  2. A\n  3. B" }), JSON.stringify({ success: true, result: "Focused tab 3: B" }));
      const out = await listTabs(r2);
      expect(out.success && out.value.find((t) => t.focused)?.index).toBe(3);
      expect(r2.calls).toEqual([["tab"], ["tab", "focused"]]);
    });
    await named("listTabs passes an unreachable browser through verbatim", async () => {
      expect(await listTabs(runner(JSON.stringify({ success: false, error: "No browser connected" })))).toEqual({
        success: false,
        error: "No browser connected",
        code: "unreachable",
      });
    });
  });

  it("pickCapture with a pin re-verifies, switches, then captures", async () => {
    const order: string[] = [];
    const outs = [
      JSON.stringify({ success: true, result: "* 2. A\n  3. B" }), // tab (focused marked: no extra call)
      JSON.stringify({ success: true, result: { result: "## Pages\n3: B [selected]" } }), // select-page
      evalOut({ ...meta, nodes }), // dump
      evalOut(meta.scroll), // scroll
      JSON.stringify({ success: true, result: "  2. A\n* 3. B" }), // still in front
    ];
    const r = (async (args: string[]) => {
      order.push(args[0]!);
      return { stdout: outs.shift() ?? "", stderr: "" };
    }) as CdpRunner;
    const out = await pickCapture("page", r, shot, { index: 3, titleFragment: "B" });
    expect(out.success).toBe(true);
    expect(order).toEqual(["tab", "select-page", "eval", "eval", "tab"]);
  });

  it("pickCapture refuses a pin that is gone or cannot be switched to", async () => {
    await named("pickCapture refuses a pin that no longer matches (tab-gone), before any capture", async () => {
      const calls: string[][] = [];
      const r = (async (args: string[]) => {
        calls.push(args);
        return { stdout: JSON.stringify({ success: true, result: "* 2. B" }), stderr: "" };
      }) as CdpRunner;
      expect(await pickCapture("page", r, shot, { index: 3, titleFragment: "B" })).toEqual({
        success: false,
        error: "Tab 3 is gone or changed.",
        code: "tab-gone",
      });
      expect(calls.map((c) => c[0])).toEqual(["tab"]);
    });
    await named("pickCapture refuses a bad page id as no-page (nested Error under outer success)", async () => {
      const outs = [JSON.stringify({ success: true, result: "* 3. B" }), JSON.stringify({ success: true, result: { result: "Error: No page found" } })];
      const r = (async () => ({ stdout: outs.shift() ?? "", stderr: "" })) as CdpRunner;
      expect(await pickCapture("page", r, shot, { index: 3, titleFragment: "B" })).toEqual({ success: false, error: "No page found", code: "no-page" });
    });
  });

  it("pickCapture with NO pin reports the tab in front, and never invents one", async () => {
    await named("pickCapture with NO pin: one best-effort tab read, reported as the capture's tab", async () => {
      const calls: string[][] = [];
      const r = (async (args: string[]) => {
        calls.push(args);
        if (args[0] === "tab") return { stdout: JSON.stringify({ success: true, result: "* 2. A\n  3. B" }), stderr: "" };
        return { stdout: evalOut({ ...meta, ...meta.scroll, nodes }), stderr: "" };
      }) as CdpRunner;
      const out = await pickCapture("page", r, shot);
      expect(out.success && [out.data.tab, out.data.tabTitle]).toEqual([2, "A"]);
      // The list is read, never switched: no select-page without a pin.
      expect(calls.map((c) => c[0])).toEqual(["tab", "eval", "eval", "tab"]);
    });
    await named("pickCapture with NO pin and an unreadable list: no tab key at all (never invented)", async () => {
      const r = (async (args: string[]) => ({
        stdout: args[0] === "tab" ? JSON.stringify({ success: false, error: "No browser connected" }) : evalOut({ ...meta, ...meta.scroll, nodes }),
        stderr: "",
      })) as CdpRunner;
      const out = await pickCapture("page", r, shot);
      expect(out.success).toBe(true);
      expect(out.success && Object.hasOwn(out.data, "tab")).toBe(false);
    });
  });
});

describe("focusedTabUrl", () => {
  it("the focused page URL, or null", async () => {
    await named("reads get url html and returns the focused page URL", async () => {
      const r = runner(JSON.stringify({ success: true, result: { url: "https://muse.ai/" } }));
      expect(await focusedTabUrl(r)).toBe("https://muse.ai/");
      expect(r.calls[0]).toEqual(["get", "url", "html"]);
    });
    await named("is null when the browser is unreachable, answers an error, or has no url", async () => {
      expect(await focusedTabUrl(runner(JSON.stringify({ success: false, error: "No browser connected" })))).toBeNull();
      expect(await focusedTabUrl(runner(JSON.stringify({ success: true, result: {} })))).toBeNull();
      expect(await focusedTabUrl(runner(JSON.stringify({ success: true, result: { url: 42 } })))).toBeNull();
      expect(await focusedTabUrl(runner("not json"))).toBeNull();
    });
  });
});

describe("S10: a command that ran out of time is code \"timeout\", never \"unreachable\"", () => {
  it("recognizes use-cdp-cli's and runCdpCli's timeout texts only", () => {
    expect(isCdpTimeoutText("Operation timeout after 10000ms")).toBe(true);
    expect(isCdpTimeoutText("use-cdp-cli connect timed out after 30000 ms")).toBe(true);
    expect(isCdpTimeoutText("No browser connected")).toBe(false);
    expect(isCdpTimeoutText("timeout")).toBe(false);
    // The daemon's stuck-call guard and use-cdp-cli's socket client giving up: timeouts.
    expect(isCdpTimeoutText("call 'evaluate_script' timed out after 28s \u2014 daemon is recovering, retry the command")).toBe(true);
    expect(isCdpTimeoutText("Daemon request timed out after 30s")).toBe(true);
    // Connection failures that happen to say "timed out" stay unreachable.
    expect(isCdpTimeoutText("Connection timed out after 5s \u2014 host unreachable or port 9222 is not open")).toBe(false);
    expect(isCdpTimeoutText("CDP connect timed out after 5000ms")).toBe(false);
  });

  it("a command that ran out of time answers timeout, other failures unreachable", async () => {
    await named("a recovering daemon (it restarted chrome-devtools-mcp) is a timeout whose error says the tabs may have changed", async () => {
      const recovering = "call 'evaluate_script' timed out after 28s \u2014 daemon is recovering, retry the command";
      const out: CdpRunner = async () => ({ stdout: JSON.stringify({ success: false, error: recovering }), stderr: "" });
      expect(await evalInPage(out, { op: "scroll" })).toEqual({ success: false, error: `${recovering} ${DAEMON_RECOVERING_NOTE}`, code: "timeout" });
    });
    await named("a timed-out get count, eval and tab list answer timeout; other failures stay unreachable", async () => {
      const out = (error: string): CdpRunner => async () => ({ stdout: JSON.stringify({ success: false, error }), stderr: "" });
      const t = "Operation timeout after 10000ms";
      expect(await countMatches(out(t), "#a")).toEqual({ success: false, error: t, code: "timeout" });
      expect(await evalInPage(out(t), { op: "scroll" })).toEqual({ success: false, error: t, code: "timeout" });
      expect(await listTabs(out(t))).toEqual({ success: false, error: t, code: "timeout" });
      expect(await countMatches(out("No browser connected"), "#a")).toEqual({ success: false, error: "No browser connected", code: "unreachable" });
    });
  });
});
