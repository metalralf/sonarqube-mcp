/**
 * Small string helpers written without regular expressions, so they run in linear time on
 * any input (SonarQube rule S8786 flags backtracking-prone patterns).
 */

export function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47 /* / */) end--;
  return s.slice(0, end);
}

/** Remove every `<...>` tag, keeping the text between tags. */
export function stripTags(html: string): string {
  let out = '';
  let i = 0;
  while (i < html.length) {
    const open = html.indexOf('<', i);
    if (open === -1) {
      out += html.slice(i);
      break;
    }
    const close = html.indexOf('>', open + 1);
    if (close === -1) {
      out += html.slice(i); // an unterminated "<" is text, not a tag
      break;
    }
    out += html.slice(i, open);
    i = close + 1;
  }
  return out;
}

/** Remove trailing spaces and tabs from every line. */
export function trimLineEnds(s: string): string {
  return s
    .split('\n')
    .map((l) => l.trimEnd())
    .join('\n');
}

/** The credentials of an `Authorization: Bearer <token>` header, or undefined. */
export function bearerToken(header: string | undefined): string | undefined {
  if (!header || header.length < 8 || header.slice(0, 6).toLowerCase() !== 'bearer') return undefined;
  const rest = header.slice(6);
  if (rest[0] !== ' ' && rest[0] !== '\t') return undefined;
  const token = rest.trim();
  return token || undefined;
}

/** The path of a request target such as "/mcp?x=1", without query or fragment. */
export function requestPath(target: string | undefined): string {
  const t = target ?? '/';
  const end = [t.indexOf('?'), t.indexOf('#')].filter((i) => i !== -1).reduce((a, b) => Math.min(a, b), t.length);
  return t.slice(0, end) || '/';
}
