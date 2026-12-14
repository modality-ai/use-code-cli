import SessionView from "./SessionView.client";
import { fetchSessionData, SessionData, SSR_TAIL_ENTRIES } from "./session-data";
import { LayoutPreview, wantsLayoutPreview } from "../../../../lib/web/layout-preview";

export interface SessionPageProps {
  name?: string;
  initial?: SessionData | null;
  /** ?layout=default: render the default layout instead of the hardcoded tree. */
  layoutPreview?: boolean;
}

// Next.js style: the page renders only the hydrated component; the server
// snapshot arrives as props from the generated wrapper.
export default function SessionPage(props: SessionPageProps) {
  const name = props?.name || "";
  const initial = props?.initial ?? null;
  if (props?.layoutPreview) return <LayoutPreview />;
  return <SessionView name={name} initial={initial} />;
}

export async function loadData(props?: { params?: Record<string, string>; name?: string; request?: Request }): Promise<SessionPageProps> {
  const name = props?.name || props?.params?.name || "";
  // The preview does not need the session snapshot: it renders the layout.
  if (wantsLayoutPreview(props?.request?.url ? new URL(props.request.url).search : "")) return { name, layoutPreview: true };
  const initial = name ? await fetchSessionData(name, { includeEntries: false, tailEntries: SSR_TAIL_ENTRIES, projectSize: true, peers: true }) : { success: false, error: "missing name" };
  return { name, initial };
}

