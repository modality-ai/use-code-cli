import { countMatches } from "../../../../../lib/see-pick";
import { badRequest, readBody, seeApi } from "../see-runner";

/** A well-formed body whose selector cannot be counted: same code as a browser SyntaxError. */
function invalidSelector(error: string): Response {
  return Response.json({ success: false, error, code: "invalid-selector" }, { status: 400 });
}

/**
 * POST /my/api/see/count {selector} -> {count} via `use-cdp-cli get count`
 * (the P1 typed-selector pre-check). CSS only: @refs are never count-checked.
 */
export async function POST(request: Request): Promise<Response> {
  const body = await readBody(request);
  if (body.selector !== undefined && typeof body.selector !== "string") return badRequest("selector must be a string");
  const selector = body.selector?.trim() ?? "";
  if (!selector) return invalidSelector("selector needs a CSS selector");
  if (/^@e\d+$/.test(selector)) return invalidSelector("get count takes a CSS selector; @ref selectors are not count-checked");
  if (selector.startsWith("-")) return invalidSelector(`Invalid selector "${selector}": it must not start with "-".`);
  const result = await countMatches(seeApi.cdp, selector);
  if (!result.success) return Response.json(result);
  return Response.json({ success: true, data: { count: result.value } });
}
