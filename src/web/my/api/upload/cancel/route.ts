import { join } from "node:path";
import { isUploaded, uploadsDir } from "../../../../../lib/uploads";
import { cancelCtx, ctxFileNames, isCtxId, unlinkIfPresent } from "../../../../../lib/upload-tombstones";

/**
 * POST /my/api/upload/cancel {id} (OQ-21, §1b.1): the picker dropped the
 * context append for this id. Tombstone it (so an upload still on its way is
 * never kept) and remove ctx-<id>.jpg / ctx-<id>.png if either already landed.
 * Only those strict names are ever touched: 📎 uploads and see captures can't
 * be reached from here.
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
  const paths = ctxFileNames(id).map((name) => join(uploadsDir(), name));
  if (paths.some((path) => !isUploaded(path))) {
    return Response.json({ success: false, error: "outside the uploads dir" }, { status: 400 });
  }
  try {
    for (const path of paths) unlinkIfPresent(path);
  } catch (err) {
    return Response.json({ success: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
  return Response.json({ success: true });
}
