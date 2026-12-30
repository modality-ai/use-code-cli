/**
 * Recorded pick-capture fixture, ported from phrase-14 spike2-prototype
 * (gen-fixtures.mjs): the same 63 nodes and 4 captures, in the shipped dump
 * shape (parent = DOM parent's row, -1 for html; tag "div", no role/name/flags).
 */
import type { PickNode } from "../../../../../lib/see-pick";
import type { CaptureMeta } from "../SelectorPickerModel";

export const nodes: PickNode[] = [];
export const selectors: string[] = [];

function add(selector: string, rect: [number, number, number, number], parent: number): number {
  const i = nodes.length;
  nodes.push([i, ...rect, parent, "div", "", "", 0, 0]);
  selectors.push(selector);
  return i;
}

const html = add("html", [0, 0, 1280, 2000], -1);
const body = add("body", [0, 0, 1280, 2000], html);
const header = add("#top", [0, 0, 1280, 64], body);
add("#top > h1", [24, 14, 320, 36], header);
const nav = add("#top > nav", [880, 12, 376, 40], header);
add("#top > nav > a:nth-of-type(1)", [880, 12, 116, 40], nav);
add("nav a", [1008, 12, 116, 40], nav);
add('[data-testid="help-link"]', [1136, 12, 116, 40], nav);
const main = add("#transcript", [0, 64, 1280, 1736], body);
for (let k = 0; k < 11; k++) {
  const y = 88 + k * 150;
  const n = k + 1;
  const article = add(`#transcript > article:nth-of-type(${n})`, [40, y, 1200, 130], main);
  add(".meta", [56, y + 12, 300, 20], article);
  const p = add(`#transcript > article:nth-of-type(${n}) > p`, [56, y + 40, 1000, 24], article);
  // Inline code under the toast: the smallest rect at the toast text point.
  if (k === 8) add("#transcript > article:nth-of-type(9) code", [900, y + 40, 120, 24], p);
  add(k === 10 ? '[data-testid="msg-latest-code"]' : `#transcript > article:nth-of-type(${n}) > pre`, [56, y + 72, 700, 44], article);
}
// Toast overlay: a child of body, painted over article 9.
const toast = add("#toast", [860, 1316, 380, 72], body);
add("#toast > span", [876, 1336, 250, 20], toast);
add('[data-testid="toast-dismiss"]', [1140, 1336, 84, 32], toast);
add("#jump-latest", [1100, 1740, 150, 40], body);
const form = add('[data-testid="composer"]', [0, 1800, 1280, 200], body);
add('[data-testid="message"]', [24, 1824, 980, 96], form);
const send = add('[data-testid="send"]', [1028, 1840, 228, 56], form);
add('[data-testid="send"] > span', [1060, 1852, 164, 32], send);
add("iframe.preview", [24, 1932, 600, 52], form);

const base = { viewport: { w: 1280, h: 800 }, doc: { w: 1280, h: 2000 } };
export const cases: Record<string, { capture: CaptureMeta; scrollAfter: { x: number; y: number } }> = {
  "page-dpr2-scrolled": { capture: { mode: "page", dpr: 2, scroll: { x: 0, y: 1200 }, ...base }, scrollAfter: { x: 0, y: 1200 } },
  "full-dpr1": { capture: { mode: "full", dpr: 1, scroll: { x: 0, y: 1200 }, ...base }, scrollAfter: { x: 0, y: 1200 } },
  "page-dpr3-top": { capture: { mode: "page", dpr: 3, scroll: { x: 0, y: 0 }, ...base }, scrollAfter: { x: 0, y: 0 } },
  "page-dpr1-stale": { capture: { mode: "page", dpr: 1, scroll: { x: 0, y: 1200 }, ...base }, scrollAfter: { x: 0, y: 1150 } },
};

/** The selector of a node row (test readability). */
export const sel = (r: { i: number } | null | undefined) => (r ? selectors[r.i] : undefined);

/**
 * The block Add to message appends for a selector (labeled lines, task 3a).
 * Built by hand here, not imported from the model, so the tests pin the wording.
 */
export function pickBlock(run: string, o: { tail?: string; page?: string; shot?: string; shows?: string } = {}): string {
  const tail = o.tail ?? "";
  return [
    "Picked element (from the selector picker):",
    ...(o.shot
      ? [`- Screenshot: [image: ${o.shot}]`, `- Close-up: the screenshot ${o.shows ?? "shows the part of the page around the element, which is boxed"}. For a close-up of just this element, run: ${run}${tail}`]
      : [`- Close-up: for a picture of just this element, run: ${run}${tail}`]),
    ...(o.page ? [`- Page: ${o.page}`] : []),
  ].join("\n");
}
