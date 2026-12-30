import { focusedTabIndex, focusedTabUrl, listTabs } from "../../../../../lib/see-pick";
import { abortedResponse, requestCdp, withReconnect, seeSignal } from "../see-runner";

/**
 * POST /my/api/see/tabs -> {success:true, data:{tabs, focused, focusedUrl}}
 * (selector-picker-tab-selector §5.1). `tabs` is parsed from `tab --json`; the
 * focused row's URL comes from `get url` once, never per row. A browser that
 * can't be reached is {success:false, code:"unreachable", error:<verbatim>}.
 */
export async function POST(request: Request): Promise<Response> {
  const cdp = requestCdp(request);
  const tabs = await withReconnect(() => listTabs(cdp));
  if (seeSignal(request).aborted) return abortedResponse();
  if (!tabs.success) return Response.json({ success: false, error: tabs.error, code: tabs.code });
  const focused = focusedTabIndex(tabs.value);
  const focusedUrl = focused === null ? null : await focusedTabUrl(cdp);
  if (seeSignal(request).aborted) return abortedResponse();
  return Response.json({ success: true, data: { tabs: tabs.value, focused, focusedUrl } });
}
