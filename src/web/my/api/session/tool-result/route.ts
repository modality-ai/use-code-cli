import { jsonResponse } from "../../../../../lib/web/gzip";
import { fetchToolResult } from "../../../session/[name]/session-data";

export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const name = url.searchParams.get("name") || "";
  const toolId = url.searchParams.get("toolId") || "";
  const result = await fetchToolResult(name, toolId);
  if (!result.success) {
    return jsonResponse(request, result, { status: result.error === "missing name or toolId" ? 400 : 404 });
  }
  return jsonResponse(request, result);
}