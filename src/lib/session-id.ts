const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A canonical 8-4-4-4-12 hex id: every session id has this shape and no pid does. A name may, though it is unlikely. */
export function isSessionId(value: string): boolean {
  return SESSION_ID_RE.test(value);
}
