/**
 * Context image for a selector append (spec v3.11.1 §1b): draw a ContextPlan
 * from the picker's capture onto a canvas, encode JPEG q85 and upload it
 * through /my/api/upload. Leaf module: no React, no .client imports.
 */
import { placeTag, type ContextPlan } from "./SelectorPickerModel";

/**
 * Light-theme token values, fixed on purpose: the image shows the user's page,
 * not this app, so the dark theme's light text-primary would make the label
 * unreadable (white on near-white).
 */
const ACCENT = "#0b6560";
const LABEL_BG = "#1d1d1b";
const HALO = "#ffffff";
const BOX_W = 3;
const HALO_W = 2;
const FONT = '13px "IBM Plex Mono", ui-monospace, SFMono-Regular, monospace';
const LABEL_PAD = { x: 6, y: 3 };
const JPEG_QUALITY = 0.85;

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`cannot load ${url}`));
    img.src = url;
  });
}

function drawBox(ctx: CanvasRenderingContext2D, box: NonNullable<ContextPlan["box"]>) {
  // Stroke centred on the edge: halo outside, accent just outside the element.
  const ring = (inset: number, width: number, color: string) => {
    ctx.lineWidth = width;
    ctx.strokeStyle = color;
    ctx.strokeRect(box.left - inset, box.top - inset, box.width + 2 * inset, box.height + 2 * inset);
  };
  ring(BOX_W + HALO_W / 2, HALO_W, HALO);
  ring(BOX_W / 2, BOX_W, ACCENT);
}

function drawLabel(ctx: CanvasRenderingContext2D, box: NonNullable<ContextPlan["box"]>, text: string, area: { width: number; height: number }) {
  ctx.font = FONT;
  const tag = { width: Math.ceil(ctx.measureText(text).width) + 2 * LABEL_PAD.x, height: 13 + 2 * LABEL_PAD.y + 2 };
  // Outside the drawn rings, so the label never covers the box.
  const outer = BOX_W + HALO_W;
  const pos = placeTag({ left: box.left - outer, top: box.top - outer, width: box.width + 2 * outer, height: box.height + 2 * outer }, tag, area);
  ctx.fillStyle = LABEL_BG;
  ctx.fillRect(pos.left, pos.top, tag.width, tag.height);
  ctx.fillStyle = HALO;
  ctx.textBaseline = "middle";
  ctx.fillText(text, pos.left + LABEL_PAD.x, pos.top + tag.height / 2);
}

/** An abort is a dropped append, not a failure: callers stay silent on this name. */
const abortError = () => new DOMException("The context append was dropped", "AbortError");

/** Draw the plan from the capture at `url` and encode it as JPEG; throws AbortError once `signal` aborts. */
async function compose(url: string, plan: ContextPlan, signal?: AbortSignal): Promise<Blob> {
  const img = await loadImage(url);
  const canvas = document.createElement("canvas");
  canvas.width = plan.out.w;
  canvas.height = plan.out.h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("no 2d canvas");
  const { src, out } = plan;
  ctx.drawImage(img, src.x, src.y, src.w, src.h, 0, 0, out.w, out.h);
  if (plan.box) {
    drawBox(ctx, plan.box);
    if (plan.label) drawLabel(ctx, plan.box, plan.label, { width: out.w, height: out.h });
  }
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("toBlob returned nothing"))), "image/jpeg", JPEG_QUALITY);
  });
  // toBlob is the slow step: a Clear/close during it must stop before any request.
  if (signal?.aborted) throw abortError();
  return blob;
}

/**
 * A v4 uuid for the ctx-<id>.jpg name. randomUUID exists only in secure
 * contexts (https, localhost); plain-http LAN access falls back to getRandomValues.
 */
export function newContextId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The upload's name: ctx-<id> plus the extension of the image's own type, so the
 * capture editor's PNG export stays .png. Anything else is the picker's JPEG.
 * Only .png and .jpg are cancellable by id (upload-tombstones CTX_FILE).
 */
const contextFileName = (blob: Blob, id: string) => `ctx-${id}.${blob.type === "image/png" ? "png" : "jpg"}`;

/** POST the image the way 📎 does, named ctx-<id>.<ext> so it can be cancelled by id; resolves to its uploads path. */
async function upload(blob: Blob, id: string, signal?: AbortSignal): Promise<string> {
  const form = new FormData();
  form.append("file", blob, contextFileName(blob, id));
  const res = await fetch("/my/api/upload", { method: "POST", body: form, signal });
  const data = (await res.json()) as { success?: boolean; path?: unknown; error?: unknown };
  if (!res.ok || !data?.success || typeof data.path !== "string") throw new Error(String(data?.error ?? `upload answered ${res.status}`));
  return data.path;
}

export const isAbortError = (err: unknown) => (err as { name?: unknown } | null)?.name === "AbortError";

/**
 * Tell the server this id was dropped (OQ-21, §1b.1). keepalive lets it outlive
 * the dialog unmount and a page unload; fire and forget, as the append is gone either way.
 */
function cancel(id: string): void {
  void fetch("/my/api/upload/cancel", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id }), keepalive: true }).catch(() => undefined);
}

/** The browser-facing steps; tests swap them (the test DOM has no canvas). */
export const contextImageApi = { compose, upload, cancel };
