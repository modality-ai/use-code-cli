import React from "react";
import { aiTool } from "../../../scripts/index";
import SessionsApp, { Session } from "./SessionsApp.client";

export interface SessionsPageProps {
  initial: Session[];
}

export default function SessionsPage(props: SessionsPageProps) {
  const initial = Array.isArray(props?.initial) ? props.initial : [];
  return <SessionsApp initial={initial} />;
}

export async function loadData(): Promise<SessionsPageProps> {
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
