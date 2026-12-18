import { desktopCaptureSupported, parseDisplay, parsePositiveInt } from "../../../../../../lib/desktop-capture";
import { badRequest, readBody, seeApi } from "../../see-runner";

/**
 * POST /my/api/see/desktop/windows {display, space} -> the app windows on that
 * Space, front to back: { success, windows: [{ id, app, title, width, height }] },
 * or a plain-English `error` with code "unavailable" (no Swift compiler, the
 * private Space mapping changed, …) that the UI shows as the reason.
 * Read-only: nothing is switched or captured.
 */
export async function listSpaceWindowsResponse(body: Record<string, unknown>, platform: string = process.platform): Promise<Response> {
  if (!desktopCaptureSupported(platform)) return Response.json({ success: false, error: "Window capture needs macOS.", code: "unsupported" }, { status: 501 });
  const display = parseDisplay(body.display);
  const space = parsePositiveInt(body.space);
  if (display === null || space === null) return badRequest("display and space must be positive whole numbers");
  const r = await seeApi.spaceWindows({ display, space });
  return Response.json(r.success ? { success: true, windows: r.windows } : { success: false, error: r.error, code: r.code });
}

export async function POST(request: Request): Promise<Response> {
  return listSpaceWindowsResponse(await readBody(request));
}
