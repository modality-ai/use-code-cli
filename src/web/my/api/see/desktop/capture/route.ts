import { parseRegion } from "../../../../../../lib/desktop-capture";
import { badRequest, readBody, seeApi } from "../../see-runner";

/**
 * POST /my/api/see/desktop/capture {region?} -> one desktop capture saved to
 * uploads, as see's JSON `data` (marker, path, url, prompt), or its verbatim
 * message as `error` plus a `code` (unsupported, unreachable, too-large, …).
 *
 * The streaming route is for looking; this is the one image the Desktop tab
 * actually appends to the message.
 */
export async function POST(request: Request): Promise<Response> {
  const body = await readBody(request);
  const { region } = body;
  if (region !== undefined && typeof region !== "string") return badRequest("region must be a string");
  if (region !== undefined && !parseRegion(region)) {
    return badRequest(`Invalid region "${region}": use x,y,w,h in whole points with a non-zero size.`);
  }
  const result = await seeApi.desktop()(region);
  if (!result.success) return Response.json({ success: false, error: result.message, code: result.code });
  return Response.json({ success: true, data: result.data });
}
