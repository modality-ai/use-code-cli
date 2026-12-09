import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureUploadsDir, isUploaded, uploadsDir } from "../uploads";

let originalDir: string | undefined;
let tmpRoot: string;

beforeEach(() => {
  originalDir = process.env.USE_CODE_CLI_UPLOADS_DIR;
  tmpRoot = mkdtempSync(join(tmpdir(), "uploads-"));
  process.env.USE_CODE_CLI_UPLOADS_DIR = join(tmpRoot, "uploads");
});

afterEach(() => {
  if (originalDir === undefined) delete process.env.USE_CODE_CLI_UPLOADS_DIR;
  else process.env.USE_CODE_CLI_UPLOADS_DIR = originalDir;
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe("uploadsDir", () => {
  it("uses USE_CODE_CLI_UPLOADS_DIR when set", () => {
    expect(uploadsDir()).toBe(join(tmpRoot, "uploads"));
  });

  it("defaults to the literal /tmp path, ignoring HOME", () => {
    process.env.USE_CODE_CLI_UPLOADS_DIR = "";
    expect(uploadsDir()).toBe("/tmp/.use-code-cli/uploads");
  });
});

describe("ensureUploadsDir", () => {
  it("creates the dir owner-only, and tightens a pre-existing loose one", () => {
    const dir = ensureUploadsDir();
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    rmSync(dir, { recursive: true });
    mkdirSync(dir, { mode: 0o755 });
    ensureUploadsDir();
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("refuses an uploads path that is a symlink (planted dir in shared /tmp)", () => {
    const real = join(tmpRoot, "elsewhere");
    mkdirSync(real);
    symlinkSync(real, uploadsDir());
    expect(() => ensureUploadsDir()).toThrow(/not a real directory/);
  });
});

describe("isUploaded", () => {
  it("returns true for a path under uploads dir", () => {
    const dir = uploadsDir();
    mkdirSync(dir, { recursive: true });
    const p = join(dir, "a.png");
    writeFileSync(p, "x");
    expect(isUploaded(p)).toBe(true);
  });

  it("returns false for a path outside uploads dir", () => {
    expect(isUploaded("/etc/passwd")).toBe(false);
  });

  it("returns false for empty input", () => {
    expect(isUploaded("")).toBe(false);
  });
});
