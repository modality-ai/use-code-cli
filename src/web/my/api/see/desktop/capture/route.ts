import { parseDisplay, parseRegion } from "../../../../../../lib/desktop-capture";
import { imageSize } from "../../../../../../lib/image-size";
import { abortedResponse, badRequest, discardCapture, readBody, seeApi } from "../../see-runner";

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
 *
 * `pixels` (the PNG's width/height) is added here rather than read from the
 * image in the picker: the route knows the file it just wrote, so there is one
 * source of truth for the size the editor and editLimit use - and it is
 * testable without a browser. It is read from the IHDR, so nothing is decoded.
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
  // A one-shot screencapture: never started for an aborted request, deleted if aborted meanwhile.
  if (request.signal.aborted) return abortedResponse();
  const result = await seeApi.desktop()({ ...(region !== undefined ? { region } : {}), ...(display !== undefined ? { display } : {}) });
  if (request.signal.aborted) {
    if (result.success) discardCapture(result.data.path);
    return abortedResponse();
  }
  if (!result.success) return Response.json({ success: false, error: result.message, code: result.code });
  // Undefined when the file is unreadable or not a PNG/JPEG: omit the field
  // rather than send a fake 0x0 (the picker treats a missing size as unknown).
  const pixels = imageSize(result.data.path);
  return Response.json({ success: true, data: pixels ? { ...result.data, pixels } : result.data });
}
