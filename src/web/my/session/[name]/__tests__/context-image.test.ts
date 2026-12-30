import { afterEach, beforeEach, describe, expect, it } from "bun:test";
// Registers the test DOM; without it this file only passed when another test file had loaded it first.
import { inTurn } from "../../../../../lib/__tests__/named-cases";
import "reshow-unit";
import { contextImageApi, isAbortError, newContextId } from "../context-image";
import type { ContextPlan } from "../SelectorPickerModel";

const ID = "0b9f1c2e-4a5d-4e6f-8a7b-9c0d1e2f3a4b";
const plan: ContextPlan = { src: { x: 0, y: 0, w: 20, h: 10 }, out: { w: 10, h: 5 }, box: { left: 2, top: 2, width: 4, height: 2 }, label: "#a", shows: "around" };

let originalImage: unknown;
let originalCreate: typeof document.createElement;
let originalFetch: typeof fetch;
/** Runs inside the fake toBlob, i.e. while the slow encode is "in progress". */
let duringToBlob: () => void = () => {};
let fetchCalls: (RequestInit & { url: string })[] = [];

const setUp = () => {
  originalImage = (globalThis as any).Image;
  originalCreate = document.createElement.bind(document);
  originalFetch = globalThis.fetch;
  duringToBlob = () => {};
  fetchCalls = [];
  (globalThis as any).Image = class {
    onload: (() => void) | null = null;
    set src(_v: string) {
      queueMicrotask(() => this.onload?.());
    }
  };
  const ctx = new Proxy({ measureText: () => ({ width: 20 }) } as Record<string, unknown>, { get: (t, k) => (k in t ? t[k as string] : () => {}) });
  (document as any).createElement = (tag: string) =>
    tag === "canvas"
      ? { width: 0, height: 0, getContext: () => ctx, toBlob: (cb: (b: Blob) => void) => { duringToBlob(); cb(new Blob(["jpeg"], { type: "image/jpeg" })); } }
      : originalCreate(tag);
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    fetchCalls.push({ ...init, url });
    if (init.signal?.aborted) throw new DOMException("aborted", "AbortError");
    return { ok: true, status: 200, json: async () => ({ success: true, path: "/u/ctx.jpg" }) } as Response;
  }) as typeof fetch;
};
beforeEach(setUp);

const tearDown = () => {
  (globalThis as any).Image = originalImage;
  (document as any).createElement = originalCreate;
  globalThis.fetch = originalFetch;
};
afterEach(tearDown);
const fresh = () => { tearDown(); setUp(); };

describe("context image abort (OQ-21, §1b.1)", () => {
  it("compose gives a JPEG blob; an abort while encoding sends nothing", () => inTurn({
    "compose: an abort during toBlob throws AbortError before any request": async () => {
      const flight = new AbortController();
      duringToBlob = () => flight.abort();
      const err = await contextImageApi.compose("/u/cap.png", plan, flight.signal).catch((e) => e);
      expect(isAbortError(err)).toBe(true);
      expect(fetchCalls).toHaveLength(0);
    },
    "compose: no abort -> the JPEG blob": async () => {
      const blob = await contextImageApi.compose("/u/cap.png", plan, new AbortController().signal);
      expect(blob.type).toBe("image/jpeg");
    },
  }, fresh));

  it("upload tells an abort from a real error", () => inTurn({
    "upload: passes the signal to fetch; an aborted fetch surfaces as AbortError": async () => {
      const flight = new AbortController();
      expect(await contextImageApi.upload(new Blob(["x"]), ID, flight.signal)).toBe("/u/ctx.jpg");
      expect(fetchCalls[0]!.signal).toBe(flight.signal);
      flight.abort();
      const err = await contextImageApi.upload(new Blob(["x"]), ID, flight.signal).catch((e) => e);
      expect(isAbortError(err)).toBe(true);
    },
    "a real upload error is not an abort": async () => {
      globalThis.fetch = (async () => ({ ok: false, status: 413, json: async () => ({ success: false, error: "file too large" }) }) as Response) as unknown as typeof fetch;
      const err = await contextImageApi.upload(new Blob(["x"]), ID, new AbortController().signal).catch((e) => e);
      expect(isAbortError(err)).toBe(false);
      expect(String(err)).toContain("file too large");
    },
  }, fresh));

});

describe("context image cancel-by-id (OQ-21 part 2, §1b.1)", () => {
  it("upload names the file by id, with the image's own extension", () => inTurn({
    "upload names the file ctx-<id>.jpg": async () => {
      await contextImageApi.upload(new Blob(["x"]), ID);
      const file = (fetchCalls[0]!.body as FormData).get("file") as File;
      expect(file.name).toBe(`ctx-${ID}.jpg`);
    },
    "upload keeps the image's own extension: png stays png, jpeg stays jpg": async () => {
      const sources = [
        { blob: new File(["x"], `ctx-${ID}.png`, { type: "image/png" }), ext: "png", type: "image/png" },
        { blob: new File(["x"], `ctx-${ID}.jpg`, { type: "image/jpeg" }), ext: "jpg", type: "image/jpeg" },
        { blob: new Blob(["x"], { type: "image/png" }), ext: "png", type: "image/png" },
        { blob: new Blob(["x"], { type: "image/jpeg" }), ext: "jpg", type: "image/jpeg" },
      ];
      for (const [i, s] of sources.entries()) {
        await contextImageApi.upload(s.blob, ID);
        const file = (fetchCalls[i]!.body as FormData).get("file") as File;
        expect({ i, name: file.name, type: file.type }).toEqual({ i, name: `ctx-${ID}.${s.ext}`, type: s.type });
      }
    },
  }, fresh));

  it("cancel posts the id with keepalive, and never throws", () => inTurn({
    "cancel posts {id} with keepalive, so it survives unmount and unload": async () => {
      contextImageApi.cancel(ID);
      await Promise.resolve();
      expect(fetchCalls).toHaveLength(1);
      expect(fetchCalls[0]!.url).toBe("/my/api/upload/cancel");
      expect(fetchCalls[0]!.method).toBe("POST");
      expect(fetchCalls[0]!.keepalive).toBe(true);
      expect(JSON.parse(String(fetchCalls[0]!.body))).toEqual({ id: ID });
    },
    "cancel never throws, even when the network is down": async () => {
      globalThis.fetch = (async () => { throw new TypeError("network down"); }) as unknown as typeof fetch;
      expect(() => contextImageApi.cancel(ID)).not.toThrow();
      await Promise.resolve();
    },
  }, fresh));

  it("newContextId is a v4 uuid, with or without randomUUID (plain-http LAN has none)", () => {
    const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    expect(newContextId()).toMatch(V4);
    const original = crypto.randomUUID;
    try {
      (crypto as any).randomUUID = undefined;
      const a = newContextId();
      expect(a).toMatch(V4);
      expect(newContextId()).not.toBe(a);
    } finally {
      (crypto as any).randomUUID = original;
    }
  });
});
