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

/** The browser-facing pieces the see routes use; tests swap them so no test reaches a real browser. */
export const seeApi: { cdp: CdpRunner; see: () => SeeRunner } = {
  cdp: defaultCdpRunner,
  see: () => seeAsJson(),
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
