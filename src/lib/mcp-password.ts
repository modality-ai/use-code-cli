/**
 * MCP endpoint password, derived from the webauthn secret.
 *
 *   password = base64url(HMAC-SHA256(webauthn-secret, "mcp-password:" + salt))
 *
 * The salt is random and lives in `~/.use-code-cli/mcp-salt` (0600). It is
 * useless without the secret, so it is the only thing stored: verification
 * recomputes the password from the secret each time. Resetting writes a new
 * salt, which changes the password and invalidates the old one immediately.
 * The salt is re-read on every check, so a reset from the CLI reaches a
 * running server without a restart.
 *
 * No salt means no password has been set yet: every MCP request is refused
 * until `use-code-cli mcp --reset-password` runs (locked by default).
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeFileAtomicSync } from "./atomic-write";
import { useCodeCliDir } from "./state-paths";
import { getSecret } from "./web/auth";

export const MCP_RESET_HINT = "run: use-code-cli mcp --reset-password";

function saltPath(): string {
  return join(useCodeCliDir(), "mcp-salt");
}

async function readSalt(): Promise<string | null> {
  try {
    const salt = (await readFile(saltPath(), "utf8")).trim();
    return salt || null;
  } catch {
    return null;
  }
}

async function derivePassword(salt: string): Promise<Buffer> {
  return createHmac("sha256", await getSecret()).update(`mcp-password:${salt}`).digest();
}

/** Writes a new salt and returns the new password. The old password stops working. */
export async function resetMcpPassword(): Promise<string> {
  const salt = randomBytes(16).toString("base64url");
  const path = saltPath();
  await mkdir(dirname(path), { recursive: true });
  writeFileAtomicSync(path, salt, 0o600);
  return (await derivePassword(salt)).toString("base64url");
}

type McpPasswordCheck = "ok" | "not-set" | "invalid";

export async function checkMcpPassword(token: string | null | undefined): Promise<McpPasswordCheck> {
  const salt = await readSalt();
  if (!salt) return "not-set";
  if (!token) return "invalid";
  // Compare the encoded text, not decoded bytes: base64 decoding skips stray
  // characters, so different strings could decode to the same bytes.
  const given = Buffer.from(token, "utf8");
  const expected = Buffer.from((await derivePassword(salt)).toString("base64url"), "utf8");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return "invalid";
  return "ok";
}

export function bearerToken(header: string | null | undefined): string | null {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? "");
  return match ? match[1]! : null;
}
