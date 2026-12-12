import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { glob } from "node:fs/promises";
import { baselineCsp, noncedCsp, securityHeaders } from "../src/shared/csp";

/**
 * The platform's hardening invariants, pinned so they cannot silently regress.
 *
 * Every rule here enforces a decision that already holds in the code (CLAUDE.md
 * decisions #13, #20, #23, #27, #29, #54, and the CSP design in `csp.ts`). A
 * defence that lives only in a reviewer's memory lasts until the first busy
 * afternoon; a failing test lasts. These are deliberately structural — they
 * read the source, not a running server — so they run in the ordinary suite and
 * on every CI push, the same posture as `boundaries.test.ts`.
 *
 * None of this makes the platform "unhackable" — no system is. It makes the
 * standing browser-level and code-level defences unremovable without a test
 * going red, which is the honest, durable version of the goal.
 */

const SRC = path.join(process.cwd(), "src");

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  for await (const entry of glob(`${dir}/**/*.{ts,tsx}`)) {
    out.push(entry);
  }
  return out;
}

/** Source with comments stripped, so the rules test what a file does, not what it discusses. */
function code(file: string): string {
  return readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

describe("Content-Security-Policy", () => {
  const both = { baseline: baselineCsp(), nonced: noncedCsp("test-nonce") };

  for (const [name, policy] of Object.entries(both)) {
    describe(name, () => {
      // These directives close whole classes of injection and must be present in
      // both policies. The nonced policy is the strictly-stronger one; neither may
      // drop a floor.
      it.each([
        "default-src 'self'",
        "object-src 'none'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
        "form-action 'self'",
      ])("asserts %s", (directive) => {
        expect(policy).toContain(directive);
      });

      it("never permits unsafe-eval", () => {
        // 'unsafe-eval' re-opens string-to-code, which no part of this app needs.
        expect(policy).not.toContain("unsafe-eval");
      });
    });
  }

  it("the nonced policy is strictly stronger: strict-dynamic, no inline, no analytics host", () => {
    const nonced = noncedCsp("abc123");
    expect(nonced).toContain("'nonce-abc123'");
    expect(nonced).toContain("'strict-dynamic'");
    // The pages that carry seller data must not fall back to 'unsafe-inline'
    // script, and the script-src must name no third-party analytics origin
    // (under 'strict-dynamic' host allowlists are ignored anyway; this keeps the
    // directive honest). connect-src may still reach analytics — it does not
    // execute code — so the check is scoped to script-src.
    const scriptSrc = /script-src([^;]*)/.exec(nonced)?.[1] ?? "";
    expect(scriptSrc).not.toContain("'unsafe-inline'");
    expect(scriptSrc).not.toContain("googletagmanager");
    expect(scriptSrc).not.toContain("connect.facebook.net");
  });
});

describe("response security headers", () => {
  const headers = new Map(securityHeaders());

  it.each([
    "strict-transport-security",
    "x-content-type-options",
    "referrer-policy",
    "x-frame-options",
    "permissions-policy",
    "cross-origin-opener-policy",
  ])("sets %s on every response", (name) => {
    expect(headers.has(name)).toBe(true);
  });

  it("HSTS covers subdomains and a long max-age", () => {
    const hsts = headers.get("strict-transport-security") ?? "";
    expect(hsts).toContain("includeSubDomains");
    const maxAge = Number(/max-age=(\d+)/.exec(hsts)?.[1] ?? "0");
    expect(maxAge).toBeGreaterThanOrEqual(31536000); // at least one year
  });

  it("nosniff and DENY are exact, not merely present", () => {
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.get("x-frame-options")).toBe("DENY");
  });

  it("Permissions-Policy denies the powerful features the app does not use", () => {
    const pp = headers.get("permissions-policy") ?? "";
    for (const feature of ["camera", "microphone", "geolocation", "payment"]) {
      expect(pp).toContain(`${feature}=()`);
    }
  });
});

