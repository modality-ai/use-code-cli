import { rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { cacheFor, fileVersion, gzipVariantFor, publicRoot, shouldReturn304, shouldSkipStatic } from "../static";
import { acceptsGzip } from "../../lib/web/gzip";
import { createApp } from "../server";
import { inTurn } from "../../lib/__tests__/named-cases";
import { scopedEnv } from "../../lib/testing/scoped-env";

const testEnv = scopedEnv();

describe("cacheFor", () => {
  it("cacheFor: pages are never cached, bundles revalidate, other assets 5 minutes", () => inTurn({
    "returns no-cache for html files": () => {
      expect(cacheFor("/index.html")).toBe("no-cache");
    },
    "returns no-cache for root path": () => {
      expect(cacheFor("/")).toBe("no-cache");
    },
    "returns no-cache for extensionless paths": () => {
      expect(cacheFor("/about")).toBe("no-cache");
      expect(cacheFor("/session/foo")).toBe("no-cache");
    },
    "returns revalidate for scene assets": () => {
      expect(cacheFor("/static/scene/x.js")).toBe("public, max-age=0, must-revalidate");
    },
    "returns revalidate for client.js and css in production": () => {
      expect(cacheFor("/dist/session/[name]/client.js", false)).toBe("public, max-age=0, must-revalidate");
      expect(cacheFor("/dist/style.abc.css", false)).toBe("public, max-age=0, must-revalidate");
    },
    "returns no-cache for client.js and css in dev": () => {
      expect(cacheFor("/dist/session/[name]/client.js", true)).toBe("no-cache");
      expect(cacheFor("/dist/style.abc.css", true)).toBe("no-cache");
    },
    "returns 5 minute cache for other assets": () => {
      expect(cacheFor("/img/logo.png")).toBe("public, max-age=300, must-revalidate");
      expect(cacheFor("/assets/logo.png")).toBe("public, max-age=31536000, immutable");
    },
  }));
});
describe("shouldReturn304", () => {
  it("shouldReturn304: only in production and only for the same etag", () => inTurn({
    "returns false in dev even when If-None-Match matches etag": () => {
      expect(shouldReturn304(true, '"1-2"', '"1-2"')).toBe(false);
    },
    "returns true in production when If-None-Match matches etag": () => {
      expect(shouldReturn304(false, '"1-2"', '"1-2"')).toBe(true);
    },
    "returns false when etag is missing or does not match": () => {
      expect(shouldReturn304(false, '"1-2"', undefined)).toBe(false);
      expect(shouldReturn304(false, '"1-2"', '"1-3"')).toBe(false);
    },
  }));
});

describe("fileVersion", () => {
  it("uses the modification time, and the build id for embedded files, whose time is always 0", () => {
    expect(fileVersion({ size: 10, mtimeMs: 1234.5 })).toBe("10-1234");
    expect(fileVersion({ size: 10, mtimeMs: 0 }, "build-a")).not.toBe(fileVersion({ size: 10, mtimeMs: 0 }, "build-b"));
  });
});

describe("shouldSkipStatic", () => {
  it("shouldSkipStatic: pages and app routes are skipped, even with dots; assets are not", () => inTurn({
    "skips extensionless paths": () => {
      expect(shouldSkipStatic("/about")).toBe(true);
      expect(shouldSkipStatic("/")).toBe(true);
      expect(shouldSkipStatic("/session/foo")).toBe(true);
    },
    "skips session routes even with dots": () => {
      expect(shouldSkipStatic("/session/foo.js")).toBe(true);
      expect(shouldSkipStatic("/sessions")).toBe(true);
      expect(shouldSkipStatic("/sessions/x")).toBe(true);
    },
    "skips my/* routes": () => {
      expect(shouldSkipStatic("/my/session/foo")).toBe(true);
      expect(shouldSkipStatic("/my/sessions")).toBe(true);
      expect(shouldSkipStatic("/my/sessions/x")).toBe(true);
      expect(shouldSkipStatic("/my/tunnel")).toBe(true);
      expect(shouldSkipStatic("/my/tunnel/x")).toBe(true);
    },
    "skips projects routes even with dots": () => {
      expect(shouldSkipStatic("/my/projects")).toBe(true);
      expect(shouldSkipStatic("/my/projects/x")).toBe(true);
      expect(shouldSkipStatic("/my/project/foo")).toBe(true);
      expect(shouldSkipStatic("/my/project/foo/exec")).toBe(true);
      expect(shouldSkipStatic("/my/project/foo.js")).toBe(true);
    },
    "does not skip static assets with extensions": () => {
      expect(shouldSkipStatic("/index.html")).toBe(false);
      expect(shouldSkipStatic("/img/logo.png")).toBe(false);
      expect(shouldSkipStatic("/dist/style.abc.css")).toBe(false);
      expect(shouldSkipStatic("/static/scene/x.js")).toBe(false);
    },
  }));
});

describe("gzip static serving", () => {
  const name = `gzip-static-${process.pid}.js`;
  const file = join(publicRoot, name);
  const gzFile = file + ".gz";
  const brFile = file + ".br";
  // A real gzip file beside the public folder, its path starting with the same letters.
  const outside = `${publicRoot}-${name}`;
  const data = Buffer.from("gzip-test ".repeat(256));

  beforeAll(() => {
    writeFileSync(file, data);
    writeFileSync(gzFile, gzipSync(data));
    writeFileSync(brFile, Buffer.from("not brotli"));
    writeFileSync(outside + ".gz", gzipSync(data));
  });

  afterAll(() => {
    for (const path of [file, gzFile, brFile, outside + ".gz"]) rmSync(path, { force: true });
  });

  it("accepts gzip but not q=0 or Brotli-only wildcard", () => {
    expect(acceptsGzip("gzip")).toBe(true);
    expect(acceptsGzip("br, gzip")).toBe(true);
    expect(acceptsGzip("*")).toBe(true);
    expect(acceptsGzip("gzip;q=0")).toBe(false);
    expect(acceptsGzip("gzip;q=0, *")).toBe(false);
    expect(acceptsGzip("*, gzip;q=0")).toBe(false);
    expect(acceptsGzip("br")).toBe(false);
    expect(acceptsGzip(undefined)).toBe(false);
  });

  it("finds gzip siblings without escaping publicRoot", () => {
    expect(gzipVariantFor(`/${name}`)).toBe(gzFile);
    expect(gzipVariantFor("/../../etc/passwd")).toBeUndefined();
    expect(gzipVariantFor(`/../${basename(outside)}`)).toBeUndefined();
    expect(gzipVariantFor(`/..%2f${basename(outside)}`)).toBeUndefined();
    expect(gzipVariantFor("/missing.js")).toBeUndefined();
  });

  it("gzip is served when accepted, the original otherwise", () => inTurn({
    "serves gzip even when Brotli is also accepted": async () => {
      const res = await createApp().fetch(new Request(`http://localhost/${name}`, {
        headers: { "accept-encoding": "br, gzip" },
      }));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-encoding")).toBe("gzip");
      expect(res.headers.get("vary")).toBe("accept-encoding");
      expect(res.headers.get("etag")).toMatch(/-gzip"$/);
      expect((await res.arrayBuffer()).byteLength).toBe(gzipSync(data).length);
    },
    "serves the original without Accept-Encoding": async () => {
      const res = await createApp().fetch(new Request(`http://localhost/${name}`));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-encoding")).toBeNull();
      expect(res.headers.get("etag")).not.toMatch(/-gzip"$/);
      expect((await res.arrayBuffer()).byteLength).toBe(data.length);
    },
  }));

  it("returns 304 in production for the gzip ETag", async () => {
    const previous = process.env.NODE_ENV;
    testEnv.set("NODE_ENV", "production");
    try {
      const app = createApp();
      const first = await app.fetch(new Request(`http://localhost/${name}`, {
        headers: { "accept-encoding": "gzip" },
      }));
      const etag = first.headers.get("etag");
      expect(etag).toMatch(/-gzip"$/);
      const second = await app.fetch(new Request(`http://localhost/${name}`, {
        headers: { "accept-encoding": "gzip", "if-none-match": etag! },
      }));
      expect(second.status).toBe(304);
    } finally {
      if (previous === undefined) testEnv.unset("NODE_ENV");
      else testEnv.set("NODE_ENV", previous);
    }
  });
});
