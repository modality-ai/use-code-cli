import React from "react";
import { SessionCard } from "./session-card";

/**
 * A session card of the /my/sessions list.
 * Props: { name?, hero?, status?, cwd?, lastPrompt? }.
 */
export default function SessionCardMod({ props }: { props: Record<string, unknown> }) {
  const s = (k: string) => (typeof props[k] === "string" ? (props[k] as string) : undefined);
  return <SessionCard name={s("name")} status={s("status")} cwd={s("cwd")} lastPrompt={s("lastPrompt")} />;
}
