import { seeCommand, type SeeDeps } from "../../../../scripts/commands/see";
import { defaultCdpRunner, type CdpRunner, type SeeRunner } from "../../../../lib/see-pick";

/**
 * `see` in-process in JSON mode: the same code path as `use-code-cli see --json`
 * (uploads copy, MAX_UPLOAD_BYTES, error codes) without printing the prompt.
 */
export function seeAsJson(deps: SeeDeps = {}): SeeRunner {
  const run = seeCommand.create!({ ...deps, isJsonMode: () => true });
  return (args) => run(args);
}

/**
 * `see --desktop [--region]` in-process in JSON mode: one desktop capture into
 * uploads, returning the [image: …] marker plus its data (see the CLI path).
 */
export function desktopSeeAsJson(deps: SeeDeps = {}) {
  const run = seeCommand.create!({ ...deps, isJsonMode: () => true });
  return (region?: string) => run({ desktop: true, ...(region ? { region } : {}), quiet: true });
}

/** The browser-facing pieces the see routes use; tests swap them so no test reaches a real browser. */
export const seeApi: { cdp: CdpRunner; see: () => SeeRunner; desktop: () => ReturnType<typeof desktopSeeAsJson> } = {
  cdp: defaultCdpRunner,
  see: () => seeAsJson(),
  desktop: () => desktopSeeAsJson(),
};

/** Request body as an object; anything unparsable becomes {} so validation reports it. */
export async function readBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const body = await request.json();
    return body && typeof body === "object" && !Array.isArray(body) ? body : {};
  } catch {
    return {};
  }
}

export function badRequest(error: string): Response {
  return Response.json({ success: false, error, code: "invalid-args" }, { status: 400 });
}
