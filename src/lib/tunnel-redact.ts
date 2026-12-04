/**
 * Secret masking shared by tunnel diagnostics and HTTP responses.
 *
 * `redactSecrets` leaves hostnames readable (quick and named URLs are not
 * secrets) but masks tokens, credentials, and auth headers. `redactTunnelText`
 * additionally mangles `.trycloudflare.com` so a diagnostic line can never be
 * re-extracted as a live tunnel URL.
 */

const QUICK_DOMAIN_RE = /\.trycloudflare\.com/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const AUTHORIZATION_RE =
  /((?:proxy-)?authorization\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi;
const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const TOKEN_ENV_RE = /\bTUNNEL_TOKEN\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi;
const TOKEN_FLAG_RE = /(--token(?:=|\s+))(?:"[^"]*"|'[^']*'|\S+)/gi;
const TOKEN_QUERY_RE = /([?&](?:token|access_token|auth_token|tunnel_token)=)[^&\s"'<>]+/gi;
const CREDENTIALS_JSON_RE =
  /(["']?(?:TunnelSecret|TunnelToken|TunnelID|AccountTag|token|secret|authorization)["']?\s*:\s*)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^,}\s]+)/gi;
const USERINFO_RE = /\b(https?:\/\/)[^/\s@]+@/gi;

export function redactSecrets(text: string): string {
  return String(text ?? "")
    .replace(AUTH_SCHEME_RE, "$1 <redacted>")
    .replace(AUTHORIZATION_RE, "$1<redacted>")
    .replace(TOKEN_ENV_RE, "$1<redacted>")
    .replace(TOKEN_FLAG_RE, "$1<redacted>")
    .replace(TOKEN_QUERY_RE, "$1<redacted>")
    .replace(CREDENTIALS_JSON_RE, "$1<redacted>")
    .replace(JWT_RE, "<redacted-token>")
    .replace(USERINFO_RE, "$1<redacted>@");
}

/** Full diagnostic redaction: secrets plus a non-extractable quick-tunnel domain. */
export function redactTunnelText(text: string): string {
  return redactSecrets(text).replace(QUICK_DOMAIN_RE, ".trycloudflare<redacted>");
}
