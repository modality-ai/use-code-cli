import { countMatches, isShadowSelector, resolveShadow } from "../../../../../lib/see-pick";
import { badRequest, readBody, seeApi } from "../see-runner";

/** A well-formed body whose selector cannot be counted: same code as a browser SyntaxError. */
function invalidSelector(error: string): Response {
  return Response.json({ success: false, error, code: "invalid-selector" }, { status: 400 });
}

/**
 * POST /my/api/see/count {selector} -> {count} via `use-cdp-cli get count`
 * (the P1 typed-selector pre-check). CSS only: @refs are never count-checked.
 * A `>>>` path (§3f.9.3) is resolved per root by one in-page eval instead,
 * since `get count` cannot pierce a shadow boundary.
 */
export async function POST(request: Request): Promise<Response> {
  const body = await readBody(request);
  if (body.selector !== undefined && typeof body.selector !== "string") return badRequest("selector must be a string");
  const selector = body.selector?.trim() ?? "";
  if (!selector) return invalidSelector("selector needs a CSS selector");
  if (/^@e\d+$/.test(selector)) return invalidSelector("get count takes a CSS selector; @ref selectors are not count-checked");
  if (selector.startsWith("-")) return invalidSelector(`Invalid selector "${selector}": it must not start with "-".`);
  if (isShadowSelector(selector)) {
    const shadow = await resolveShadow(seeApi.cdp, selector);
    // A `>>>` failure is its own honest code: 400 for a bad path, 404 for a missing host/tree.
    if (!shadow.success) return Response.json(shadow, { status: shadow.code === "unreachable" ? 200 : shadow.code === "not-found" ? 404 : 400 });
    return Response.json({ success: true, data: { count: shadow.value.count } });
  }
  const result = await countMatches(seeApi.cdp, selector);
  if (!result.success) return Response.json(result);
  return Response.json({ success: true, data: { count: result.value } });
}
