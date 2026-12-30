import {
  ADVISORY_BOX_CAP,
  isShadowSelector,
  onTab,
  resolveRects,
  resolveShadow,
  type ShadowRect,
} from "../../../../../lib/see-pick";
import { abortedResponse, badRequest, invalidSelector, readBody, readTab, requestCdp, seeSignal } from "../see-runner";

/**
 * POST /my/api/see/rect {selector, tab?} -> {count, rects} (OQ-25 advisory highlight).
 *
 * Validation is identical to POST /my/api/see/count: a string, non-empty, `@ref`
 * rejected with the count route's message, a leading `-` rejected. The answer is
 * the whole match count and up to ADVISORY_BOX_CAP document CSS rects in DOM
 * order (the pick's convention: getBoundingClientRect + scroll). There is
 * deliberately no first-rect field, so no caller can draw a first-match box;
 * N = 1 is just `rects.length === 1`, and `rects` is `[]` when the count is 0.
 * `first` says which row of the page's last scan the first match is, no position.
 *
 * A `>>>` path reuses the resolver's per-root walk (never the host's rect);
 * plain CSS is one in-page eval over the document. Failures mirror the count
 * route: `invalid-selector`, `not-found` for a `>>>` path, `unreachable`, all
 * with status 200: a half-typed selector is normal, and the browser logs every
 * 4xx in its console. Only a malformed body is a 400. `tab` is the captured
 * tab: another one in front is `tab-not-front`, never a count of the wrong page,
 * and typing never switches tabs.
 */
export async function POST(request: Request): Promise<Response> {
  const body = await readBody(request);
  if (body.selector !== undefined && typeof body.selector !== "string") return badRequest("selector must be a string");
  const selector = body.selector?.trim() ?? "";
  if (!selector) return invalidSelector("selector needs a CSS selector", 400);
  if (/^@e\d+$/.test(selector)) return invalidSelector("get count takes a CSS selector; @ref selectors are not count-checked");
  if (selector.startsWith("-")) return invalidSelector(`Invalid selector "${selector}": it must not start with "-".`);

  const tab = readTab(body);
  if (tab instanceof Response) return tab;
  const cdp = requestCdp(request);

  if (isShadowSelector(selector)) {
    const shadow = await onTab(cdp, tab, () => resolveShadow(cdp, selector, ADVISORY_BOX_CAP));
    if (seeSignal(request).aborted) return abortedResponse();
    if (!shadow.success) return Response.json(shadow);
    const rects: ShadowRect[] = shadow.value.rects ?? [];
    return Response.json({ success: true, data: { count: shadow.value.count, rects, ...(shadow.value.first && { first: shadow.value.first }) } });
  }

  const result = await onTab(cdp, tab, () => resolveRects(cdp, selector));
  if (seeSignal(request).aborted) return abortedResponse();
  if (!result.success) return Response.json(result);
  return Response.json({ success: true, data: result.value });
}
