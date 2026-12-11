import { join } from "node:path";
import { isUploaded, uploadsDir } from "../../../../../lib/uploads";
import { cancelCtx, ctxFileName, isCtxId, unlinkIfPresent } from "../../../../../lib/upload-tombstones";

/**
 * POST /my/api/upload/cancel {id} (OQ-21, §1b.1): the picker dropped the
 * context append for this id. Tombstone it (so an upload still on its way is
 * never kept) and remove ctx-<id>.jpg if it already landed. Only that strict
 * name is ever touched: 📎 uploads and see captures can't be reached from here.
 */
export async function POST(request: Request): Promise<Response> {
  let id: unknown;
  try {
    id = ((await request.json()) as { id?: unknown } | null)?.id;
  } catch {
    id = undefined;
  }
  if (!isCtxId(id)) return Response.json({ success: false, error: "id must be a context-image uuid" }, { status: 400 });
  cancelCtx(id);
  const path = join(uploadsDir(), ctxFileName(id));
  if (!isUploaded(path)) return Response.json({ success: false, error: "outside the uploads dir" }, { status: 400 });
  try {
    unlinkIfPresent(path);
  } catch (err) {
    return Response.json({ success: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
  return Response.json({ success: true });
}
