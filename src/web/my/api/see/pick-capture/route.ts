import { pickCapture } from "../../../../../lib/see-pick";
import { badRequest, readBody, seeApi } from "../see-runner";

/**
 * POST /my/api/see/pick-capture {mode?: "page"|"full"} -> {capture, nodes, scrollAfter}
 * (selector-picker V1). Failures: {success:false, error, code} with see's codes
 * or "unreachable".
 */
export async function POST(request: Request): Promise<Response> {
  const body = await readBody(request);
  const mode = body.mode ?? "page";
  if (mode !== "page" && mode !== "full") return badRequest('mode must be "page" or "full"');
  const result = await pickCapture(mode, seeApi.cdp, seeApi.see());
  return Response.json(result);
}
