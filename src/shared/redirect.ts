/**
 * Is a post-sign-in redirect target a safe, same-origin path?
 *
 * The sign-in form carries a `next` parameter so a person sent to sign in from a
 * deep link lands back where they were. An attacker controls that parameter in a
 * phishing link, so it must be constrained to a path on THIS origin — never an
 * absolute or protocol-relative URL that bounces the freshly-signed-in operator
 * off to another site.
 *
 * The naive check `next.startsWith("/") && !next.startsWith("//")` is not
 * enough: `"/\\evil.com"` passes it (the second character is a backslash, not a
 * slash) and several browsers normalise `\` to `/` in a location, turning it
 * into the protocol-relative `//evil.com`. So a safe path must start with a
 * single `/`, must not start with `//` or `/\`, and must contain no backslash
 * or control character anywhere. Anything else falls back to a fixed default at
 * the call site.
 */
export function isSafeInternalPath(next: unknown): next is string {
  if (typeof next !== "string" || next === "") return false;
  if (next[0] !== "/") return false; // must be origin-relative
  if (next[1] === "/" || next[1] === "\\") return false; // protocol-relative (or backslash-normalised)
  // A backslash anywhere can be normalised to a slash by the browser, and a
  // control character has no place in a path; reject either outright.
  for (let i = 0; i < next.length; i += 1) {
    const code = next.charCodeAt(i);
    if (next[i] === "\\" || code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

/** The target to redirect to: `next` if it is a safe internal path, else `fallback`. */
export function safeRedirect(next: unknown, fallback: string): string {
  return isSafeInternalPath(next) ? next : fallback;
}
