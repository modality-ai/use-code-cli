import { desktopCaptureSupported, listDisplays, type DisplayInfo } from "../../../../../../lib/desktop-capture";

export interface DisplaysDeps {
  platform: () => string;
  list: () => Promise<DisplayInfo[]>;
}

const defaultDeps: DisplaysDeps = { platform: () => process.platform, list: () => listDisplays() };

/**
 * GET /my/api/see/desktop/displays -> { displays: [{ index, name, width, height, origin }] }
 * for the Desktop tab's "Capture screen" menu. `index` is screencapture's -D
 * number; `origin` is null when the display's position could not be read (a
 * region cannot be selected on it). An unreadable system_profiler is an empty
 * list, not an error; other platforms are 501 like the stream.
 */
export async function listDisplaysResponse(deps: DisplaysDeps = defaultDeps): Promise<Response> {
  if (!desktopCaptureSupported(deps.platform())) {
    return Response.json({ success: false, error: "Desktop capture needs macOS screencapture." }, { status: 501 });
  }
  return Response.json({ success: true, displays: await deps.list().catch(() => []) });
}

export async function GET(): Promise<Response> {
  return listDisplaysResponse();
}
