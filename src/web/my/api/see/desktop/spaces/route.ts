import { desktopCaptureSupported, listDisplays, type DisplayInfo } from "../../../../../../lib/desktop-capture";
import { listDisplaySpaces, readPermissions, type DisplaySpaces, type SpacePermissions } from "../../../../../../lib/desktop-spaces";

export interface SpacesRouteDeps {
  platform: () => string;
  displays: () => Promise<DisplayInfo[]>;
  spaces: (displays: DisplayInfo[]) => Promise<DisplaySpaces[]>;
  permissions: () => Promise<SpacePermissions>;
}

const defaultDeps: SpacesRouteDeps = {
  platform: () => process.platform,
  displays: () => listDisplays(),
  spaces: (displays) => listDisplaySpaces(displays),
  permissions: readPermissions,
};

/**
 * GET /my/api/see/desktop/spaces -> { displays: [{ index, name, width, height,
 * origin, spaces: [{ index, uuid, current, managedId }] }], permissions: {
 * screenRecording } } for the Desktop tab's screen/Space menu.
 *
 * Everything here is read-only (system_profiler, defaults export, an
 * osascript query that never prompts); nothing is switched. Unreadable
 * Spaces are `spaces: []`; a permission that cannot be read is null. Other
 * platforms are 501 like the stream.
 */
export async function listSpacesResponse(deps: SpacesRouteDeps = defaultDeps): Promise<Response> {
  if (!desktopCaptureSupported(deps.platform())) {
    return Response.json({ success: false, error: "Desktop capture needs macOS screencapture." }, { status: 501 });
  }
  const unknown: SpacePermissions = { screenRecording: null };
  const [displays, permissions] = await Promise.all([
    deps.displays().catch(() => [] as DisplayInfo[]),
    deps.permissions().catch(() => unknown),
  ]);
  const withSpaces = await deps.spaces(displays).catch(() => displays.map((d) => ({ ...d, spaces: [] })));
  return Response.json({ success: true, displays: withSpaces, permissions });
}

export async function GET(): Promise<Response> {
  return listSpacesResponse();
}
