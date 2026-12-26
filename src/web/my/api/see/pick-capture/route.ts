import { pickCapture, type TabPin } from "../../../../../lib/see-pick";
import { abortedResponse, badRequest, discardCapture, pageSource, readBody, requestCdp, seeApi, withReconnect, seeSignal } from "../see-runner";

/**
 * POST /my/api/see/pick-capture {mode?: "page"|"full", tab?: {index, titleFragment} | null}
 * -> {capture, nodes, scrollAfter} (selector-picker V1). Failures:
 * {success:false, error, code} with see's codes, "unreachable", "tab-gone" or
 * "no-page". No `tab` (or null) = the focused tab, exactly as before.
 */
export async function POST(request: Request): Promise<Response> {
  const body = await readBody(request);
  const mode = body.mode ?? "page";
  if (mode !== "page" && mode !== "full") return badRequest('mode must be "page" or "full"');
  let pin: TabPin | null = null;
  if (body.tab !== undefined && body.tab !== null) {
    const tab = body.tab as { index?: unknown; titleFragment?: unknown };
    if (typeof tab !== "object" || Array.isArray(tab)) return badRequest("tab must be {index, titleFragment} or null");
    if (typeof tab.index !== "number" || !Number.isInteger(tab.index) || tab.index < 0) return badRequest("tab.index must be a non-negative integer");
    if (typeof tab.titleFragment !== "string") return badRequest("tab.titleFragment must be a string");
    pin = { index: tab.index, titleFragment: tab.titleFragment };
  }
  // The client aborts a capture it no longer wants (a newer Rescan, the picker
  // closing): stop at the next CDP step and keep no screenshot.
  const cdp = requestCdp(request);
  const result = await withReconnect(() => pickCapture(mode, cdp, seeApi.see(), pin, { signal: seeSignal(request), discard: (p) => discardCapture(p) }));
  if (seeSignal(request).aborted) return abortedResponse();
  if (result.success) {
    // This app's own page carries the folder that renders it.
    const source = pageSource(request, result.data.capture.pageUrl);
    if (source) result.data.capture.source = source;
  }
  return Response.json(result);
}
