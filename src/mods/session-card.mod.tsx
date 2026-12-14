import React from "react";
import { SessionCard } from "./session-card";
import { SessionsContext } from "../lib/web/layout-screen";

/**
 * A session card of the /my/sessions list.
 * Props: { name?, hero?, status?, cwd?, lastPrompt? }.
 */
export default function SessionCardMod({ props }: { props: Record<string, unknown> }) {
  const s = (k: string) => (typeof props[k] === "string" ? (props[k] as string) : undefined);
  // A lone card on a mounted page still gets the page's controls when the
  // card it names is in the feed; the static preview has no feed and no controls.
  const feed = React.useContext(SessionsContext);
  const row = feed?.sessions.find(
    (x) => (s("name") && x.name === s("name")) || (x.sessionId && x.sessionId === props.sessionId),
  );
  const st = row ? feed?.stopState?.(row) : undefined;
  return (
    <SessionCard
      name={s("name")}
      hero={s("hero")}
      launchedBy={props.launchedBy === "pty" ? "pty" : null}
      status={s("status")}
      cwd={s("cwd")}
      lastPrompt={s("lastPrompt")}
      onStop={row && feed?.stop ? () => feed.stop!(row) : undefined}
      stopPending={st?.pending}
      stopError={st?.error}
    />
  );
}
