# Security

## An honest starting point

No system is impenetrable, and we do not claim this one is. Security here is
defence in depth and risk reduction: many independent layers, each closing a
class of attack, each pinned by a test or a gate so it cannot silently stop
working. The goal is not an unbreakable wall — there is no such thing — it is
that every standing defence is in place, enforced by the build, and that a
regression turns the build red instead of going unnoticed.

## Reporting a vulnerability

If you believe you have found a security issue, please email the address in
`CONTACT_EMAIL` for this deployment (shown in the site footer) with:

- what you found and where,
- the steps to reproduce it, and
- what an attacker could do with it.

Please do **not** open a public issue for a vulnerability, and please do not
test against real sellers' data. We will acknowledge a report, keep you updated
while we fix it, and credit you if you would like.

## What is in place

**Automated detection (`.github/workflows/security.yml`, on every push and
weekly).**

- **Dependency audit** — `npm audit` fails the build on a HIGH or CRITICAL
  advisory. The weekly run matters: a dependency safe today can have an advisory
  filed against it tomorrow with no commit of ours.
- **CodeQL / SAST** — GitHub static analysis for JavaScript/TypeScript
  (injection, unsafe deserialisation, path traversal, the CWE set). Results land
  in the repository's Security tab.
- **Secret scanning** — TruffleHog over the commit range, to catch a credential
  committed to the tree.

**Automated fixing (`.github/dependabot.yml`).** When an advisory is filed
against a package we use, Dependabot opens the update PR. CI gates that PR like
any other — typecheck, both storage engines' tests, build, preflight, audit,
SAST — so a fix is merged green, never blind.

**Hardening in the code, pinned by `tests/security.test.ts`.**

- **Content-Security-Policy**, in two halves (`src/shared/csp.ts`): a strong
  baseline on public pages and a strictly-stronger nonced + `strict-dynamic`
  policy on every page that carries personal data. `object-src`, `base-uri` and
  `frame-ancestors` are closed, `form-action` is same-origin, and `unsafe-eval`
  is never permitted.
- **Transport and framing headers** on every response: HSTS
  (`includeSubDomains`, preload-eligible, two-year max-age), `nosniff`,
  `Referrer-Policy` (so capability URLs do not leak cross-origin),
  `X-Frame-Options: DENY`, a `Permissions-Policy` denying camera / microphone /
  geolocation / payment, and `Cross-Origin-Opener-Policy: same-origin`.
- **No string-to-code sinks** — no `eval`, no `new Function` in application
  source — and all raw HTML goes through the JSON-LD escaper that neutralises
  `</script` and the line separators that break a consumer.
- **Authentication cookies** are `httpOnly`, `secure` in production, and
  `sameSite`, without exception.

**Design decisions that are themselves defences** (see `CLAUDE.md`, "Decisions
already made"):

- Operator surfaces are deny-by-default twice (middleware gate + per-page
  guard), fail closed without `OPERATOR_SECRET`, and are disallowed in
  `robots.txt` (#13, #19).
- Server actions check their own permission; the page guard does not cover them
  (#29).
- Nothing server-side reaches the browser bundle — enforced by
  `tests/boundaries.test.ts` (#54).
- No purchase request carries an amount; the price comes from the server (#23).
- The billing webhook is verified over raw bytes, claimed once, allowlisted by
  type, and amount-checked (#27).
- Money movements are idempotent and move at most once (#24).
- Rate limiting fails open and is per-process by design (#76); password hashing
  is scrypt with parameters stored alongside the hash (#77).
- Special-category data is sealed at rest; the deployment fails preflight
  without `DATA_ENCRYPTION_KEY`.

## What this does not do

- It does not prove the absence of vulnerabilities. SAST and audit find known
  patterns and known-vulnerable dependencies; neither is exhaustive.
- It does not replace a penetration test or a human security review before a
  real launch. `docs/GO-LIVE.md` is the launch gate.
- It does not secure the hosting environment, DNS, or the operator's own
  credentials — those are the deployment's responsibility.

Treat this file as the current, enforced posture, not a guarantee. If you can
make a test here go red, you have found something worth reporting.

## Full-system audit — 2026-12-12

A deep audit across authentication, authorisation, injection, SSRF, crypto,
ReDoS, path traversal, deserialization and information leakage. The core was
found sound (parameterised SQL throughout, authenticated field encryption,
CSPRNG tokens, raw-body webhook verification, scrypt with stored parameters,
constant-time comparisons everywhere, no command-injection or string-to-code
sinks, images stored inline so no path traversal). Six issues were found and
fixed, each pinned by a regression test:

- **Rate-limit bypass via `X-Forwarded-For` spoofing (high).** The client was
  read from the left of the chain, which a client controls behind an appending
  proxy — rotating it gave a fresh bucket per request and defeated the sign-in
  flood protection. Now read from the right (`TRUSTED_PROXY_HOPS`, default 1).
- **Property-photo access not gated on a reveal (medium).** The image route
  allowed any `view-deal-material` holder to fetch any deal's photos; deal ids
  are public, so it bypassed the paid reveal. Now staff-or-reveal-of-this-deal.
- **ReDoS in robots.txt matching (medium).** A crafted `robots.txt` on a crawled
  host could drive the path matcher into catastrophic backtracking. Replaced the
  regex with a linear matcher and capped pattern size at parse time.
- **Inert SSRF DNS-rebinding guard (medium/low).** The Fetcher's rebinding
  defence was never wired in production. Now on by default (a `node:dns`
  resolver), and the resolve check runs before the first byte (robots included).
- **Open redirect in operator sign-in (low).** `/\evil.com` slipped the `//`
  check; several browsers normalise `\` to `/`. Now a strict same-origin path
  check (`isSafeInternalPath`).
- **Deal Hunt actions not re-scoped to the caller (low).** Snapshot/compare/
  appraisal/watch actions now re-check run ownership, matching the page guards.

Residual, accepted for now: the email-extraction regex in discovery runs on
fetched HTML capped at 2MB; it is polynomial, not catastrophic, and runs only on
the operator/cron crawl path — noted, not fixed. As ever, this is defence in
depth, not a guarantee of invulnerability.