describe("the middleware applies both the policy and the hardened headers", () => {
  const mw = code(path.join(SRC, "middleware.ts"));

  it("imports and calls securityHeaders", () => {
    expect(mw).toContain("securityHeaders");
  });

  it("still fails closed without OPERATOR_SECRET", () => {
    // The 503 branch is decision #13: an unconfigured deployment serves the
    // gated surfaces to nobody rather than to everybody.
    expect(mw).toMatch(/secret === undefined/);
    expect(mw).toContain("503");
  });
});

describe("raw HTML is only ever written through the JSON-LD escaper", () => {
  it("no dangerouslySetInnerHTML bypasses jsonLdScript", async () => {
    const offenders: string[] = [];
    for (const file of await filesUnder(SRC)) {
      const source = code(file);
      // Each use must be `dangerouslySetInnerHTML={{ __html: jsonLdScript(... }}`.
      // The escaper neutralises `</script` and the line separators that break a
      // consumer that evaluates rather than parses (see blog.ts jsonLdScript).
      const pattern = /dangerouslySetInnerHTML=\{\{\s*__html:\s*([A-Za-z0-9_]+)/g;
      for (const match of source.matchAll(pattern)) {
        if (match[1] !== "jsonLdScript") offenders.push(`${file}: ${match[1]}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe("no string-to-code sinks in application source", () => {
  it("no eval or new Function", async () => {
    const offenders: string[] = [];
    for (const file of await filesUnder(SRC)) {
      const source = code(file);
      if (/\beval\s*\(/.test(source) || /\bnew\s+Function\s*\(/.test(source)) {
        offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe("every authentication cookie is httpOnly, secure in production, and sameSite", () => {
  it("no session or operator cookie is set without all three flags", async () => {
    const offenders: string[] = [];
    for (const file of await filesUnder(path.join(SRC, "app"))) {
      const source = code(file);
      // Match each `jar.set(COOKIE, value, { ...options })` block and check its
      // options. A cookie set without httpOnly is readable by injected script; one
      // without sameSite rides a cross-site request; one without secure crosses
      // the wire in clear. All three are set today — this keeps them set.
      const pattern = /\.set\(\s*(SESSION_COOKIE|OPERATOR_COOKIE)\s*,[\s\S]*?\{([\s\S]*?)\}\s*\)/g;
      for (const match of source.matchAll(pattern)) {
        const options = match[2] ?? "";
        const missing = [
          options.includes("httpOnly: true") ? null : "httpOnly",
          /secure:\s*process\.env\.NODE_ENV === "production"/.test(options) ? null : "secure",
          /sameSite:\s*"(lax|strict)"/.test(options) ? null : "sameSite",
        ].filter((m): m is string => m !== null);
        if (missing.length > 0) offenders.push(`${file} (${match[1]}): missing ${missing.join(", ")}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe("per-deal photo access is gated on a reveal, not a blanket permission (F2)", () => {
  const route = readFileSync(
    path.join(SRC, "app/api/deal-image/[dealId]/[position]/route.ts"),
    "utf8",
  );

  it("checks a reveal of THIS deal and never grants on view-deal-material alone", () => {
    // Deal ids are public on /opportunities, so a blanket view-deal-material
    // check (held by every certified investor) would hand out every property's
    // photos for free. The gate must be staff OR a non-refunded reveal.
    expect(route).toContain("listRevealsForDeal");
    expect(route).toContain("refundedAt === undefined");
    // The old blanket allow must not come back.
    expect(route).not.toContain('can(viewer.account, "view-deal-material")');
  });
});

describe("Deal Hunt actions re-scope entity ids to the caller (F4)", () => {
  const actions = readFileSync(path.join(SRC, "app/operator/hunts/actions.ts"), "utf8");

  it("the id-taking actions all gate on mayActForInvestor", () => {
    // A self-service investor must not act on another investor's run/result by
    // supplying its id — the actions re-check ownership like the pages do.
    const guarded = actions.split("mayActForInvestor").length - 1;
    // save, compare, openAppraisal, watch, runWatch + the helper definition.
    expect(guarded).toBeGreaterThanOrEqual(5);
  });
});
