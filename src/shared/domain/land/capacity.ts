import type { LandOpportunity } from "@shared/domain/land/brownfield";

/**
 * Is the register's own dwelling capacity implausibly high for the site area?
 *
 * The register's capacity is the authority's figure and leads the card — we do
 * not override it (decision #6). But some entries read as extreme densities: a
 * 0.12 ha site at 454 dwellings is ~3,800 per hectare, which is a tall-building
 * scheme and may be genuine — or may be a figure that deserves a second look
 * (a floorspace read as units, a typo, a gross/net confusion). The honest move
 * is neither to hide it nor to trust it blindly: show it, and flag it to verify.
 *
 * This is deliberately a high bar. Ordinary and even high-density low-rise
 * schemes never approach it (suburban ~30-50/ha, dense urban ~100-250/ha), so a
 * flag means "this is a towers-scale number, confirm it", not "this looks wrong".
 *
 * Pure and figure-free beyond the one threshold, which is stated once here so no
 * page hardcodes it. Computed on the register capacity only (the LPA's figure),
 * never the engine's indicative estimate — the engine's density-band number is
 * incapable of being extreme, so flagging it would be meaningless.
 */

/**
 * Dwellings per net hectare above which a register capacity is flagged to
 * verify. Chosen so only towers-scale figures trip it: the densest conventional
 * UK residential schemes sit well below this, and every value above it in the
 * live feed was a city-centre high-rise whose number is worth confirming.
 */
export const HIGH_DENSITY_DPH = 400;

export interface DensityFlag {
  /** The register capacity used (the top-end claim: max, else min). */
  readonly units: number;
  /** Dwellings per hectare, rounded, for the note. */
  readonly perHectare: number;
  readonly note: string;
}

/**
 * The density verify-flag for an opportunity, or `undefined` when the register
 * capacity is absent (nothing to check) or within an ordinary range.
 */
export function densityFlag(opp: LandOpportunity): DensityFlag | undefined {
  // The top-end claim is what a flag is about; fall back to min where that is
  // all the register gives.
  const units = opp.maxUnits ?? opp.minUnits;
  if (units === undefined || units <= 0) return undefined;
  if (!Number.isFinite(opp.areaHectares) || opp.areaHectares <= 0) return undefined;

  const perHectare = units / opp.areaHectares;
  if (perHectare < HIGH_DENSITY_DPH) return undefined;

  const rounded = Math.round(perHectare);
  return {
    units,
    perHectare: rounded,
    note: `The register's capacity of ${units} on ${opp.areaHectares} ha is about ${rounded.toLocaleString("en-GB")} dwellings per hectare — a tall-building density. It may be a genuine high-rise scheme, but confirm the figure (and the storeys it assumes) before relying on it.`,
  };
}
