import { describe, expect, it } from "vitest";
import { consentCaution, CONSENT_LAPSE_YEARS } from "../src/shared/domain/land/consent";
import { mapBrownfieldEntity, type LandOpportunity } from "../src/shared/domain/land/brownfield";
import type { PlanningStatus } from "../src/shared/domain/land/types";

/**
 * The consent-currency caution: a "full planning" badge from a register compiled
 * years ago must not be presented as a live consent. This pins the honesty rule
 * (decision #66) and the England lapse period (TCPA 1990 s.91 — three years).
 */

const TODAY = "2026-12-05";

function opp(status: PlanningStatus, permissionDate?: string): LandOpportunity {
  return {
    id: "ref-1",
    reference: "ref-1",
    kind: "brownfield",
    name: "A site",
    areaHectares: 1,
    planningStatus: status,
    ...(permissionDate !== undefined ? { permissionDate } : {}),
    ownershipPublic: true,
    asOf: "2018-12-01",
  };
}

describe("consentCaution", () => {
  it("says nothing for a site that is not recorded as consented", () => {
    for (const status of ["none", "allocated", "pre-application", "lapsed", "refused"] as const) {
      expect(consentCaution(opp(status), TODAY)).toBeUndefined();
    }
  });

  it("flags a full permission granted beyond the lapse period as likely lapsed", () => {
    const c = consentCaution(opp("full", "2018-06-01"), TODAY);
    expect(c?.currency).toBe("likely-lapsed");
    expect(c?.ageYears).toBe(8);
    expect(c?.note).toContain("granted 2018-06-01");
    expect(c?.note).toMatch(/lapse|expired/i);
  });

  it("treats a recent permission as current (but still worth confirming)", () => {
    const c = consentCaution(opp("full", "2025-06-01"), TODAY);
    expect(c?.currency).toBe("current");
    expect(c?.ageYears).toBe(1);
  });

  it("the boundary is inclusive: exactly the lapse period old is likely lapsed", () => {
    // Granted exactly three years before today → age === CONSENT_LAPSE_YEARS.
    const c = consentCaution(opp("full", "2023-12-05"), TODAY);
    expect(c?.ageYears).toBe(CONSENT_LAPSE_YEARS);
    expect(c?.currency).toBe("likely-lapsed");
  });

  it("one day short of the anniversary is still within life", () => {
    const c = consentCaution(opp("full", "2023-12-06"), TODAY);
    expect(c?.ageYears).toBe(CONSENT_LAPSE_YEARS - 1);
    expect(c?.currency).toBe("current");
  });

  it("a consented site with no recorded date is date-unrecorded, never assumed current", () => {
    const c = consentCaution(opp("outline"), TODAY);
    expect(c?.currency).toBe("date-unrecorded");
    expect(c?.note).toMatch(/not the date|not .*granted|confirm/i);
  });

  it("an unparseable date is treated as unrecorded, not as age zero", () => {
    const c = consentCaution(opp("full", "not-a-date"), TODAY);
    expect(c?.currency).toBe("date-unrecorded");
  });

  it("a future-dated permission does not read as negative age", () => {
    // to < from → wholeYearsBetween returns undefined → date-unrecorded, not a
    // nonsense negative age that would read as "current".
    const c = consentCaution(opp("full", "2030-01-01"), TODAY);
    expect(c?.currency).toBe("date-unrecorded");
  });
});

describe("the brownfield mapper reads the permission date (distinct from entry date)", () => {
  it("captures permission-date and the common aliases", () => {
    const base = {
      reference: "r1",
      hectares: "1.5",
      "planning-permission-status": "permissioned",
      "planning-permission-type": "full-planning-permission",
      "entry-date": "2024-12-01",
    };
    expect(mapBrownfieldEntity({ ...base, "permission-date": "2019-03-01" })?.permissionDate).toBe("2019-03-01");
    expect(mapBrownfieldEntity({ ...base, "permissioned-date": "2019-03-02" })?.permissionDate).toBe("2019-03-02");
    expect(mapBrownfieldEntity({ ...base, "planning-permission-date": "2019-03-03" })?.permissionDate).toBe("2019-03-03");
  });

  it("leaves permissionDate undefined when the register gives no date", () => {
    const o = mapBrownfieldEntity({
      reference: "r2",
      hectares: "1",
      "planning-permission-status": "permissioned",
      "planning-permission-type": "full-planning-permission",
      "entry-date": "2024-12-01",
    });
    expect(o?.permissionDate).toBeUndefined();
    // And the entry date is NOT borrowed as the permission date.
    expect(o?.asOf).toBe("2024-12-01");
  });

  it("end to end: a register entry with an old full permission cautions as likely lapsed", () => {
    const o = mapBrownfieldEntity({
      reference: "r3",
      hectares: "0.45",
      "planning-permission-status": "permissioned",
      "planning-permission-type": "full-planning-permission",
      "permission-date": "2017-12-01",
      "entry-date": "2024-12-05",
    });
    expect(o).toBeDefined();
    const c = consentCaution(o as LandOpportunity, TODAY);
    expect(c?.currency).toBe("likely-lapsed");
  });
});
