import { readSessions, type SessionInfo } from "./sessions";
import { sameProject } from "./session-create";
import { isSessionId } from "./session-id";

export interface WaitForSpawnedSessionInput {
  expectedId: string;
  expectedName?: string;
  projectCwd: string;
  projectDir: string;
  timeoutMs?: number;
  logPath?: string;
  readSessions?: (includeOffline: boolean) => Promise<SessionInfo[]>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  pollIntervalMs?: number;
}

export interface WaitForSpawnedSessionResult {
  success: boolean;
  session?: SessionInfo;
  message?: string;
  logPath?: string;
}

export async function waitForSpawnedSession(
  input: WaitForSpawnedSessionInput,
): Promise<WaitForSpawnedSessionResult> {
  const timeoutMs = input.timeoutMs ?? 15000;
  const pollIntervalMs = input.pollIntervalMs ?? 100;
  const now = input.now ?? (() => Date.now());
  const sleep = input.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const read = input.readSessions ?? ((inc: boolean) => readSessions(inc));

  const start = now();
  const deadline = start + timeoutMs;
  let iterations = 0;
  let lastNow = start;
  while (iterations < 10000) {
    iterations += 1;
    const sessions = await read(true);
    // Some agent CLIs ignore --session-id and choose their own id; the freshly
    // spawned session is still identifiable by name in this project.
    const spawned = (s: SessionInfo): boolean =>
      s.sessionId === input.expectedId ||
      (input.expectedName !== undefined && s.name === input.expectedName);
    const match = sessions.find(
      (s) =>
        spawned(s) &&
        s.online === true &&
        sameProject(s, input.projectCwd, input.projectDir),
    );
    if (match) {
      return { success: true, session: match, logPath: input.logPath };
    }
    const currentNow = now();
    if (currentNow >= deadline) {
      break;
    }
    await sleep(pollIntervalMs);
    const nextNow = now();
    if (nextNow <= currentNow && nextNow <= lastNow) {
      break;
    }
    lastNow = nextNow;
  }

  return {
    success: false,
    message: `Timed out waiting for spawned session ${input.expectedId} after ${timeoutMs}ms`,
    logPath: input.logPath,
  };
}

interface FindExistingSessionInput {
  projectCwd: string;
  projectDir: string;
  name: string;
  id?: string;
  sessions?: SessionInfo[];
}

interface FindExistingSessionResult {
  found: boolean;
  session?: SessionInfo;
  reason?: "id-found" | "name-found" | "not-found" | "id-conflict";
}

export async function findExistingSession(
  input: FindExistingSessionInput,
): Promise<FindExistingSessionResult> {
  const { projectCwd, projectDir, name, id } = input;
  const all = input.sessions ?? (await readSessions(true));
  const inProject = all.filter((s) => sameProject(s, projectCwd, projectDir));

  if (id !== undefined && id !== "") {
    const idMatch = inProject.find((s) => s.sessionId === id);
    if (idMatch) {
      return { found: true, session: idMatch, reason: "id-found" };
    }
    const nameMatches = inProject.filter((s) => s.name === name);
    if (nameMatches.length > 0) {
      return { found: false, reason: "id-conflict" };
    }
    return { found: false, reason: "not-found" };
  }

  // A name may be a session id. One that matches no session of this project
  // is treated as a plain name.
  if (isSessionId(name)) {
    const idMatch = inProject.find((s) => s.sessionId === name.toLowerCase());
    if (idMatch) return { found: true, session: idMatch, reason: "id-found" };
  }

  const nameMatches = inProject.filter((s) => s.name === name);
  if (nameMatches.length === 0) {
    return { found: false, reason: "not-found" };
  }
  if (nameMatches.length === 1) {
    return { found: true, session: nameMatches[0], reason: "name-found" };
  }
  const sorted = [...nameMatches].sort((a, b) => {
    const onlineDiff = Number(b.online === true) - Number(a.online === true);
    if (onlineDiff !== 0) return onlineDiff;
    const ua = a.updatedAt ?? 0;
    const ub = b.updatedAt ?? 0;
    if (ub !== ua) return ub - ua;
    return String(a.sessionId ?? "").localeCompare(String(b.sessionId ?? ""));
  });
  return { found: true, session: sorted[0], reason: "name-found" };
}
