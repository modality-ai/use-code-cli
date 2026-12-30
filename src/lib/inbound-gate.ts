import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { homeDir, isolateTestHome } from "./state-paths";

/**
 * Resolve the effective `crossSessionInbound` gate the way Claude Code 2.1.331
 * does: managed → `--settings` → user, then repo settings may only tighten;
 * invalid values fail closed. Read-only; `talk-permit` writes the user file.
 */

export const CROSS_SESSION_INBOUND = "crossSessionInbound";

const INBOUND_VALUES = ["accept", "hold", "refuse"] as const;
export type InboundValue = (typeof INBOUND_VALUES)[number];

/** The settings sources Claude Code consults, in precedence order. */
const INBOUND_SOURCES = ["policy", "flag", "user", "local", "project"] as const;
export type InboundSource = (typeof INBOUND_SOURCES)[number];

/** `invalid` means a value existed but was rejected, so it changes the gate. */
export type InboundDecidedBy = InboundSource | "invalid";

const STRICTNESS: Record<InboundValue, number> = { accept: 0, hold: 1, refuse: 2 };

const VALID = new Set<string>(INBOUND_VALUES);

export interface InboundReading {
  source: InboundSource;
  /** Settings file path; undefined for the `--settings` flag source. */
  path?: string;
  /** False when the file or the key is absent. */
  present: boolean;
  /** The valid value, when one is set. */
  value?: InboundValue;
  /** The key exists but its value is not accept/hold/refuse. */
  invalid?: boolean;
  /** The file exists but could not be read or parsed as a JSON object. */
  unreadable?: boolean;
}

export interface InboundGateResolution {
  /** The resolved explicit value, or null when no source sets one. */
  value: InboundValue | null;
  /** Which source decided it; null means "unset" (mode parity applies). */
  decidedBy: InboundDecidedBy | null;
  /** One line per source, in precedence order. */
  sources: InboundReading[];
  /** Human-readable notes about overrides and fallbacks. */
  notes: string[];
}

export interface GatePaths {
  policy: string;
  user: string;
  local: string;
  project: string;
  /** `--settings <file>`: not visible to an external process by default. */
  flag?: string;
}

export interface GateOptions {
  home?: string;
  cwd?: string;
  platform?: NodeJS.Platform;
  /** Overrides $CLAUDE_CONFIG_DIR / ~/.claude. */
  claudeDir?: string;
  /** Overrides the platform's managed settings directory. */
  managedDir?: string;
  /** `--settings <file>`, when the caller knows which file the session uses. */
  flag?: string;
}

/** Platform directory that holds managed-settings.json. */
function managedSettingsDir(platform: NodeJS.Platform = process.platform): string {
  switch (platform) {
    case "darwin":
      return "/Library/Application Support/ClaudeCode";
    case "win32":
      return "C:\\Program Files\\ClaudeCode";
    default:
      return "/etc/claude-code";
  }
}

/** The settings files an external process can see. */
export function gatePaths(options: GateOptions = {}): GatePaths {
  isolateTestHome();
  const home = options.home ?? homeDir();
  const cwd = options.cwd ?? process.cwd();
  const platform = options.platform ?? process.platform;
  const configDir = options.claudeDir ?? process.env.CLAUDE_CONFIG_DIR ?? join(home, ".claude");
  const managedDir = options.managedDir ?? managedSettingsDir(platform);
  return {
    policy: join(managedDir, "managed-settings.json"),
    user: join(configDir, "settings.json"),
    local: join(cwd, ".claude", "settings.local.json"),
    project: join(cwd, ".claude", "settings.json"),
    flag: options.flag,
  };
}

async function readSource(
  source: InboundSource,
  path: string | undefined,
): Promise<InboundReading> {
  if (path === undefined) return { source, present: false };

  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT"
      ? { source, path, present: false }
      : { source, path, present: true, unreadable: true };
  }
  if (text.trim() === "") return { source, path, present: false };

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { source, path, present: true, unreadable: true };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { source, path, present: true, unreadable: true };
  }

  const settings = parsed as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(settings, CROSS_SESSION_INBOUND)) {
    return { source, path, present: false };
  }
  const raw = settings[CROSS_SESSION_INBOUND];
  if (typeof raw === "string" && VALID.has(raw)) {
    return { source, path, present: true, value: raw as InboundValue };
  }
  return { source, path, present: true, invalid: true };
}

/**
 * Resolve the gate across every source. Pure except for reading the files.
 */
