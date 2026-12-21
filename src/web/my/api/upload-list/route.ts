import { existsSync, lstatSync, readdirSync } from "node:fs";
import { extname, join } from "node:path";
import { IMAGE_EXTS, uploadsDir } from "../../../../lib/uploads";

type UploadFile = { name: string; url: string; mtime: number };

export async function GET(request: Request): Promise<Response> {
  try {
    const dir = uploadsDir();
    if (!existsSync(dir)) return Response.json({ success: true, files: [] });
    const names = readdirSync(dir);
    const files = names
      .filter((name) => IMAGE_EXTS.has(extname(name).toLowerCase()))
      .map((name) => {
        try {
          const st = lstatSync(join(dir, name));
          if (!st.isFile()) return null;
          return { name, url: `/my/api/upload-list/${encodeURIComponent(name)}`, mtime: st.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((file): file is UploadFile => file !== null)
      // The uploads page renders this order as is; it does not sort.
      .sort((a, b) => b.mtime - a.mtime);
    return Response.json({ success: true, files });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Response.json({ success: false, error: message }, { status: 500 });
  }
}
