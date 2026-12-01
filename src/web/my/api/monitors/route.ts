import { fetchMonitorProjections } from "../../../../lib/schedule-projections";

// Read-only projection of Claude session monitors. Never persisted, never merged
// into /my/api/schedule, never executed by the schedule runner.
export async function GET(request: Request): Promise<Response> {
  const sessionId = new URL(request.url).searchParams.get("sessionId") ?? undefined;
  try {
    const data = await fetchMonitorProjections({ sessionId });
    return Response.json({ success: true, data });
  } catch (error) {
    return Response.json(
      { success: false, error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
}
