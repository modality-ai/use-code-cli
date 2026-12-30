import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_UPLOAD_BYTES } from "../../../../../config/constants";
import { POST } from "../route";
import { POST as CANCEL } from "../cancel/route";
import { named } from "../../../../../lib/__tests__/named-cases";
import { scopedEnv } from "../../../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

let dir = "";
let previous: string | undefined;

function setup() {
  dir = mkdtempSync(join(tmpdir(), "upload-route-"));
  previous = process.env.USE_CODE_CLI_UPLOADS_DIR;
  testEnv.set("USE_CODE_CLI_UPLOADS_DIR", join(dir, "uploads"));
}
function teardown() {
  if (previous === undefined) testEnv.unset("USE_CODE_CLI_UPLOADS_DIR");
  else testEnv.set("USE_CODE_CLI_UPLOADS_DIR", previous);
  rmSync(dir, { recursive: true, force: true });
}
/** Between the cases of one test: an empty uploads dir. */
const fresh = () => {
  teardown();
  setup();
};
beforeEach(setup);
afterEach(teardown);

const files = () => {
  try {
    return readdirSync(process.env.USE_CODE_CLI_UPLOADS_DIR!);
  } catch {
    return [];
  }
};

function uploadRequest(name = "context.jpg"): Request {
  const form = new FormData();
  form.append("file", new Blob(["jpeg-bytes"], { type: "image/jpeg" }), name);
  return new Request("http://localhost/my/api/upload", { method: "POST", body: form });
}

/**
 * The route reads `signal.aborted` once before and once after its write;
 * `abortedFrom` picks which read first sees the disconnect.
 */
function disconnecting(abortedFrom: 1 | 2): Request {
  const real = uploadRequest();
  let reads = 0;
  return { formData: () => real.formData(), signal: { get aborted() { return ++reads >= abortedFrom; } } } as unknown as Request;
}

it("a missing, empty, oversized or non-image file is refused and nothing is written", async () => {
  const cases: [string, Blob | undefined, number][] = [
    ["missing", undefined, 400],
    ["empty", new Blob([], { type: "image/png" }), 400],
    ["one byte over the limit", new Blob([new Uint8Array(MAX_UPLOAD_BYTES + 1)], { type: "image/png" }), 413],
    ["not an image", new Blob(["x"], { type: "text/html" }), 415],
  ];
  for (const [name, blob, status] of cases) await named(name, async () => {
    const form = new FormData();
    if (blob) form.append("file", blob, "a.png");
    const res = await POST(new Request("http://localhost/my/api/upload", { method: "POST", body: form }));
    expect(res.status).toBe(status);
    expect(files()).toEqual([]);
  });
});

describe("POST /my/api/upload honours client disconnect (OQ-21)", () => {
  it("a normal request writes the file and answers its path", async () => {
    const res = await POST(uploadRequest());
    const body = (await res.json()) as { success: boolean; path: string };
    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(readFileSync(body.path, "utf8")).toBe("jpeg-bytes");
    expect(files()).toHaveLength(1);
  });

  it("a client that is gone leaves no file", async () => {
    await named("aborted before the write: nothing is written", async () => {
      const res = await POST(disconnecting(1));
      expect(res.status).toBe(499);
      expect(files()).toHaveLength(0);
    });
    fresh();
    await named("aborted during the write: the file is unlinked", async () => {
      const res = await POST(disconnecting(2));
      expect(res.status).toBe(499);
      expect(files()).toHaveLength(0);
    });
  });
});

const cancel = (id: unknown) => CANCEL(new Request("http://localhost/my/api/upload/cancel", { method: "POST", body: JSON.stringify({ id }) }));

describe("context-image cancel-by-id (OQ-21 part 2, §1b.1)", () => {
  it("a ctx-<uuid>.jpg upload is stored under exactly that name; other names keep the server-made name", async () => {
    const id = crypto.randomUUID();
    const ctx = (await (await POST(uploadRequest(`ctx-${id}.jpg`))).json()) as { path: string };
    expect(ctx.path.endsWith(`/ctx-${id}.jpg`)).toBe(true);
    const clip = (await (await POST(uploadRequest("ctx-photo.jpg"))).json()) as { path: string };
    expect(clip.path).toMatch(/\/\d+-[a-z0-9]+\.jpg$/);
  });

  it("the same ctx name twice: 409, the first file is never overwritten", async () => {
    const id = crypto.randomUUID();
    await POST(uploadRequest(`ctx-${id}.jpg`));
    const form = new FormData();
    form.append("file", new Blob(["other"], { type: "image/jpeg" }), `ctx-${id}.jpg`);
    const res = await POST(new Request("http://localhost/my/api/upload", { method: "POST", body: form }));
    expect(res.status).toBe(409);
    expect(readFileSync(join(process.env.USE_CODE_CLI_UPLOADS_DIR!, `ctx-${id}.jpg`), "utf8")).toBe("jpeg-bytes");
  });

  it("cancel before the upload lands: nothing is written (tunnel order)", async () => {
    for (const ext of ["jpg", "png"]) await named(ext, async () => {
      const id = crypto.randomUUID();
      expect((await cancel(id)).status).toBe(200);
      const res = await POST(uploadRequest(`ctx-${id}.${ext}`));
      expect(res.status).toBe(499);
      expect(files()).toHaveLength(0);
    });
  });

  it("cancel after the upload landed removes every file of that id, and an unknown id is fine", async () => {
    for (const exts of [["jpg"], ["png"], ["jpg", "png"], []]) await named(exts.join(" and ") || "unknown id", async () => {
      const id = crypto.randomUUID();
      for (const ext of exts) expect((await POST(uploadRequest(`ctx-${id}.${ext}`))).status).toBe(200);
      expect(files().sort()).toEqual(exts.map((ext) => `ctx-${id}.${ext}`));
      expect((await cancel(id)).status).toBe(200);
      expect(files()).toHaveLength(0);
    });
  });

  it("cancel accepts only a uuid: traversal, file names and non-strings are rejected and nothing is touched", async () => {
    await POST(uploadRequest("clip.png"));
    const before = files();
    for (const bad of ["../../etc/passwd", "ctx-0b9f1c2e-4a5d-4e6f-8a7b-9c0d1e2f3a4b.jpg", before[0], "abc", 42, null, undefined]) {
      expect((await cancel(bad)).status).toBe(400);
    }
    expect(files()).toEqual(before);
  });
});
