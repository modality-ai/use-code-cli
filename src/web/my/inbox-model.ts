/**
 * Shared inbox shapes and display helpers for the notifications page and the
 * merged trash page. Both render the /my/api/push/inbox contract, so it lives
 * here once to keep the two views from drifting.
 */

export interface InboxItem {
  id: string;
  title: string;
  body?: string;
  image?: string;
  url?: string;
  source?: string;
  createdAt: number;
  readAt?: number | null;
  deletedAt?: number | null;
}

export interface InboxListResponse {
  items: InboxItem[];
  nextCursor: string | null;
  unreadCount: number;
  totalActive: number;
  totalTrash: number;
}

export const formatCreatedAt = (value: number): string => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Unknown time";
  return date.toLocaleString();
};

export const truncateBody = (body: string, limit = 140): string => {
  if (body.length <= limit) return body;
  return `${body.slice(0, limit).trimEnd()}…`;
};

/** Inbox records keep absolute upload paths; only the upload route can serve
 * them, so link through it instead of the raw filesystem path. */
export function inboxImageUrl(image: string): string {
  const name = image.split(/[\\/]/).filter(Boolean).pop() ?? "";
  return `/my/api/upload-list/${encodeURIComponent(name)}`;
}
