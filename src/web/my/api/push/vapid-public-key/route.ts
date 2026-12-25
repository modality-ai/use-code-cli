import { getVapidKeys } from "../../../../../lib/stores/vapid-store";

export async function GET(): Promise<Response> {
  const keys = getVapidKeys();
  return Response.json({ publicKey: keys.publicKey });
}