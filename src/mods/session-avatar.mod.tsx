import React from "react";
import Avatar from "../web/my/session/[name]/Avatar.client";

/**
 * The session's avatar: hero initial (or >_) plus the status dot.
 * Props: { hero?: string, status?: string }.
 */
export default function SessionAvatar({ props }: { props: Record<string, unknown> }) {
  const hero = typeof props.hero === "string" ? props.hero : undefined;
  const status = typeof props.status === "string" ? props.status : undefined;
  return <Avatar hero={hero} status={status} />;
}
