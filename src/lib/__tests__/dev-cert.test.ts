import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import selfsigned from "selfsigned";
import { devCertDir, ensureDevCert, spkiSha256 } from "../dev-cert";

const root = mkdtempSync(join(tmpdir(), "dev-cert-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const freshDir = () => join(root, `c${n++}`);

describe("ensureDevCert", () => {
  it("lives under the HOME-aware state dir", () => {
    expect(devCertDir()).toBe(join(process.env.HOME!, ".use-code-cli", "dev-cert"));
  });

  it("generates a private key (0600) and cert, leaving no tmp files, then reuses them", async () => {
    const dir = freshDir();
    const first = await ensureDevCert(dir);
    const second = await ensureDevCert(dir);
    expect([first.generated, second.generated]).toEqual([true, false]);
    expect([second.key, second.cert, second.spkiSha256]).toEqual([first.key, first.cert, first.spkiSha256]);
    expect(statSync(first.keyPath).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir).sort()).toEqual(["cert.pem", "key.pem"]);
    expect(first.spkiSha256).toMatch(/^[A-Za-z0-9+/]{43}=$/);
  });

  it("regenerates when the cached pair is unusable (garbage or key/cert mismatch)", async () => {
    const garbage = freshDir();
    const cached = await ensureDevCert(garbage);
    writeFileSync(cached.certPath, "not a cert");
    expect((await ensureDevCert(garbage)).generated).toBe(true);

    // A concurrent writer left another pair's key beside this cert.
    const mismatched = freshDir();
    const pair = await ensureDevCert(mismatched);
    const other = await selfsigned.generate(undefined, { keyType: "ec", curve: "P-256", algorithm: "sha256" });
    writeFileSync(pair.keyPath, other.private);
    const healed = await ensureDevCert(mismatched);
    expect([healed.generated, healed.spkiSha256 === spkiSha256(pair.cert)]).toEqual([true, false]);
  });
});
