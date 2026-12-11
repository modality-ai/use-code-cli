import { writeFileSync } from "node:fs";
import { join, extname } from "node:path";
import { MAX_UPLOAD_BYTES } from "../../../../config/constants";
import { ensureUploadsDir } from "../../../../lib/uploads";
import { ctxIdOf, isCtxCancelled, unlinkIfPresent } from "../../../../lib/upload-tombstones";

/** The client went away or cancelled this id (OQ-21): nobody will reference the file, so nothing is kept. */
function dropped(): Response {
  return Response.json({ success: false, error: "upload cancelled" }, { status: 499 });
}

export async function POST(request: Request): Promise<Response> {
  try {
    const form = await request.formData();
    const file = form.get("file") ?? form.get("image");
    if (!file || typeof file === "string") {
      return Response.json({ success: false, error: "file required" }, { status: 400 });
    }
    const blob = file as Blob;
    if (blob.size <= 0) {
      return Response.json({ success: false, error: "empty file" }, { status: 400 });
    }
    if (blob.size > MAX_UPLOAD_BYTES) {
      return Response.json(
        { success: false, error: `file too large (max ${MAX_UPLOAD_BYTES} bytes)` },
        { status: 413 },
      );
    }
    const mime = (file as File).type || "";
    if (mime && !mime.toLowerCase().startsWith("image/")) {
      return Response.json(
        { success: false, error: `unsupported file type: ${mime}` },
        { status: 415 },
      );
    }
    const originalName = (file as File).name || "upload";
    // A picker context image keeps its client-chosen ctx-<uuid>.jpg name so it can be cancelled by id;
    // every other upload (📎 and the rest) keeps the server-made name.
    const ctxId = ctxIdOf(originalName);
    const unique = ctxId ? originalName : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}${extname(originalName) || ""}`;
    const dir = ensureUploadsDir();
    const path = join(dir, unique);
    const buf = Buffer.from(await blob.arrayBuffer());
    // Checked before the write and again after it, so a disconnect (localhost) or
    // a cancel that raced this request (tunnels drop disconnects) never leaves an orphan.
    const isDropped = () => request.signal.aborted || (ctxId !== null && isCtxCancelled(ctxId));
    if (isDropped()) return dropped();
    try {
      writeFileSync(path, buf, ctxId ? { flag: "wx" } : undefined);
    } catch (err) {
      if (ctxId && (err as NodeJS.ErrnoException)?.code === "EEXIST") {
        return Response.json({ success: false, error: "file already exists" }, { status: 409 });
      }
      throw err;
    }
    if (isDropped()) {
      unlinkIfPresent(path);
      return dropped();
    }
    const url = `/my/api/upload-list/${unique}`;
    return Response.json({ success: true, url, path });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Response.json({ success: false, error: message }, { status: 500 });
  }
}
