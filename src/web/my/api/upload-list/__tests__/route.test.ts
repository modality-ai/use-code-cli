import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uploadsDir } from "../../../../../lib/uploads";
import { GET } from "../route";
import { GET as GET_ONE } from "../[name]/route";

let originalDir: string | undefined;
let tmpRoot: string;
let dir: string;

beforeEach(() => {
  originalDir = process.env.USE_CODE_CLI_UPLOADS_DIR;
  tmpRoot = mkdtempSync(join(tmpdir(), "uploads-route-"));
  process.env.USE_CODE_CLI_UPLOADS_DIR = join(tmpRoot, "uploads");
  dir = uploadsDir();
});

afterEach(() => {
  if (originalDir === undefined) delete process.env.USE_CODE_CLI_UPLOADS_DIR;
  else process.env.USE_CODE_CLI_UPLOADS_DIR = originalDir;
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe("GET /my/api/upload-list", () => {
  it("returns empty list when no uploads", async () => {
    const res = await GET(new Request("http://localhost/my/api/upload-list"));
    const d = await res.json();
    expect(d.success).toBe(true);
    expect(d.files).toEqual([]);
  });

  it("lists uploaded files with name,url,mtime", async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "a.png"), "x");
    const res = await GET(new Request("http://localhost/my/api/upload-list"));
    const d = await res.json();
    expect(d.success).toBe(true);
    expect(d.files).toHaveLength(1);
    expect(d.files[0].name).toBe("a.png");
    expect(d.files[0].url).toBe("/my/api/upload-list/a.png");
    expect(typeof d.files[0].mtime).toBe("number");
  });

  it("sorts newest upload first", async () => {
    mkdirSync(dir, { recursive: true });
    const now = Date.now();
    for (const [name, ageMs] of [["old.png", 60_000], ["newest.png", 0], ["middle.png", 30_000]] as const) {
      const path = join(dir, name);
      writeFileSync(path, "x");
      utimesSync(path, new Date(now - ageMs), new Date(now - ageMs));
    }
    const d = await (await GET(new Request("http://localhost/my/api/upload-list"))).json();
    expect(d.files.map((f: { name: string }) => f.name)).toEqual(["newest.png", "middle.png", "old.png"]);
  });

  it("lists only images (any extension case), never other files", async () => {
    mkdirSync(dir, { recursive: true });
    for (const name of ["a.PNG", "b.jpeg", "notes.txt", "report.pdf", "noext"]) writeFileSync(join(dir, name), "x");
    const d = await (await GET(new Request("http://localhost/my/api/upload-list"))).json();
    expect(d.files.map((f: { name: string }) => f.name).sort()).toEqual(["a.PNG", "b.jpeg"]);
  });
});

describe("uploads never follow symlinks (dir lives in shared /tmp)", () => {
  it("neither lists nor serves a symlink, wherever it points", async () => {
    mkdirSync(dir, { recursive: true });
    const secret = join(tmpRoot, "secret.png");
    writeFileSync(secret, "private");
    symlinkSync(secret, join(dir, "leak.png"));
    writeFileSync(join(dir, "ok.png"), "x");
    const list = await (await GET(new Request("http://localhost/my/api/upload-list"))).json();
    expect(list.files.map((f: { name: string }) => f.name)).toEqual(["ok.png"]);
    const one = await GET_ONE(new Request("http://localhost/my/api/upload-list/leak.png"));
    expect(one.status).toBe(404);
    expect((await GET_ONE(new Request("http://localhost/my/api/upload-list/ok.png"))).status).toBe(200);
  });
});
