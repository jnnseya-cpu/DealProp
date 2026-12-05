import { describe, expect, it } from "vitest";
import { siteDedupKey, type LandOpportunity } from "../src/shared/domain/land/brownfield";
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
