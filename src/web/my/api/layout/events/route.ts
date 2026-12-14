import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { sseResponse } from "../../../../../lib/sse";
import { layoutsDir, loadUiConfig, settingsPath } from "../../../../../lib/layout/config";

/** Dev mode watches the layout files; a deployed server loads once (Q3). */
const isDev = () => process.env.NODE_ENV !== "production";

/**
 * SSE stream of the active layout.
 *
 * Connect push carries the whole config ({ layout, theme, error?, errorPath? }).
 * Dev mode also follows ~/.use-code-cli/layouts (fs.watch + debounce, through
 * the shared sseResponse) and polls settings.json's mtime, so saving a layout
 * file or switching the active layout redraws the page within a second.
 * Watching only layouts/ keeps every other state write (push inbox, schedule,
 * projects) from re-pushing the layout. Production sends the connect push and
 * then only keeps the stream open: the layout is applied on page load (Q3).
 */
export async function GET(request: Request): Promise<Response> {
  const dev = isDev();
  if (dev) {
    // The directory must exist before fs.watch can watch it.
    try {
      mkdirSync(dirname(settingsPath()), { recursive: true });
      mkdirSync(layoutsDir(), { recursive: true });
    } catch {}
  }
  return sseResponse(request, {
    payload: () => loadUiConfig(),
    watchDirs: dev ? [layoutsDir()] : [],
    // Only layout files matter; editor swap files and unrelated writes skip.
    watchFilter: (filename) => filename === null || /\.(json|error)$/.test(filename),
    // A settings change (active layout, theme) has no watcher here: the 1s
    // poll re-pushes the config, and the client re-renders only on change.
    pollIntervalMs: dev ? 1000 : 0,
    debounceMs: 200,
  });
}

/** POST alias: the browser cannot use EventSource for a tunnel-safe stream. */
export async function POST(request: Request): Promise<Response> {
  return GET(request);
}
