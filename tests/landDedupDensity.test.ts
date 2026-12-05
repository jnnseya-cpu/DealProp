import { describe, expect, it } from "vitest";
import { siteDedupKey, dedupeStoredSites, type LandOpportunity, type StoredBrownfieldSite } from "../src/shared/domain/land/brownfield";
import { densityFlag, HIGH_DENSITY_DPH } from "../src/shared/domain/land/capacity";

function opp(over: Partial<LandOpportunity> & { reference: string }): LandOpportunity {
  return {
    id: over.reference,
    kind: "brownfield",
    name: "A site",
    areaHectares: 1,
    planningStatus: "full",
    ownershipPublic: true,
    asOf: "2024-01-01",
    ...over,
  };
}

describe("siteDedupKey — collapses a re-listed site, keeps distinct plots", () => {
  it("the same site under two register references gets one key", () => {
    // Birmingham C437 and CC437: same address, 0.13 ha, same authority.
    const a = opp({ reference: "C437", name: "3-4 Bishopgate Street, Ladywood", areaHectares: 0.13, organisationEntity: 55 });
    const b = opp({ reference: "CC437", name: "3-4 Bishopgate Street, Ladywood", areaHectares: 0.13, organisationEntity: 55 });
    expect(siteDedupKey(a)).toBe(siteDedupKey(b));
  });

  it("capacity, consent and date revisions do NOT split one site", () => {
    const a = opp({ reference: "C437", name: "3-4 Bishopgate Street", areaHectares: 0.13, organisationEntity: 55, maxUnits: 142, permissionDate: "2018-01-01", asOf: "2018-09-21" });
    const b = opp({ reference: "CC437", name: "3-4 Bishopgate Street", areaHectares: 0.13, organisationEntity: 55, maxUnits: 150, permissionDate: "2019-01-01", asOf: "2019-12-31" });
    expect(siteDedupKey(a)).toBe(siteDedupKey(b));
  });

  it("two distinct plots at one address (different area) keep different keys", () => {
    // Newhall/Charlotte Street C422A (0.42 ha) vs C422B (0.2 ha).
    const a = opp({ reference: "C422A", name: "Land corner of Newhall Street and Charlotte Street", areaHectares: 0.42, organisationEntity: 55 });
    const b = opp({ reference: "C422B", name: "Land corner of Newhall Street and Charlotte Street", areaHectares: 0.2, organisationEntity: 55 });
    expect(siteDedupKey(a)).not.toBe(siteDedupKey(b));
  });

  it("label normalisation is punctuation- and case-insensitive", () => {
    const a = opp({ reference: "x1", name: "3-4 Bishopgate Street, Ladywood", areaHectares: 0.5, organisationEntity: 55 });
    const b = opp({ reference: "x2", name: "3-4  BISHOPGATE  STREET  Ladywood", areaHectares: 0.5, organisationEntity: 55 });
    expect(siteDedupKey(a)).toBe(siteDedupKey(b));
  });

  it("different authorities are never merged even on an identical label and area", () => {
    const a = opp({ reference: "r1", name: "High Street", areaHectares: 1, organisationEntity: 10 });
    const b = opp({ reference: "r2", name: "High Street", areaHectares: 1, organisationEntity: 20 });
    expect(siteDedupKey(a)).not.toBe(siteDedupKey(b));
  });

  it("when the label is only the bare reference, nothing is merged (no evidence)", () => {
    // mapBrownfieldEntity falls back name -> reference when no address/name.
    const a = opp({ reference: "REF-A", name: "REF-A", areaHectares: 1, organisationEntity: 10 });
    const b = opp({ reference: "REF-B", name: "REF-B", areaHectares: 1, organisationEntity: 10 });
    expect(siteDedupKey(a)).not.toBe(siteDedupKey(b));
  });
});

