import { parseDisplay, parseRegion } from "../../../../../../lib/desktop-capture";
import { badRequest, readBody, seeApi } from "../../see-runner";

/**
 * POST /my/api/see/desktop/capture {region?, display?} -> one desktop capture
 * saved to uploads, as see's JSON `data` (marker, path, url, prompt), or its
 * verbatim message as `error` plus a `code` (unsupported, unreachable, too-large, …).
 *
 * `display` is screencapture's -D number (1 = main, the default); a `region`
 * is relative to that display (see --display --region).
 *
 * The streaming route is for looking; this is the one image the Desktop tab
 * actually appends to the message.
 */
export async function POST(request: Request): Promise<Response> {
  const body = await readBody(request);
  const { region, display: rawDisplay } = body;
  if (region !== undefined && typeof region !== "string") return badRequest("region must be a string");
  if (region !== undefined && !parseRegion(region)) {
    return badRequest(`Invalid region "${region}": use x,y,w,h in whole points with a non-zero size.`);
  }
  const display = rawDisplay === undefined ? undefined : parseDisplay(rawDisplay);
  if (display === null) return badRequest("display must be a positive whole number (1 is the main display)");
  const result = await seeApi.desktop()({ ...(region !== undefined ? { region } : {}), ...(display !== undefined ? { display } : {}) });
  if (!result.success) return Response.json({ success: false, error: result.message, code: result.code });
  return Response.json({ success: true, data: result.data });
}
