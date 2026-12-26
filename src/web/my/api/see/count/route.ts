import { countMatches, isShadowSelector, onTab, resolveShadow } from "../../../../../lib/see-pick";
import { abortedResponse, badRequest, readBody, readTab, requestCdp, seeSignal, shadowFailureStatus } from "../see-runner";

/** A well-formed body whose selector cannot be counted: same code as a browser SyntaxError. */
function invalidSelector(error: string): Response {
  return Response.json({ success: false, error, code: "invalid-selector" }, { status: 400 });
}

/**
 * POST /my/api/see/count {selector, tab?} -> {count} via `use-cdp-cli get count`
 * (the P1 typed-selector pre-check). CSS only: @refs are never count-checked.
 * A `>>>` path (§3f.9.3) is resolved per root by one in-page eval instead,
 * since `get count` cannot pierce a shadow boundary. Only "Add to message" asks
 * this, an explicit action, so the captured `tab` is brought to the front first.
 */
export async function POST(request: Request): Promise<Response> {
  const body = await readBody(request);
  if (body.selector !== undefined && typeof body.selector !== "string") return badRequest("selector must be a string");
  const selector = body.selector?.trim() ?? "";
  if (!selector) return invalidSelector("selector needs a CSS selector");
  if (/^@e\d+$/.test(selector)) return invalidSelector("get count takes a CSS selector; @ref selectors are not count-checked");
  if (selector.startsWith("-")) return invalidSelector(`Invalid selector "${selector}": it must not start with "-".`);
  const tab = readTab(body);
  if (tab instanceof Response) return tab;
  const cdp = requestCdp(request);
  if (isShadowSelector(selector)) {
    const shadow = await onTab(cdp, tab, () => resolveShadow(cdp, selector), { bring: true });
    if (seeSignal(request).aborted) return abortedResponse();
    // A `>>>` failure is its own honest code: 400 for a bad path, 404 for a missing host/tree.
    if (!shadow.success) return Response.json(shadow, { status: shadowFailureStatus(shadow.code) });
    return Response.json({ success: true, data: { count: shadow.value.count } });
  }
  const result = await onTab(cdp, tab, () => countMatches(cdp, selector), { bring: true });
  if (seeSignal(request).aborted) return abortedResponse();
  if (!result.success) return Response.json(result);
  return Response.json({ success: true, data: { count: result.value } });
}
