/**
 * Markdown helpers for server-rendered HTML payloads. Bun.markdown.html is the
 * primary renderer; sanitizeHtml stays here for any server-rendered markdown
 * that can carry raw HTML, including transcript content and schedule notes.
 *
 * Trust boundary (intentional): `sanitizeHtml` is used for owner-authored/owned
 * markdown surfaces (schedule notes, transcript markdown rendering) where the
 * content is trusted by the product. It strips event handlers and blocks
 * unsafe URL schemes, and strips `style`/non-language `class` attributes to
 * avoid UI redress. It preserves `class="language-*"` on code fences emitted
 * by the markdown renderer. Do NOT reuse this sanitizer for untrusted
 * third-party HTML without tightening the attribute allowlist first.
 */
import { escHtml } from "../output/format";

const MD_TAGS = new Set([
  "p", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "blockquote",
  "pre", "code", "em", "strong", "del", "a", "img", "br", "hr",
  "table", "thead", "tbody", "tr", "th", "td", "input",
  "span", "b", "i", "s", "sub", "sup", "section",
]);

const VOID_TAGS = new Set(["br", "hr", "img", "input"]);

const URL_ATTR = /\s(href|src|action|formaction|xlink:href)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi;

function codePoint(value: number): string {
  return Number.isInteger(value) && value >= 0 && value <= 0x10ffff ? String.fromCodePoint(value) : "";
}

// Browsers decode entities and ignore control characters before resolving a
// URL scheme, so the sanitizer must normalize the same way before checking.
function isUnsafeUrlValue(raw: string): boolean {
  const normalized = raw
    .replace(/^["']|["']$/g, "")
    .replace(/&#x([0-9a-f]{1,6});?/gi, (_, hex: string) => codePoint(Number.parseInt(hex, 16)))
    .replace(/&#([0-9]{1,7});?/g, (_, dec: string) => codePoint(Number.parseInt(dec, 10)))
    .replace(/&colon;?/gi, ":")
    .replace(/&(?:tab|newline);?/gi, "")
    .replace(/[\s\u0000-\u001f\u007f]+/g, "")
    .toLowerCase();
  return /^(?:javascript|vbscript|data):/.test(normalized);
}

/**
 * Balance guarantee: `code` is an HTML formatting element, so one unclosed
 * <code> (Bun markdown can emit it for an unpaired backtick) would stay on the
 * parser's active-formatting list and get RE-OPENED inside the next sibling's
 * markup. Stack-tracking opens and closing everything still open at the end
 * makes every sanitized payload self-contained.
 */
export function sanitizeHtml(html: string): string {
  const stack: string[] = [];
  const body = html.replace(
    /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g,
    (m, close: string, tag: string, attrs: string, self: string): string => {
      const t = tag.toLowerCase();
      if (!MD_TAGS.has(t)) return escHtml(m); // inert text: no reparent, no swallow
      const clean = attrs
        .replace(/\son[a-zA-Z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
        .replace(/\sstyle\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
        .replace(/\sclass\s*=\s*("(?:[^"]*)"|'(?:[^']*)'|[^\s>]+)/gi, (m, v: string) => {
          const inner = v.startsWith('"') || v.startsWith("'") ? v.slice(1, -1) : v;
          const tokens = inner.split(/\s+/).filter(Boolean);
          if (tokens.length === 0) return "";
          const langTokens = tokens.filter((t) => /^language-[a-z0-9_-]+$/i.test(t));
          return langTokens.length > 0 ? ` class="${langTokens.join(" ")}"` : "";
        })
        .replace(URL_ATTR, (attr, name: string, value: string) =>
          isUnsafeUrlValue(value) ? ` ${name}="#"` : attr);
      if (close) {
        const i = stack.lastIndexOf(t);
        if (i === -1) return escHtml(m); // stray close: inert, keeps balance
        let emit = "";
        for (let j = stack.length - 1; j > i; j--) emit += `</${stack[j]!}>`;
        stack.length = i;
        return emit + `</${t}>`;
      }
      if (self || VOID_TAGS.has(t)) return `<${t}${clean}>`;
      stack.push(t);
      return `<${t}${clean}>`;
    },
  );
  let tail = "";
  while (stack.length) tail += `</${stack.pop()!}>`;
  return body + tail;
}

export function notesHtml(notes: string | null | undefined): string | null {
  return notes ? sanitizeHtml(Bun.markdown.html(notes)) : null;
}
