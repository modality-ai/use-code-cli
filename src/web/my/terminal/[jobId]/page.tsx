import TerminalApp from "./TerminalApp.client";
import { loadTerminalOwner, type TerminalOwner } from "../terminal-owner";
import { terminalLocation, type TerminalNotice } from "../terminal-breadcrumb";
import { listJobs } from "../../../../lib/pty";
import { findPtyLaunchForSession } from "../../../../lib/session-pty-id";

export interface TerminalPageProps {
  jobId?: string;
  /** The session this job belongs to, for the breadcrumb; null when none. */
  owner?: TerminalOwner | null;
  /** This page's path + search, the app shell's key for the way back. */
  location?: string;
  /** Set instead of a jobId when the URL's target has no web terminal. */
  notice?: TerminalNotice;
}

export default function TerminalPage({ jobId, owner, location, notice }: TerminalPageProps) {
  return <TerminalApp jobId={jobId ?? ""} owner={owner ?? null} location={location} notice={notice} />;
}

interface TerminalLoadDeps {
  loadOwner: typeof loadTerminalOwner;
  /** True when `id` is a pty job id as-is. */
  isJobId: (id: string) => Promise<boolean>;
  findPtyLaunchForSession: typeof findPtyLaunchForSession;
}

async function isKnownJobId(id: string): Promise<boolean> {
  try {
    return (await listJobs()).some((job) => job.jobId === id);
  } catch {
    // An unreadable job list must not hide a session the resolver can find.
    return false;
  }
}

/**
 * The URL's segment is a pty job id, or a session (sessionId, name or pid, as
 * `use-code-cli session` takes them) resolved to the job it runs in. The
 * loader cannot redirect, so a resolved session renders under its own URL
 * with the job id it maps to.
 */
export async function loadData(
  props?: {
    params?: Record<string, string>;
    jobId?: string;
    request?: Request;
  },
  deps: Partial<TerminalLoadDeps> = {},
): Promise<TerminalPageProps> {
  const target = props?.jobId || props?.params?.jobId || "";
  const location = terminalLocation(props?.request?.url, target);
  const loadOwner = deps.loadOwner ?? loadTerminalOwner;
  if (!target || (await (deps.isJobId ?? isKnownJobId)(target))) {
    return { jobId: target, owner: await loadOwner(target), location };
  }

  const resolved = await (deps.findPtyLaunchForSession ?? findPtyLaunchForSession)(target);
  if ("error" in resolved) return { jobId: "", owner: null, location, notice: { kind: "error", message: resolved.error } };
  const { session, pty } = resolved;
  const owner: TerminalOwner = { name: String(session.name || session.sessionId), sessionId: session.sessionId };
  if (pty?.jobId) return { jobId: pty.jobId, owner, location };
  return { jobId: "", owner, location, notice: { kind: "no-pty", ...owner, online: session.online } };
}
