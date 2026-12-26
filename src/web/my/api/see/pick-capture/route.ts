import { pickCapture } from "../../../../../lib/see-pick";
import { abortedResponse, badRequest, discardCapture, pageSource, readBody, readTab, requestCdp, seeApi, withReconnect, seeSignal } from "../see-runner";

/**
 * POST /my/api/see/pick-capture {mode?: "page"|"full", tab?: {index, titleFragment} | null}
 * -> {capture, nodes, scrollAfter} (selector-picker V1). Failures:
 * {success:false, error, code} with see's codes, "unreachable", "tab-gone",
 * "no-page", or "tab-not-front" when the browser switched tabs meanwhile.
 * No `tab` (or null) = the focused tab.
 */
export async function POST(request: Request): Promise<Response> {
  const body = await readBody(request);
  const mode = body.mode ?? "page";
  if (mode !== "page" && mode !== "full") return badRequest('mode must be "page" or "full"');
  const pin = readTab(body);
  if (pin instanceof Response) return pin;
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
