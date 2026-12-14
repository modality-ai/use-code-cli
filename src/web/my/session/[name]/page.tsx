import SessionView from "./SessionView.client";
import { fetchSessionData, SessionData, SSR_TAIL_ENTRIES } from "./session-data";
import { wantsLayoutPreview } from "../../../../lib/web/layout-preview";
import { loadScreenLayout } from "../../../../lib/web/layout-screen";
import { sessionBlockProps } from "./session-block-props";
import { fetchSessions } from "../../../../lib/live";
import type { LayoutDocument } from "../../../../lib/layout/types";

export interface SessionPageProps {
  name?: string;
  initial?: SessionData | null;
  /** ?layout=default (kept for old links): render the layout. */
  layoutPreview?: boolean;
  layout?: LayoutDocument;
  layoutError?: string;
}

/**
 * One client root for the route: SessionView renders the layout tree, so
 * server and browser render the same component and hydration matches.
 */
export default function SessionPage(props: SessionPageProps) {
  return (
    <SessionView
      name={props?.name || ""}
      initial={props?.initial ?? null}
      layout={props?.layout}
      layoutError={props?.layoutError}
    />
  );
}

export async function loadData(props?: { params?: Record<string, string>; name?: string; request?: Request }): Promise<SessionPageProps> {
  const name = props?.name || props?.params?.name || "";
  const search = props?.request?.url ? new URL(props.request.url).search : "";
  // One snapshot; peers come from one listing, read fresh (the shared cache
  // could be up to a second old) and shared with the rest.
  const listing = await fetchSessions({ fresh: true });
  const initial = name
    ? await fetchSessionData(name, { includeEntries: false, tailEntries: SSR_TAIL_ENTRIES, projectSize: true, peers: true, peersListing: listing })
    : { success: false, error: "missing name" };
  if (wantsLayoutPreview(search)) return { name };
  const { layout, error } = loadScreenLayout("session", sessionBlockProps(name, initial, initial?.data?.peers));
  return { name, initial, layout, layoutError: error };
}
