import { onTab } from "../../../../../lib/see-pick";
import { abortedResponse, badRequest, discardCapture, pageSource, readBody, readTab, requestCdp, seeApi, withReconnect } from "../see-runner";

/**
 * POST /my/api/see/capture {selector?, full?, tab?} -> see's JSON `data`, or its
 * verbatim message as `error` plus a `code` (not-found, zero-size,
 * not-rendered, no-image, too-large, unreachable, …) so the picker can show
 * S6 / S8e / S8b / S8c / S8d / S8a without parsing text. `tab` (the shown
 * capture's tab) is brought to the front first, as Rescan does; a picture taken
 * while another tab came to the front is deleted, never returned.
 */
export async function POST(request: Request): Promise<Response> {
  const body = await readBody(request);
  const { selector, full } = body;
  if (selector !== undefined && typeof selector !== "string") return badRequest("selector must be a string");
  if (full !== undefined && typeof full !== "boolean") return badRequest("full must be a boolean");
  const tab = readTab(body);
  if (tab instanceof Response) return tab;
  // One screenshot: it cannot be stopped midway (see runs it in-process), so an
  // aborted request never starts it, and one aborted while it ran is deleted.
  if (request.signal.aborted) return abortedResponse();
  const shoot = () => seeApi.see()({ ...(selector !== undefined ? { selector } : {}), full: full === true });
  const result = await withReconnect(() =>
    onTab(requestCdp(request), tab, shoot, { bring: true, drop: (r) => { if (r.success) discardCapture(r.data.path); } }));
  if (request.signal.aborted) {
    if (result.success) discardCapture(result.data.path);
    return abortedResponse();
  }
  if (!result.success) return Response.json({ success: false, error: "message" in result ? result.message : result.error, code: result.code });
  // A page/full capture of this app's own page carries the folder that renders it.
  const source = pageSource(request, result.data.pageUrl);
  return Response.json({ success: true, data: source ? { ...result.data, source } : result.data });
}
