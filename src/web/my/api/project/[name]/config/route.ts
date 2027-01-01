import { readProjects, findProject, type ProjectInfo } from "../../../../../../lib/projects";
import { readJsonBody } from "../../../../../../lib/web/request";
import { resolveConfigSetting } from "../../../../../../lib/stores/helper/config-setting";
import {
  getProjectConfig,
  getProjectSettings,
  setProjectConfigAsync,
  unsetProjectConfigKeysAsync,
  type ProjectPoEntry,
} from "../../../../../../lib/stores/project-store";

type UnknownRecord = Record<string, unknown>;

type ValidationResult =
  | { ok: true; config: ProjectPoEntry }
  | { ok: false; error: string };

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nameFromRequest(request: Request): string {
  try {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    const idx = parts.indexOf("project");
    const seg = parts[idx + 1];
    if (idx >= 0 && seg) return decodeURIComponent(seg);
  } catch {}
  return "";
}

function onlyMatch(matches: ProjectInfo[]): ProjectInfo | undefined {
  return matches.length === 1 ? matches[0] : undefined;
}

/** INFO: The stored config as saved, plus `effective`: the po and the absolute sddDir in use, and where that sddDir comes from. */
function configData({ dir, cwd }: ProjectInfo) {
  const { po, sddDir } = getProjectSettings(dir, cwd);
  return { ...getProjectConfig(dir), effective: { po: po.effective, sddDir: sddDir.effective, sddDirSource: sddDir.source } };
}

/** INFO: A blank po, agentBin or sddDir removes the stored key, so the default applies; a key left out of the body is kept. */
async function saveConfig(dir: string, config: ProjectPoEntry): Promise<void> {
  const values = { ...config };
  const cleared = (["po", "agentBin", "sddDir"] as const).filter(
    (key) => values[key] !== undefined && resolveConfigSetting(values[key], "").isDefault,
  );
  for (const key of cleared) delete values[key];
  if (Object.keys(values).length > 0) await setProjectConfigAsync(dir, values);
  if (cleared.length > 0) await unsetProjectConfigKeysAsync(dir, cleared);
}

export function validateConfig(body: unknown): ValidationResult {
  if (!isRecord(body)) {
    return { ok: false, error: "config must be an object" };
  }
  const cfg: ProjectPoEntry = {};
  if (body.dir !== undefined) {
    if (typeof body.dir !== "string") return { ok: false, error: "dir must be a string" };
    cfg.dir = body.dir;
  }
  if (body.cwd !== undefined) {
    if (typeof body.cwd !== "string") return { ok: false, error: "cwd must be a string" };
    cfg.cwd = body.cwd;
  }
  if (body.sessions !== undefined) {
    if (typeof body.sessions !== "number" || !Number.isFinite(body.sessions)) return { ok: false, error: "sessions must be a number" };
    cfg.sessions = body.sessions;
  }
  if (body.active !== undefined) {
    if (typeof body.active !== "number" || !Number.isFinite(body.active)) return { ok: false, error: "active must be a number" };
    cfg.active = body.active;
  }
  if (body.updatedAt !== undefined) {
    if (body.updatedAt !== null && typeof body.updatedAt !== "string" && typeof body.updatedAt !== "number") {
      return { ok: false, error: "updatedAt must be string, number, or null" };
    }
    cfg.updatedAt = body.updatedAt;
  }
  if (body.path !== undefined) {
    if (typeof body.path !== "string") return { ok: false, error: "path must be a string" };
    cfg.path = body.path;
  }
  if (body.agentBin !== undefined) {
    if (typeof body.agentBin !== "string") return { ok: false, error: "agentBin must be a string" };
    cfg.agentBin = body.agentBin;
  }
  if (body.sddDir !== undefined) {
    if (typeof body.sddDir !== "string") return { ok: false, error: "sddDir must be a string" };
    cfg.sddDir = body.sddDir;
  }
  if (body.po !== undefined) {
    if (typeof body.po !== "string") return { ok: false, error: "po must be a string" };
    cfg.po = body.po;
  }
  return { ok: true, config: cfg };
}

async function handle(request: Request): Promise<Response> {
  const body: unknown = await readJsonBody(request);
  const name = nameFromRequest(request).trim();
  if (!name) return Response.json({ success: false, error: "missing name" }, { status: 400 });

  const validation = validateConfig(body);
  if (!validation.ok) {
    return Response.json({ success: false, error: validation.error }, { status: 400 });
  }

  const projects = await readProjects();
  const matches = findProject(projects, name);
  const project = onlyMatch(matches);
  if (!project) {
    if (matches.length > 1) return Response.json({ success: false, error: "ambiguous project" }, { status: 400 });
    return Response.json({ success: false, error: "project not found" }, { status: 404 });
  }

  try {
    await saveConfig(project.dir, validation.config);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Response.json({ success: false, error: message }, { status: 500 });
  }

  return Response.json({ success: true, data: configData(project) });
}

export async function POST(request: Request): Promise<Response> {
  return handle(request);
}

export async function PUT(request: Request): Promise<Response> {
  return handle(request);
}

export async function GET(request: Request): Promise<Response> {
  const name = nameFromRequest(request);
  if (!name) return Response.json({ success: false, error: "missing name" }, { status: 400 });
  const projects = await readProjects();
  const matches = findProject(projects, name);
  const match = onlyMatch(matches);
  if (!match) {
    const ambiguous = matches.length > 1;
    return Response.json(
      { success: false, error: ambiguous ? "ambiguous project" : "project not found" },
      { status: ambiguous ? 400 : 404 },
    );
  }
  return Response.json({ success: true, data: configData(match) });
}
