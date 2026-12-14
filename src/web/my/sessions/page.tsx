import React from "react";
import SessionsApp, { Session } from "./SessionsApp.client";
import { wantsLayoutPreview } from "../../../lib/web/layout-preview";
import { loadScreenLayout } from "../../../lib/web/layout-screen";
import { fetchSessions } from "../../../lib/live";

export interface SessionsPageProps {
  initial: Session[];
  /** ?layout=default (kept for old links): render the layout.
   *  ?layout=default without data is the static preview (demo props). */
  layoutPreview?: boolean;
  /** The active layout, loaded on the server for the layout renderer. */
  layout?: unknown;
  layoutError?: string;
}

/**
 * One client root for the route: SessionsApp renders the layout tree, so the
 * server and the browser render the same component and hydration matches.
 */
export default function SessionsPage(props: SessionsPageProps) {
  return (
    <SessionsApp
      initial={Array.isArray(props?.initial) ? props.initial : []}
      layout={props?.layout as never}
      layoutError={props?.layoutError}
    />
  );
}

/** The layout's sessions-list props from a session listing. */
export function sessionsBlockProps(sessions: Session[]): Record<string, Record<string, unknown>> {
  return {
    "sessions-list": {
      heading: "Sessions",
      // Only the fields the card shows, so the boot payload stays small.
      sessions: sessions.map((s) => ({
        name: s.name,
        // Identity cues the card draws: the PO tag needs hero, the terminal
        // pill needs launchedBy.
        hero: s.hero,
        launchedBy: s.launchedBy,
        status: s.status,
        cwd: s.cwd,
        lastPrompt: s.lastPrompt,
      })),
    },
  };
}

export async function loadData(props?: { request?: Request }): Promise<SessionsPageProps> {
  const search = props?.request?.url ? new URL(props.request.url).search : "";
  // The static preview: ?layout=default draws the default tree's demo props.
  if (wantsLayoutPreview(search)) return { initial: [], layoutPreview: true };
  // One listing, injected into the layout as the sessions-list block's props.
  // `fresh` skips the 1s shared cache (a server render must not show a list up
  // to a second old) and refreshes it.
  const sessions = (await fetchSessions({ fresh: true })) as Session[];
  const { layout, error } = loadScreenLayout("sessions", sessionsBlockProps(sessions));
  return { initial: sessions, layout, layoutError: error };
}
