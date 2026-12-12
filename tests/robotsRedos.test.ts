import { describe, expect, it } from "vitest";
import { parseRobots, robotsAllows } from "@backend/discovery/robots";

/**
 * The robots path matcher must be linear, not a regex that a crafted robots.txt
 * can drive into catastrophic backtracking (a crawled host serves this file, so
 * it is attacker-influenced). These pin both correctness and the absence of the
 * ReDoS.
 */
describe("robots wildcard matching is correct", () => {
  const allow = (pattern: string, path: string): boolean =>
    robotsAllows(parseRobots(`User-agent: *\nDisallow: ${pattern}`), path).allowed;

  it("prefix match: a disallowed prefix blocks everything under it", () => {
    expect(allow("/admin", "/admin")).toBe(false);
    expect(allow("/admin", "/admin/users")).toBe(false);
    expect(allow("/admin", "/public")).toBe(true);
  });

  it("a mid-path star matches any span", () => {
    expect(allow("/a/*/c", "/a/anything/c")).toBe(false);
    expect(allow("/a/*/c", "/a/x/y/c")).toBe(false);
    expect(allow("/a/*/c", "/a/c")).toBe(true); // nothing between -> not matched
  });

  it("the $ anchor requires the path to end there", () => {
    expect(allow("/*.pdf$", "/terms.pdf")).toBe(false);
    expect(allow("/*.pdf$", "/terms.pdf.html")).toBe(true);
  });

  it("multiple stars still resolve correctly", () => {
    expect(allow("/a*b*c", "/axxbyyc")).toBe(false);
    expect(allow("/a*b*c", "/axxbyy")).toBe(true); // no trailing c
  });
});

describe("robots matching cannot be driven into catastrophic backtracking", () => {
  it("a pathological star pattern is matched in well under a second", () => {
    // The classic ReDoS: many '*' followed by a literal that fails to match a
    // long run of the repeated character. A regex of `a.*a.*…aQ` would hang.
    const pattern = `/${"a*".repeat(40)}Q`;
    const path = `/${"a".repeat(50_000)}`; // long, and never contains Q
    const rules = parseRobots(`User-agent: *\nDisallow: ${pattern}`);

    const start = Date.now();
    const decision = robotsAllows(rules, path);
    const elapsed = Date.now() - start;

    // No match (there is no Q), and crucially it returns fast.
    expect(decision.allowed).toBe(true);
    expect(elapsed).toBeLessThan(500);
  });

  it("drops an absurdly over-starred or over-long rule at parse time", () => {
    const tooStarred = `/${"*".repeat(500)}x`;
    // Dropped as a rule -> nothing is disallowed by it -> path is allowed.
    expect(robotsAllows(parseRobots(`User-agent: *\nDisallow: ${tooStarred}`), "/x").allowed).toBe(true);

    const tooLong = `/${"a".repeat(5000)}`;
    expect(robotsAllows(parseRobots(`User-agent: *\nDisallow: ${tooLong}`), tooLong).allowed).toBe(true);
  });
});