export async function resolveInboundGate(
  options: GateOptions = {},
): Promise<InboundGateResolution> {
  const paths = gatePaths(options);
  const sources = await Promise.all([
    readSource("policy", paths.policy),
    readSource("flag", paths.flag),
    readSource("user", paths.user),
    readSource("local", paths.local),
    readSource("project", paths.project),
  ]);
  const bySource = new Map(sources.map((s) => [s.source, s]));
  const notes: string[] = [];

  let value: InboundValue | undefined;
  let decidedBy: InboundDecidedBy | undefined;

  for (const source of ["policy", "flag", "user"] as const) {
    const reading = bySource.get(source);
    if (reading?.value !== undefined) {
      value = reading.value;
      decidedBy = source;
      break;
    }
  }

  // An equal non-accept value re-attributes the decision to the repo so the
  // output explains the hold.
  for (const source of ["local", "project"] as const) {
    const reading = bySource.get(source);
    const candidate = reading?.value;
    if (candidate === undefined) continue;
    if (STRICTNESS[candidate] > STRICTNESS[value ?? "accept"]) {
      value = candidate;
      decidedBy = source;
    } else if (
      candidate !== "accept" &&
      value !== undefined &&
      STRICTNESS[candidate] === STRICTNESS[value] &&
      decidedBy !== "policy"
    ) {
      decidedBy = source;
    }
  }

  // Invalid or unreadable values are warnings in Claude Code. A managed file
  // is special: an unrecognized value there is treated as the strictest policy.
  const managedProblem = bySource.get("policy")?.invalid || bySource.get("policy")?.unreadable;
  if (managedProblem) {
    value = "refuse";
    decidedBy = "policy";
    notes.push(
      `managed settings are ${bySource.get("policy")?.unreadable ? "unreadable" : "invalid"}; treated as refuse (fail-closed)`,
    );
  } else {
    const bad = sources.filter((s) => s.invalid || s.unreadable);
    if (bad.length > 0 && STRICTNESS[value ?? "accept"] < STRICTNESS.hold) {
      value = "hold";
      decidedBy = "invalid";
      const where = bad.map((s) => s.path || s.source);
      notes.push(`invalid or unreadable setting in ${where.join(", ")}; held (fail-closed)`);
    }
  }

  // Explain a tightening so a user is not surprised that their own value lost.
  if (decidedBy !== undefined && decidedBy !== "invalid") {
    const deciding = bySource.get(decidedBy);
    const user = bySource.get("user");
    if (deciding && user?.value && STRICTNESS[user.value] < STRICTNESS[deciding.value ?? "accept"]) {
      const tightenedBy = deciding.path ?? describeSource(deciding.source);
      notes.push(
        `your ${user.path} says ${user.value}, but ${tightenedBy} tightens it to ${deciding.value}`,
      );
    }
    if (deciding?.source === "policy") {
      notes.push("organization managed settings win; a user or repo value cannot loosen them");
    }
    if (deciding?.source === "project" || deciding?.source === "local") {
      notes.push("this repository may only tighten the gate, never loosen it");
    }
  }
  if (!paths.flag) {
    notes.push("the --settings flag source is not visible to this process and is not checked");
  }

  return { value: value ?? null, decidedBy: decidedBy ?? null, sources, notes };
}

function describeSource(source: InboundSource): string {
  switch (source) {
    case "policy":
      return "managed (organization)";
    case "flag":
      return "--settings flag";
    case "user":
      return "user (~/.claude/settings.json)";
    case "local":
      return "local (.claude/settings.local.json)";
    case "project":
      return "project (.claude/settings.json)";
  }
}

export function decidedLabel(resolution: InboundGateResolution): string {
  if (resolution.decidedBy === null) return "unset (mode parity applies)";
  if (resolution.decidedBy === "invalid") return "invalid value (held)";
  return describeSource(resolution.decidedBy);
}

/** Show the value that will actually gate inbound messages, not just the user file. */
export function formatGate(resolution: InboundGateResolution): string {
  const lines = [
    `${CROSS_SESSION_INBOUND}: ${resolution.value ?? "unset"} — decided by ${decidedLabel(resolution)}`,
  ];
  for (const reading of resolution.sources) {
    const state = reading.value
      ?? (reading.invalid ? "(invalid)" : reading.unreadable ? "(unreadable)" : "—");
    const path = reading.path ? `  ${reading.path}` : "";
    lines.push(`  ${describeSource(reading.source)}: ${state}${path}`);
  }
  for (const note of resolution.notes) lines.push(`  note: ${note}`);
  return lines.join("\n");
}
