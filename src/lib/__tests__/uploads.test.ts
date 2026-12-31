import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureUploadsDir, isUploaded, uploadsDir } from "../uploads";
import { inTurn } from "./named-cases";
import { scopedEnv } from "../testing/scoped-env";

const testEnv = scopedEnv();

let originalDir: string | undefined;
let tmpRoot: string;

const setUp = () => {
  originalDir = process.env.USE_CODE_CLI_UPLOADS_DIR;
  tmpRoot = mkdtempSync(join(tmpdir(), "uploads-"));
  testEnv.set("USE_CODE_CLI_UPLOADS_DIR", join(tmpRoot, "uploads"));
};
beforeEach(setUp);

const tearDown = () => {
  if (originalDir === undefined) testEnv.unset("USE_CODE_CLI_UPLOADS_DIR");
  else testEnv.set("USE_CODE_CLI_UPLOADS_DIR", originalDir);
  rmSync(tmpRoot, { recursive: true, force: true });
};
afterEach(tearDown);

describe("uploadsDir", () => {
  it("uploadsDir: the variable, else the literal /tmp path", () => inTurn({
    "uses USE_CODE_CLI_UPLOADS_DIR when set": () => {
      expect(uploadsDir()).toBe(join(tmpRoot, "uploads"));
    },
    "defaults to the literal /tmp path outside tests, ignoring HOME": () => {
      const nodeEnv = process.env.NODE_ENV;
      testEnv.set("USE_CODE_CLI_UPLOADS_DIR", "");
      testEnv.set("NODE_ENV", "production");
      try {
        expect(uploadsDir()).toBe("/tmp/.use-code-cli/uploads");
      } finally {
        testEnv.set("NODE_ENV", nodeEnv);
      }
    },
  }, async () => { await tearDown(); await setUp(); }));
});

describe("ensureUploadsDir", () => {
  it("the directory is owner-only, and never a symlink", () => inTurn({
    "creates the dir owner-only, and tightens a pre-existing loose one": () => {
      const dir = ensureUploadsDir();
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      rmSync(dir, { recursive: true });
      mkdirSync(dir, { mode: 0o755 });
      ensureUploadsDir();
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    },
    "refuses an uploads path that is a symlink (planted dir in shared /tmp)": () => {
      const real = join(tmpRoot, "elsewhere");
      mkdirSync(real);
      symlinkSync(real, uploadsDir());
      expect(() => ensureUploadsDir()).toThrow(/not a real directory/);
    },
  }, async () => { await tearDown(); await setUp(); }));
});

describe("isUploaded", () => {
  it("isUploaded: only a path under the uploads directory", () => inTurn({
    "returns true for a path under uploads dir": () => {
      const dir = uploadsDir();
      mkdirSync(dir, { recursive: true });
      const p = join(dir, "a.png");
      writeFileSync(p, "x");
      expect(isUploaded(p)).toBe(true);
    },
    "returns false for a path outside uploads dir": () => {
      expect(isUploaded("/etc/passwd")).toBe(false);
      expect(isUploaded(`${uploadsDir()}-other/a.png`)).toBe(false);
    },
    "returns false for empty input": () => {
      expect(isUploaded("")).toBe(false);
    },
  }, async () => { await tearDown(); await setUp(); }));
});
