import { onTab, pickElement, type PickRequest } from "../../../../../lib/see-pick";
import { abortedResponse, badRequest, readBody, readTab, requestCdp, withReconnect, seeSignal } from "../see-runner";

const isCoord = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * POST /my/api/see/pick {i?, x?, y?, keep?, tab?} -> {i, selector, kind, matchCount, tag, rect, verified, adjusted}
 * (selector-picker V3/V3a). x/y are document CSS px; send them on a click so
 * elementFromPoint verifies the pick, omit them for Parent/Child steps and
 * off-view list rows. keep:true (list picks, §3c) returns row i verify-only:
 * never adjusted to the element on top. `tab` is the captured tab: indexes and
 * points mean nothing on another page, so one in front is `tab-not-front`.
 */
export async function POST(request: Request): Promise<Response> {
  const body = await readBody(request);
  const { i, x, y, keep } = body;
  if (i !== undefined && !(Number.isInteger(i) && (i as number) >= 0)) return badRequest("i must be a node index");
  const hasPoint = x !== undefined || y !== undefined;
  if (hasPoint && !(isCoord(x) && isCoord(y))) return badRequest("x and y must both be numbers");
  if (i === undefined && !hasPoint) return badRequest("send a node index i, a point x/y, or both");
  if (keep !== undefined && typeof keep !== "boolean") return badRequest("keep must be a boolean");
  if (keep === true && i === undefined) return badRequest("keep needs the node index i it keeps");
  const pickRequest: PickRequest = {
    ...(i !== undefined ? { i: i as number } : {}),
    ...(hasPoint ? { x: x as number, y: y as number } : {}),
    ...(keep === true ? { keep: true } : {}),
  };
  const tab = readTab(body);
  if (tab instanceof Response) return tab;
  const cdp = requestCdp(request);
  const result = await withReconnect(() => onTab(cdp, tab, () => pickElement(cdp, pickRequest)));
  if (seeSignal(request).aborted) return abortedResponse();
  return Response.json(result);
}
