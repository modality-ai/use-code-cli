import { createHash, createPrivateKey, createPublicKey, X509Certificate } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useCodeCliDir } from "./state-paths";

export interface DevCert {
  key: string;
  cert: string;
  keyPath: string;
  certPath: string;
  /** base64 sha256 of the public key (SPKI), for --ignore-certificate-errors-spki-list. */
  spkiSha256: string;
  /** True when this call generated the pair (nothing usable was cached). */
  generated: boolean;
}

/** Shared cert cache: ~/.use-code-cli/dev-cert (HOME-aware). */
export function devCertDir(): string {
  return join(useCodeCliDir(), "dev-cert");
}

export function spkiSha256(certPem: string): string {
  const spki = createPublicKey(certPem).export({ type: "spki", format: "der" });
  return createHash("sha256").update(spki).digest("base64");
}

/** The cached pair, or null when missing, unparsable, expired, or mismatched. */
function readCachedPair(keyPath: string, certPath: string): { key: string; cert: string } | null {
  try {
    const key = readFileSync(keyPath, "utf8");
    const cert = readFileSync(certPath, "utf8");
    const x509 = new X509Certificate(cert);
    if (Date.parse(x509.validTo) <= Date.now()) return null;
    // Two servers generating at once can interleave their renames and leave
    // one's key beside the other's cert; treat that as missing and regenerate.
    if (!x509.checkPrivateKey(createPrivateKey(key))) return null;
    return { key, cert };
  } catch {
    return null;
  }
}

/** tmp + rename so a concurrent reader never sees a half-written file. */
function writeAtomic(path: string, content: string, mode: number): void {
  const tmp = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  writeFileSync(tmp, content, { mode });
  renameSync(tmp, path);
}

/**
 * The dev server's self-signed TLS pair: reused from the cache when valid,
 * otherwise generated once (localhost, 127.0.0.1, ::1) and cached. Callers
 * serve the returned PEM strings, so this process always gets a matching pair
 * even if another server overwrites the cache concurrently.
 */
export async function ensureDevCert(dir: string = devCertDir()): Promise<DevCert> {
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  const cached = readCachedPair(keyPath, certPath);
  if (cached) return { ...cached, keyPath, certPath, spkiSha256: spkiSha256(cached.cert), generated: false };

  // Loaded only when a new pair is needed: selfsigned takes ~30ms to import.
  const { default: selfsigned } = await import("selfsigned");
  const pems = await selfsigned.generate([{ name: "commonName", value: "localhost" }], {
    keyType: "ec",
    curve: "P-256",
    algorithm: "sha256",
    extensions: [
      {
        name: "subjectAltName",
        altNames: [
          { type: 2, value: "localhost" },
          { type: 7, ip: "127.0.0.1" },
          { type: 7, ip: "::1" },
        ],
      },
    ],
  });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeAtomic(keyPath, pems.private, 0o600);
  writeAtomic(certPath, pems.cert, 0o644);
  return { key: pems.private, cert: pems.cert, keyPath, certPath, spkiSha256: spkiSha256(pems.cert), generated: true };
}
