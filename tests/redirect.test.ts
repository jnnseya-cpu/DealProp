import { describe, expect, it } from "vitest";
import { isSafeInternalPath, safeRedirect } from "../src/shared/redirect";

/**
 * The post-sign-in redirect guard. The attack it closes is a phishing `next`
 * that bounces a freshly-signed-in operator off-site.
 */
describe("isSafeInternalPath", () => {
  it("accepts ordinary origin-relative paths, with query and fragment", () => {
    for (const ok of ["/deals", "/deals/abc", "/operator/agents?x=1", "/a#b", "/"]) {
      expect(isSafeInternalPath(ok)).toBe(true);
    }
  });

  it("rejects absolute and protocol-relative URLs", () => {
    for (const bad of ["https://evil.com", "//evil.com", "http://x", "evil.com", ""]) {
      expect(isSafeInternalPath(bad)).toBe(false);
    }
  });

  it("rejects the backslash bypass that browsers normalise to //", () => {
    // The whole reason the naive `startsWith('//')` check was not enough.
    for (const bad of ["/\\evil.com", "/\\/evil.com", "/foo\\bar", "\\\\evil.com"]) {
      expect(isSafeInternalPath(bad)).toBe(false);
    }
  });

  it("rejects control characters and non-strings", () => {
    expect(isSafeInternalPath("/foo\nbar")).toBe(false);
    expect(isSafeInternalPath("/foo\tbar")).toBe(false);
    expect(isSafeInternalPath("/foo\x7f")).toBe(false);
    expect(isSafeInternalPath(undefined)).toBe(false);
    expect(isSafeInternalPath(123)).toBe(false);
  });

  it("safeRedirect falls back for an unsafe target and passes a safe one through", () => {
    expect(safeRedirect("/\\evil.com", "/deals")).toBe("/deals");
    expect(safeRedirect("https://evil.com", "/deals")).toBe("/deals");
    expect(safeRedirect("/account/passport", "/deals")).toBe("/account/passport");
  });
});
