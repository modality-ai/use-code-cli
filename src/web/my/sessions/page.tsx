import React from "react";
import { aiTool } from "../../../scripts/index";
import SessionsApp, { Session } from "./SessionsApp.client";
import { LayoutPreview, wantsLayoutPreview } from "../../../lib/web/layout-preview";

export interface SessionsPageProps {
  initial: Session[];
  /** ?layout=default: render the default layout instead of the hardcoded tree. */
  layoutPreview?: boolean;
}

export default function SessionsPage(props: SessionsPageProps) {
  const initial = Array.isArray(props?.initial) ? props.initial : [];
  if (props?.layoutPreview) return <LayoutPreview />;
  return <SessionsApp initial={initial} />;
}

export async function loadData(props?: { request?: Request }): Promise<SessionsPageProps> {
  if (wantsLayoutPreview(props?.request?.url ? new URL(props.request.url).search : "")) return { initial: [], layoutPreview: true };
  const result = (await aiTool.execute({ command: "sessions", json: true })) as { success?: boolean; data?: unknown[] };
  const sessions = Array.isArray(result?.data)
    ? result.data.map((s: any) => {
        if (s && typeof s.lastPrompt === "string") {
          const cleaned = String(s.lastPrompt)
            .replace(/<\/?cross-session-message[^>]*>/g, "")
            .replace(/<!-- use-code-cli:auto-reply[^>]*-->/g, "")
            .replace(/This came from another Claude session[\s\S]*$/g, "")
            .replace(/^Another Claude session sent a message:\n/, "")
            .trim();
          return { ...s, lastPrompt: cleaned };
        }
        return s;
      })
    : [];
  return { initial: sessions };
}
