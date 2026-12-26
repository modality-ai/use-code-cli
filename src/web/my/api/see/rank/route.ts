import { onTab, rankElements } from "../../../../../lib/see-pick";
import { abortedResponse, badRequest, readBody, readTab, requestCdp } from "../see-runner";

/** A screenful of list rows is ~20-50; the cap keeps one eval's ranking cost bounded. */
const MAX_RANK_ROWS = 200;

/**
 * POST /my/api/see/rank {is:[i,...], tab?} -> {rows:[{i, tag, selector, kind, matchCount} | {i, miss:true}]}
 * (§3c element list): selectors for the visible rows in one eval, no verify.
 * Indices are dump rows from the same pick-capture; `miss` means the DOM changed.
 */
export async function POST(request: Request): Promise<Response> {
  const body = await readBody(request);
  const { is } = body;
  if (!Array.isArray(is) || is.length === 0) return badRequest("is must be a non-empty array of node indexes");
  if (is.length > MAX_RANK_ROWS) return badRequest(`is takes at most ${MAX_RANK_ROWS} node indexes`);
  if (!is.every((i) => Number.isInteger(i) && i >= 0)) return badRequest("every entry of is must be a node index");
  const tab = readTab(body);
  if (tab instanceof Response) return tab;
  const cdp = requestCdp(request);
  const result = await onTab(cdp, tab, () => rankElements(cdp, is as number[]));
  if (request.signal.aborted) return abortedResponse();
  return Response.json(result);
}
