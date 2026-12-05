import type { LandOpportunity } from "@shared/domain/land/brownfield";
import type { PlanningStatus } from "@shared/domain/land/types";

/**
 * Is a recorded consent still current? — the honesty check behind a "full
 * planning" badge.
 *
 * A brownfield register records a planning status as-at the date the register
 * was compiled, which is often years ago. In England a FULL permission lapses
 * three years after it is granted unless development has lawfully begun (Town
 * and Country Planning Act 1990 s.91, as amended by the Planning and Compulsory
 * Purchase Act 2004 s.51); an OUTLINE permission must have reserved matters
 * applied for within three years (s.92). So a register entry reading "full,
 * granted 2018" shown in 2026 is very likely a dead consent, and presenting it
 * as a live one is exactly the misleading impression the platform refuses to
 * give (decision #66 — an unknown is published as unknown, never omitted).
 *
 * This does NOT override the council's stated status. We cannot see whether work
 * started, and the council's own register is the authoritative source (decision
 * #6); mapping a date-expired entry to `lapsed` ourselves would invent a fact.
 * Instead it derives a caution the card shows alongside the status, so a sourcer
 * knows to confirm the consent is live before relying on it — and, when the
 * register gives no permission date at all, says so rather than implying one.
 *
 * Pure: `today` is passed in, never read from the clock, so the figure is
 * reproducible in a test (the same discipline as every dated score, #26/#65).
 */

/**
 * The England default lapse period for a full permission, in years (TCPA 1990
 * s.91). Outline's reserved-matters window is the same three years (s.92), so
 * one threshold covers both consent types the register records. Stated with its
 * authority here so no page or component hardcodes "3 years" (decision #4: law
 * lives in one place with its citation).
 */
export const CONSENT_LAPSE_YEARS = 3;
export const CONSENT_RULE_AS_OF = "2026-12-05";

export type ConsentCurrency =
  /** Consent recorded and granted within the lapse period — treat as live. */
  | "current"
  /** Consent recorded but its grant date is at/over the lapse period — likely dead. */
  | "likely-lapsed"
  /** Consent recorded but the register gives no date — cannot tell; confirm. */
  | "date-unrecorded";

export interface ConsentCaution {
  readonly currency: ConsentCurrency;
  /** The grant date the register gave, where it gave one (ISO, as recorded). */
  readonly permissionDate?: string;
  /** Whole years since the grant date, where known. */
  readonly ageYears?: number;
  /** A plain, reasoned sentence for the card — never a bare state (decision #6). */
  readonly note: string;
}

/** The consent statuses that are a live permission worth checking the currency of. */
function isConsent(status: PlanningStatus): status is "outline" | "reserved-matters" | "full" {
  return status === "outline" || status === "reserved-matters" || status === "full";
}

/** Whole years between two ISO dates (floor); undefined if either is unparseable. */
function wholeYearsBetween(fromIso: string, toIso: string): number | undefined {
  const from = Date.parse(fromIso);
  const to = Date.parse(toIso);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return undefined;
  // Calendar-aware whole years, not a 365.25 approximation, so "granted exactly
  // three years ago today" reads as 3, not 2.99.
  const f = new Date(from);
  const t = new Date(to);
  let years = t.getUTCFullYear() - f.getUTCFullYear();
  const beforeAnniversary =
    t.getUTCMonth() < f.getUTCMonth() ||
    (t.getUTCMonth() === f.getUTCMonth() && t.getUTCDate() < f.getUTCDate());
  if (beforeAnniversary) years -= 1;
  return years;
}

const STATUS_WORD: Record<"outline" | "reserved-matters" | "full", string> = {
  outline: "outline",
  "reserved-matters": "reserved-matters",
  full: "full",
};

/**
 * Derive the consent-currency caution for an opportunity, or `undefined` when
 * there is nothing to caution about (the site is not recorded as consented, so
 * its status already says the honest thing — none / allocated / pre-application).
 */
export function consentCaution(opp: LandOpportunity, today: string): ConsentCaution | undefined {
  if (!isConsent(opp.planningStatus)) return undefined;
  const word = STATUS_WORD[opp.planningStatus];

  const date = typeof opp.permissionDate === "string" && opp.permissionDate.trim() !== "" ? opp.permissionDate.trim() : undefined;
  if (date === undefined) {
    return {
      currency: "date-unrecorded",
      note: `The register records a ${word} permission but not the date it was granted. A permission lapses after ${CONSENT_LAPSE_YEARS} years unless work has started, so confirm the consent is still live before relying on it.`,
    };
  }

  const ageYears = wholeYearsBetween(date, today);
  if (ageYears === undefined) {
    return {
      currency: "date-unrecorded",
      permissionDate: date,
      note: `The register gives a ${word} permission but its date (${date}) could not be read. Confirm the consent is still live before relying on it.`,
    };
  }

  if (ageYears >= CONSENT_LAPSE_YEARS) {
    return {
      currency: "likely-lapsed",
      permissionDate: date,
      ageYears,
      note: `${word.charAt(0).toUpperCase()}${word.slice(1)} permission granted ${date} — ${ageYears} years ago. A permission lapses after ${CONSENT_LAPSE_YEARS} years unless development has lawfully begun, so this consent has very likely expired. Confirm it on the authority's planning portal before relying on it.`,
    };
  }

  return {
    currency: "current",
    permissionDate: date,
    ageYears,
    note: `${word.charAt(0).toUpperCase()}${word.slice(1)} permission granted ${date} — within the ${CONSENT_LAPSE_YEARS}-year life of a consent, so treat as live (still worth confirming work has started).`,
  };
}