describe("dedupeStoredSites — keeps the best copy, names the rest to remove", () => {
  const rec = (over: Partial<LandOpportunity> & { reference: string }, score = 100): StoredBrownfieldSite => ({
    opportunity: opp(over),
    score,
  });

  it("a site with no duplicate is kept and nothing is removed", () => {
    const { keep, removeRefs } = dedupeStoredSites([rec({ reference: "A", name: "A St", areaHectares: 1, organisationEntity: 1 })]);
    expect(keep).toHaveLength(1);
    expect(removeRefs).toEqual([]);
  });

  it("collapses a vintage duplicate, keeping the most recent register entry", () => {
    const older = rec({ reference: "C437", name: "3-4 Bishopgate Street", areaHectares: 0.13, organisationEntity: 55, asOf: "2018-09-21" });
    const newer = rec({ reference: "CC437", name: "3-4 Bishopgate Street", areaHectares: 0.13, organisationEntity: 55, asOf: "2019-12-31" });
    const { keep, removeRefs } = dedupeStoredSites([older, newer]);
    expect(keep).toHaveLength(1);
    expect(keep[0]!.opportunity.reference).toBe("CC437"); // newer asOf wins
    expect(removeRefs).toEqual(["C437"]);
  });

  it("when entry dates tie, prefers the copy carrying a permission date", () => {
    const withDate = rec({ reference: "X1", name: "Site", areaHectares: 1, organisationEntity: 7, asOf: "2020-01-01", permissionDate: "2019-01-01" });
    const without = rec({ reference: "X2", name: "Site", areaHectares: 1, organisationEntity: 7, asOf: "2020-01-01" });
    const { keep, removeRefs } = dedupeStoredSites([without, withDate]);
    expect(keep[0]!.opportunity.reference).toBe("X1");
    expect(removeRefs).toEqual(["X2"]);
  });

  it("never merges distinct plots at one address (different area)", () => {
    const a = rec({ reference: "C422A", name: "Newhall/Charlotte", areaHectares: 0.42, organisationEntity: 55 });
    const b = rec({ reference: "C422B", name: "Newhall/Charlotte", areaHectares: 0.2, organisationEntity: 55 });
    const { keep, removeRefs } = dedupeStoredSites([a, b]);
    expect(keep).toHaveLength(2);
    expect(removeRefs).toEqual([]);
  });

  it("is idempotent in effect: the kept set has no remaining duplicates", () => {
    const all = [
      rec({ reference: "A1", name: "One", areaHectares: 1, organisationEntity: 1, asOf: "2020-01-01" }),
      rec({ reference: "A2", name: "One", areaHectares: 1, organisationEntity: 1, asOf: "2021-01-01" }),
      rec({ reference: "A3", name: "One", areaHectares: 1, organisationEntity: 1, asOf: "2019-01-01" }),
    ];
    const { keep, removeRefs } = dedupeStoredSites(all);
    expect(keep).toHaveLength(1);
    expect(keep[0]!.opportunity.reference).toBe("A2"); // the latest vintage
    expect([...removeRefs].sort()).toEqual(["A1", "A3"]);
    // Running again over the kept set removes nothing.
    expect(dedupeStoredSites(keep).removeRefs).toEqual([]);
  });
});

describe("densityFlag — flags only towers-scale register capacities", () => {
  it("flags an extreme city-centre figure", () => {
    // Former Irish Centre: 454 on 0.12 ha ≈ 3,783/ha.
    const f = densityFlag(opp({ reference: "r", areaHectares: 0.12, maxUnits: 454 }));
    expect(f).toBeDefined();
    expect(f?.perHectare).toBe(3783);
    expect(f?.note).toMatch(/dwellings per hectare/);
  });

  it("does not flag an ordinary suburban density", () => {
    // Oxford Road: 77 on 3.1 ha ≈ 25/ha.
    expect(densityFlag(opp({ reference: "r", areaHectares: 3.1, maxUnits: 77 }))).toBeUndefined();
  });

  it("does not flag a merely-dense urban scheme below the threshold", () => {
    // Newhall/Charlotte: 142 on 0.42 ha ≈ 338/ha (< 400).
    expect(densityFlag(opp({ reference: "r", areaHectares: 0.42, maxUnits: 142 }))).toBeUndefined();
  });

  it("is computed on the top-end claim and uses min when that is all there is", () => {
    const f = densityFlag(opp({ reference: "r", areaHectares: 0.1, minUnits: 60 }));
    expect(f?.units).toBe(60);
    expect(f?.perHectare).toBe(600);
  });

  it("the threshold is the boundary: exactly HIGH_DENSITY_DPH flags", () => {
    const f = densityFlag(opp({ reference: "r", areaHectares: 1, maxUnits: HIGH_DENSITY_DPH }));
    expect(f).toBeDefined();
    const below = densityFlag(opp({ reference: "r", areaHectares: 1, maxUnits: HIGH_DENSITY_DPH - 1 }));
    expect(below).toBeUndefined();
  });

  it("returns nothing when the register gave no capacity", () => {
    expect(densityFlag(opp({ reference: "r", areaHectares: 0.1 }))).toBeUndefined();
  });
});
