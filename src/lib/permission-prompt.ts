const PERMISSION_PROMPT =
  /\b(?:permission(?![\w-])\s+(?:prompt|request(?:ed)?|needed|required)|(?:awaiting|waiting\s+for)\s+permission(?![\w-])|(?:prompt|request(?:ing)?)\s+(?:for\s+)?permission(?![\w-]))\b/i;

/**
 * Whether a session is waiting specifically on a permission prompt. Unknown
 * wording never reads as one, so a new reason is not mislabeled.
 */
export function isPermissionPromptWaiting(s: {
  status?: string | null;
  waitingFor?: string | null;
}): boolean {
  if (s.status !== "waiting") return false;
  return PERMISSION_PROMPT.test(s.waitingFor ?? "");
}
