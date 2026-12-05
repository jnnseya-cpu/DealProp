import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bps, fromMajor, pct } from "@shared/money";
import { availableBalance, standing } from "@shared/domain/ledger";
import type { BuyBox } from "@shared/domain/matching";
import type { Subscriber } from "@shared/domain/newsletter";
import type { DealRecord, Store } from "@backend/store/schema";
import type { PricePaidSale } from "@backend/sources/pricePaidBulk";
import type { SourcedLead } from "@shared/domain/sourcedLead";
import type { IntakeConversation } from "@shared/domain/intakeConversation";
import { beginRun, closeRun, type AgentRunSeed } from "@shared/domain/agentRun";
import { openTask, resolveTask } from "@shared/domain/operatorTask";
import { fileStore } from "@backend/store/fileStore";

/**
 * Contract tests for the store.
 *
 * The same suite runs against both engines. That is the point: the repository
 * exists so persistence can be swapped without any engine code changing, and
 * the only way that claim stays true is if both implementations are held to one
 * set of behaviours.
 *
 * Postgres is skipped when TEST_DATABASE_URL is unset, so the suite still runs
 * on a machine with no database. A skip is reported rather than passed
 * silently — a green run that quietly tested one engine would be worse than no
 * test at all.
 */

const TEST_URL = process.env.TEST_DATABASE_URL;

function subscriber(overrides: Partial<Subscriber> = {}): Subscriber {
  return {
    id: "sub-1",
    email: "someone@example.com",
    audiences: ["investor"],
    status: "pending",
    confirmToken: "confirm-1",
    unsubscribeToken: "unsub-1",
    consentedAt: "2026-08-01T00:00:00.000Z",
    consentText: "test consent",
    ...overrides,
  } as Subscriber;
}

function buyBox(overrides: Partial<BuyBox> = {}): BuyBox {
  return {
    id: "buy-1",
    investorName: "Contract Capital",
    jurisdictions: ["GB-ENG"],
    localities: ["Erdington"],
    propertyTypes: ["house"],
    minPrice: fromMajor(120_000),
    maxPrice: fromMajor(300_000),
    minBedrooms: 2,
    minMarginBps: pct(15),
    maxRefurbishment: fromMajor(60_000),
    acceptsRefurbishment: true,
    minYieldBps: pct(6),
    maxCompletionDays: 60,
    acceptableStructures: ["cash-purchase"],
    minDealScore: 55,
    active: true,
    ...overrides,
  };
}

function dealRecord(): DealRecord {
  return {
    id: "deal-contract-1",
    reference: "LODE-TEST",
    createdAt: "2026-08-01T00:00:00.000Z",
    property: {
      id: "p1",
      jurisdiction: "GB-ENG",
      postcodeArea: "B23",
      locality: "Erdington",
      propertyType: "house",
      tenure: "freehold",
      bedrooms: 3,
      occupancy: "vacant",
      openMarketValue: fromMajor(212_000),
      valuationConfidence: pct(80),
      refurbishmentEstimate: fromMajor(34_000),
      postWorksValue: fromMajor(285_000),
      monthlyRent: fromMajor(1_250),
      knownIssues: [],
    },
    seller: { situation: "probate", priorities: ["speed"] },
    inputs: {
      property: {
        id: "p1",
        jurisdiction: "GB-ENG",
        postcodeArea: "B23",
        locality: "Erdington",
        propertyType: "house",
        tenure: "freehold",
        bedrooms: 3,
        occupancy: "vacant",
        openMarketValue: fromMajor(212_000),
        valuationConfidence: pct(80),
        refurbishmentEstimate: fromMajor(34_000),
        postWorksValue: fromMajor(285_000),
        monthlyRent: fromMajor(1_250),
        knownIssues: [],
      },
      seller: { situation: "probate", priorities: ["speed"] },
      purchasePrice: fromMajor(172_000),
      buyerOwnsOtherProperty: true,
      buyerIsCompany: true,
      buyerIsNonResident: false,
      holdMonths: 9,
      structure: "cash-purchase",
      finance: {
        ltvBps: pct(0),
        refurbAdvanceBps: pct(0),
        annualRateBps: pct(0),
        arrangementFeeBps: pct(0),
        exitFeeBps: pct(0),
        interestRolledUp: false,
        lenderCosts: fromMajor(0),
      },
      exit: "sell",
    },
    borrowerCompletedDeals: 2,
    status: "new",
  };
}

function contract(name: string, load: () => Promise<Store>, reset: () => Promise<void>): void {
  describe(`${name} store`, () => {
    let store: Store;

    beforeAll(async () => {
      store = await load();
    });

    beforeEach(async () => {
      await reset();
    });

    it("round-trips a deal without changing it", async () => {
      // Money is an integer count of pence; a store that returns a float here
      // would corrupt every figure downstream while still looking plausible.
      const deal = dealRecord();
      await store.saveDeal(deal);
      const loaded = await store.getDeal(deal.id);
      expect(loaded).toEqual(deal);
      expect(loaded?.property.openMarketValue).toBe(fromMajor(212_000));
    });

    it("updates rather than duplicates on a second save", async () => {
      await store.saveDeal(dealRecord());
      await store.saveDeal({ ...dealRecord(), status: "qualified" });
      const all = await store.listDeals();
      expect(all).toHaveLength(1);
      expect(all[0]?.status).toBe("qualified");
    });

    describe("bulk Price Paid sales", () => {
      const ppd = (over: Partial<PricePaidSale> = {}): PricePaidSale => ({
        transactionId: "{TX-A}",
        price: fromMajor(240_000),
        soldAt: "2024-05-01",
        postcode: "B23 5AB",
        propertyType: "T",
        newBuild: false,
        tenure: "F",
        paon: "14",
        saon: "",
        street: "ACACIA ROAD",
        category: "A",
        ...over,
      });

      it("reads sales back by postcode, newest first, preserving pence", async () => {
        const written = await store.savePricePaidSales([
          ppd({ transactionId: "{TX-A}", soldAt: "2022-01-01" }),
          ppd({ transactionId: "{TX-B}", soldAt: "2024-06-01", price: fromMajor(265_000) }),
        ]);
        expect(written).toBe(2);
        const sales = await store.listPricePaidSales("B23 5AB");
        expect(sales.map((s) => s.transactionId)).toEqual(["{TX-B}", "{TX-A}"]);
        expect(sales[0]!.price).toBe(fromMajor(265_000));
      });

      it("upserts by transaction id — a re-load updates rather than duplicates", async () => {
        await store.savePricePaidSales([ppd({ transactionId: "{TX-A}", price: fromMajor(240_000) })]);
        await store.savePricePaidSales([ppd({ transactionId: "{TX-A}", price: fromMajor(255_000) })]);
        const sales = await store.listPricePaidSales("B23 5AB");
        expect(sales).toHaveLength(1);
        expect(sales[0]!.price).toBe(fromMajor(255_000));
        expect(await store.countPricePaidSales()).toBe(1);
      });

      it("scopes a read to its postcode and counts across all of them", async () => {
        await store.savePricePaidSales([
          ppd({ transactionId: "{TX-A}", postcode: "B23 5AB" }),
          ppd({ transactionId: "{TX-C}", postcode: "CV1 2AB" }),
        ]);
        expect(await store.listPricePaidSales("CV1 2AB")).toHaveLength(1);
        expect(await store.listPricePaidSales("B23 5AB")).toHaveLength(1);
        expect(await store.countPricePaidSales()).toBe(2);
      });

      it("normalises postcode spacing on both write and read", async () => {
        await store.savePricePaidSales([ppd({ postcode: "B23  5AB" })]);
        expect(await store.listPricePaidSales("b23 5ab")).toHaveLength(1);
      });

      it("returns nothing, and zero, when nothing is loaded", async () => {
        expect(await store.listPricePaidSales("B23 5AB")).toEqual([]);
        expect(await store.countPricePaidSales()).toBe(0);
        expect(await store.savePricePaidSales([])).toBe(0);
      });
    });

    describe("bulk Brownfield sites", () => {
      const bf = (ref: string, score: number, postcode?: string) => ({
        opportunity: {
          id: ref,
          reference: ref,
          kind: "brownfield" as const,
          name: `Site ${ref}`,
          ...(postcode !== undefined ? { postcode } : {}),
          areaHectares: 0.5,
          planningStatus: "none" as const,
          ownershipPublic: false,
          asOf: "2025-12-31",
        },
        score,
      });

      it("reads sites back ranked by score, highest first", async () => {
        const written = await store.saveBrownfieldSites([bf("A", 40.1), bf("B", 82.5), bf("C", 61.0)]);
        expect(written).toBe(3);
        const page = await store.listBrownfieldSites({ limit: 10 });
        expect(page.map((p) => p.opportunity.reference)).toEqual(["B", "C", "A"]);
        expect(page[0]!.score).toBe(82.5);
      });

      it("upserts by reference — a re-load updates rather than duplicates", async () => {
        await store.saveBrownfieldSites([bf("A", 40)]);
        await store.saveBrownfieldSites([bf("A", 90)]);
        const page = await store.listBrownfieldSites({ limit: 10 });
        expect(page).toHaveLength(1);
        expect(page[0]!.score).toBe(90);
        expect(await store.countBrownfieldSites()).toBe(1);
      });

      it("paginates with limit and offset", async () => {
        await store.saveBrownfieldSites([bf("A", 90), bf("B", 80), bf("C", 70)]);
        const page2 = await store.listBrownfieldSites({ limit: 1, offset: 1 });
        expect(page2.map((p) => p.opportunity.reference)).toEqual(["B"]);
      });

      it("deletes by reference (the dedup pass), leaving the rest, idempotently", async () => {
        await store.saveBrownfieldSites([bf("A", 90), bf("B", 80), bf("C", 70)]);
        const removed = await store.deleteBrownfieldSites(["B", "C"]);
        expect(removed).toBe(2);
        const page = await store.listBrownfieldSites({ limit: 10 });
        expect(page.map((p) => p.opportunity.reference)).toEqual(["A"]);
        // A reference already gone removes nothing; an empty list is a no-op.
        expect(await store.deleteBrownfieldSites(["B"])).toBe(0);
        expect(await store.deleteBrownfieldSites([])).toBe(0);
        expect(await store.countBrownfieldSites()).toBe(1);
      });

      it("filters by postcode area", async () => {
        await store.saveBrownfieldSites([bf("A", 90, "CV1 1AA"), bf("B", 80, "B1 1AA")]);
        const cv = await store.listBrownfieldSites({ limit: 10, postcodeArea: "CV" });
        expect(cv.map((p) => p.opportunity.reference)).toEqual(["A"]);
      });

      it("filters by planning status (the acquisition-approach view)", async () => {
        const consented = { opportunity: { ...bf("A", 90).opportunity, planningStatus: "full" as const }, score: 90 };
        const toSecure = { opportunity: { ...bf("B", 80).opportunity, planningStatus: "none" as const }, score: 80 };
        await store.saveBrownfieldSites([consented, toSecure]);
        const buy = await store.listBrownfieldSites({ limit: 10, planningStatuses: ["full", "outline", "reserved-matters"] });
        expect(buy.map((p) => p.opportunity.reference)).toEqual(["A"]);
        const secure = await store.listBrownfieldSites({ limit: 10, planningStatuses: ["none", "allocated"] });
        expect(secure.map((p) => p.opportunity.reference)).toEqual(["B"]);
      });

      it("returns nothing, and zero, when nothing is loaded", async () => {
        expect(await store.listBrownfieldSites({ limit: 10 })).toEqual([]);
        expect(await store.countBrownfieldSites()).toBe(0);
        expect(await store.saveBrownfieldSites([])).toBe(0);
      });
    });

    describe("Contracts Finder disposals", () => {
      const disp = (id: string, deadline?: string) => ({
        id,
        title: `Disposal ${id}`,
        authority: "A council",
        description: "",
        url: `https://x/${id}`,
        cpvCodes: ["70122200"],
        matchedOn: ["CPV 70122200"],
        ...(deadline !== undefined ? { deadline } : {}),
      });

      it("reads back soonest-deadline-first, undated last", async () => {
        const written = await store.saveLandDisposals([
          disp("c", "2027-03-01T00:00:00Z"),
          disp("a", "2027-01-01T00:00:00Z"),
          disp("n"), // no deadline → last
          disp("b", "2027-02-01T00:00:00Z"),
        ]);
        expect(written).toBe(4);
        const list = await store.listLandDisposals({ limit: 10 });
        expect(list.map((d) => d.id)).toEqual(["a", "b", "c", "n"]);
      });

      it("upserts by notice id — a re-load refreshes rather than duplicates", async () => {
        await store.saveLandDisposals([disp("a", "2027-01-01T00:00:00Z")]);
        await store.saveLandDisposals([{ ...disp("a", "2027-01-01T00:00:00Z"), title: "Updated" }]);
        const list = await store.listLandDisposals({ limit: 10 });
        expect(list).toHaveLength(1);
        expect(list[0]!.title).toBe("Updated");
        expect(await store.countLandDisposals()).toBe(1);
      });

      it("paginates with limit and offset", async () => {
        await store.saveLandDisposals([disp("a", "2027-01-01T00:00:00Z"), disp("b", "2027-02-01T00:00:00Z")]);
        const page2 = await store.listLandDisposals({ limit: 1, offset: 1 });
        expect(page2.map((d) => d.id)).toEqual(["b"]);
      });

      it("returns nothing, and zero, when nothing is loaded", async () => {
        expect(await store.listLandDisposals({ limit: 10 })).toEqual([]);
        expect(await store.countLandDisposals()).toBe(0);
        expect(await store.saveLandDisposals([])).toBe(0);
      });
    });

    describe("property-identity merges (MW14)", () => {
      const merge = (over: Record<string, unknown> = {}) => ({
        id: "mg-1",
        survivingPropertyId: "p1",
        mergedPropertyId: "p2",
        at: "2026-01-01T00:00:00.000Z",
        by: "alice",
        reason: "same home",
        ...over,
      });

      it("round-trips a merge, newest first, and reverses it in place", async () => {
        expect(await store.savePropertyMerge(merge())).toBeDefined();
        await store.savePropertyMerge(merge({ id: "mg-2", at: "2026-03-01T00:00:00.000Z" }));
        const list = await store.listPropertyMerges();
        expect(list.map((m) => m.id)).toEqual(["mg-2", "mg-1"]);

        const reversed = { ...merge(), reversed: { at: "2026-04-01T00:00:00.000Z", by: "bob", reason: "two homes" } };
        await store.savePropertyMerge(reversed);
        const one = await store.getPropertyMerge("mg-1");
        expect(one?.reversed?.by).toBe("bob");
        expect(await store.listPropertyMerges()).toHaveLength(2);
      });

      it("returns undefined for an unknown merge, and nothing from an empty table", async () => {
        expect(await store.getPropertyMerge("nope")).toBeUndefined();
        expect(await store.listPropertyMerges()).toEqual([]);
      });
    });

    it("deletes a deal, and reports whether anything was removed", async () => {
      const deal = dealRecord();
      await store.saveDeal(deal);
      expect(await store.deleteDeal(deal.id)).toBe(true);
      expect(await store.getDeal(deal.id)).toBeUndefined();
      // A second delete removes nothing and says so, rather than throwing.
      expect(await store.deleteDeal(deal.id)).toBe(false);
    });

    it("returns undefined for an unknown id rather than throwing", async () => {
      expect(await store.getDeal("nope")).toBeUndefined();
      expect(await store.getBuyBox("nope")).toBeUndefined();
      expect(await store.getFundingBox("nope")).toBeUndefined();
    });

    it("deletes a buy box and reports whether anything was removed", async () => {
      await store.saveBuyBox(buyBox());
      expect(await store.deleteBuyBox("buy-1")).toBe(true);
      expect(await store.deleteBuyBox("buy-1")).toBe(false);
      expect(await store.listBuyBoxes()).toHaveLength(0);
    });

    it("upserts a subscriber by email, never by id", async () => {
      // A second signup for the same address must not create a second record,
      // or the person is mailed twice and unsubscribing removes only half.
      await store.saveSubscriber(subscriber());
      await store.saveSubscriber(subscriber({ id: "sub-2", status: "confirmed" }));
      const all = await store.listSubscribers();
      expect(all).toHaveLength(1);
      expect(all[0]?.status).toBe("confirmed");
    });

    it("finds and updates a subscriber by token", async () => {
      await store.saveSubscriber(subscriber());
      const updated = await store.updateSubscriberByToken("confirmToken", "confirm-1", (s) => ({
        ...s,
        status: "confirmed",
      }));
      expect(updated?.status).toBe("confirmed");
      expect((await store.findSubscriberByEmail("someone@example.com"))?.status).toBe("confirmed");
    });

    it("returns undefined for an unknown token without writing anything", async () => {
      await store.saveSubscriber(subscriber());
      expect(await store.updateSubscriberByToken("confirmToken", "wrong", (s) => s)).toBeUndefined();
      expect((await store.findSubscriberByEmail("someone@example.com"))?.status).toBe("pending");
    });

    it("stamps an issue once, so a second run sends to nobody", async () => {
      // This is the idempotency the cron endpoint depends on: a scheduler that
      // fires twice, or a manual re-run after a partial failure, must not mail
      // the same person the same issue again.
      await store.saveSubscriber(subscriber({ status: "confirmed" }));
      expect(await store.markIssueSent(["sub-1"], "2026-W33")).toBe(1);
      expect(await store.markIssueSent(["sub-1"], "2026-W33")).toBe(0);
      expect(await store.markIssueSent(["sub-1"], "2026-W34")).toBe(1);
    });

    it("marks nothing for an empty id list", async () => {
      expect(await store.markIssueSent([], "2026-W33")).toBe(0);
    });

    it("keeps subscribers through a reseed", async () => {
      // Subscribers are consent records. Wiping them on reseed would destroy
      // the evidence of why an address was mailed.
      await store.saveSubscriber(subscriber({ status: "confirmed" }));
      await store.replaceAll({ deals: [dealRecord()], buyBoxes: [], fundingBoxes: [], subscribers: [], accounts: [], auditEvents: [], blogViews: [], subscriptions: [], creditLots: [], ledgerEntries: [], billingEvents: [], discoveryCandidates: [], outreachMessages: [], suppressions: [], dataRoomGrants: [], agentDecisions: [], dealFees: [], reveals: [], payoutRecipients: [], payouts: [], pendingCharges: [] });
      expect(await store.listSubscribers()).toHaveLength(1);
      expect(await store.listDeals()).toHaveLength(1);
    });

    it("reports emptiness from deals and boxes, not from subscribers", async () => {
      expect(await store.isEmpty()).toBe(true);
      await store.saveSubscriber(subscriber());
      expect(await store.isEmpty()).toBe(true);
      await store.saveDeal(dealRecord());
      expect(await store.isEmpty()).toBe(false);
    });


    describe("fees raised against a deal", () => {
      const fee = {
        id: "fee-1",
        dealId: "deal-1",
        feeKey: "deal-success-fee" as const,
        payer: "buyer" as const,
        amount: fromMajor(1_290),
        basis: "A percentage of the purchase price, due on completion.",
        raisedAt: "2026-08-30T09:00:00.000Z",
        raisedByAccountId: "acc-1",
        raisedByName: "Jo Bloggs",
        permissionsAtRaise: ["estate-agency-aml", "redress-scheme"],
        note: "Completed 14 August.",
      };

      it("raises a fee once, whatever the caller does", async () => {
        // Two people pressing the button at the same time is exactly how a
        // client gets invoiced twice, so the check and the write are one
        // operation rather than a read followed by a decision.
        expect(await store.raiseDealFee(fee)).toBe(true);
        expect(await store.raiseDealFee({ ...fee, id: "fee-2" })).toBe(false);
        expect(await store.listDealFees("deal-1")).toHaveLength(1);
      });

      it("cannot be raced into invoicing twice", async () => {
        const attempts = await Promise.all(
          Array.from({ length: 8 }, (_, i) => store.raiseDealFee({ ...fee, id: `race-${i}` })),
        );
        expect(attempts.filter(Boolean)).toHaveLength(1);
        expect(await store.listDealFees("deal-1")).toHaveLength(1);
      });

      it("allows a different fee on the same deal", async () => {
        expect(await store.raiseDealFee(fee)).toBe(true);
        expect(
          await store.raiseDealFee({ ...fee, id: "fee-3", feeKey: "deal-packaging" }),
        ).toBe(true);
        expect(await store.listDealFees("deal-1")).toHaveLength(2);
      });

      it("voids rather than deletes, and frees the slot", async () => {
        // An invoice that was sent happened. The record stays and the amount
        // stays, because the question asked later is what was charged.
        await store.raiseDealFee(fee);
        expect(await store.voidDealFee("fee-1", "2026-09-01T00:00:00.000Z", "Jo", "Wrong deal")).toBe(true);
        expect(await store.voidDealFee("fee-1", "2026-09-01T00:00:00.000Z", "Jo", "again")).toBe(false);

        const all = await store.listDealFees("deal-1");
        expect(all).toHaveLength(1);
        expect(all[0]?.voidedAt).toBe("2026-09-01T00:00:00.000Z");
        expect(all[0]?.voidReason).toBe("Wrong deal");
        expect(all[0]?.amount).toBe(fromMajor(1_290));

        // Voided, so the deal may be invoiced again if that is right.
        expect(await store.raiseDealFee({ ...fee, id: "fee-4" })).toBe(true);
      });

      it("scopes fees to their own deal", async () => {
        await store.raiseDealFee(fee);
        await store.raiseDealFee({ ...fee, id: "fee-5", dealId: "deal-2" });
        expect(await store.listDealFees("deal-1")).toHaveLength(1);
        expect(await store.listDealFees("deal-3")).toHaveLength(0);
      });
    });

    describe("opportunities a buyer has opened", () => {
      const reveal = {
        id: "rev-1",
        dealId: "deal-1",
        accountId: "acc-1",
        opportunity: "owner-verified" as const,
        paid: fromMajor(99),
        paidAt: "2026-08-30T09:00:00.000Z",
        categoryAtPurchase: "owner-verified" as const,
        disclosureShown:
          "The owner has confirmed to us that this property is for sale and has agreed to be contacted about it.",
        idempotencyKey: "pay-abc",
      };

      it("charges once for one introduction, whatever the caller does", async () => {
        // A retried payment confirmation is the normal case, not the unusual
        // one: providers retry until they get a 200. The key is the check.
        expect(await store.recordReveal(reveal)).toBe(true);
        expect(await store.recordReveal({ ...reveal, id: "rev-2" })).toBe(false);
        expect(await store.listRevealsForAccount("acc-1")).toHaveLength(1);
      });

      it("cannot be raced into charging twice", async () => {
        const attempts = await Promise.all(
          Array.from({ length: 8 }, (_, i) => store.recordReveal({ ...reveal, id: `race-${i}` })),
        );
        expect(attempts.filter(Boolean)).toHaveLength(1);
        expect(await store.listRevealsForDeal("deal-1")).toHaveLength(1);
      });

      it("keeps what the buyer was shown, so a later reclassification cannot rewrite it", async () => {
        await store.recordReveal(reveal);
        const [stored] = await store.listRevealsForAccount("acc-1");
        expect(stored?.disclosureShown).toBe(reveal.disclosureShown);
        expect(stored?.categoryAtPurchase).toBe("owner-verified");
        expect(stored?.paid).toBe(fromMajor(99));
      });

      it("refunds once, and never deletes the sale", async () => {
        await store.recordReveal(reveal);
        expect(
          await store.refundReveal("rev-1", "2026-09-02T00:00:00.000Z", "seller-unreachable", "No reply in 7 days."),
        ).toBe(true);
        expect(
          await store.refundReveal("rev-1", "2026-09-02T00:00:00.000Z", "seller-unreachable", "again"),
        ).toBe(false);

        const all = await store.listRevealsForDeal("deal-1");
        expect(all).toHaveLength(1);
        expect(all[0]?.refundedAt).toBe("2026-09-02T00:00:00.000Z");
        expect(all[0]?.refundTrigger).toBe("seller-unreachable");
        expect(all[0]?.paid).toBe(fromMajor(99));
      });

      it("scopes each buyer to their own opened opportunities", async () => {
        await store.recordReveal(reveal);
        await store.recordReveal({
          ...reveal,
          id: "rev-3",
          accountId: "acc-2",
          idempotencyKey: "pay-def",
        });
        expect(await store.listRevealsForAccount("acc-1")).toHaveLength(1);
        expect(await store.listRevealsForAccount("acc-3")).toHaveLength(0);
        expect(await store.listRevealsForDeal("deal-1")).toHaveLength(2);
      });
    });

    describe("a page of deals", () => {
      const at = (n: number) => ({
        ...dealRecord(),
        id: `deal-${n}`,
        reference: `LODE-${String(n).padStart(4, "0")}`,
        createdAt: `2026-0${n}-01T00:00:00.000Z`,
      });

      it("returns newest first, with the total beside it", async () => {
        // The total comes from the same scan as the rows. A separate COUNT can
        // disagree with the rows it describes when a write lands between them.
        for (const n of [1, 2, 3]) await store.saveDeal(at(n));
        const page = await store.pageDeals(2, 0);
        expect(page.total).toBe(3);
        expect(page.rows.map((r) => r.id)).toEqual(["deal-3", "deal-2"]);
      });

      it("pages without repeating or skipping a row", async () => {
        for (const n of [1, 2, 3]) await store.saveDeal(at(n));
        const first = await store.pageDeals(2, 0);
        const second = await store.pageDeals(2, 2);
        expect(second.rows.map((r) => r.id)).toEqual(["deal-1"]);
        expect(new Set([...first.rows, ...second.rows].map((r) => r.id)).size).toBe(3);
      });

      it("reports the real total on a page past the end", async () => {
        // Reporting zero here would make a page past the end read as an empty
        // pipeline on a table with thousands in it.
        for (const n of [1, 2, 3]) await store.saveDeal(at(n));
        const past = await store.pageDeals(10, 500);
        expect(past.rows).toEqual([]);
        expect(past.total).toBe(3);
      });

      it("returns nothing, and zero, from an empty table", async () => {
        const empty = await store.pageDeals(10, 0);
        expect(empty.rows).toEqual([]);
        expect(empty.total).toBe(0);
      });

      it("agrees with listDeals about what is there", async () => {
        for (const n of [1, 2, 3]) await store.saveDeal(at(n));
        const all = await store.listDeals();
        const page = await store.pageDeals(100, 0);
        expect(page.total).toBe(all.length);
        expect(new Set(page.rows.map((r) => r.id))).toEqual(new Set(all.map((r) => r.id)));
      });
    });

    describe("a seller's own submissions", () => {
      const owned = (n: number, owner: string | undefined) => ({
        ...dealRecord(),
        id: `deal-${n}`,
        reference: `LODE-${String(n).padStart(4, "0")}`,
        createdAt: `2026-0${n}-01T00:00:00.000Z`,
        ...(owner !== undefined ? { ownerAccountId: owner } : {}),
      });

      it("returns only the deals that account submitted, newest first", async () => {
        await store.saveDeal(owned(1, "acc-seller"));
        await store.saveDeal(owned(2, "acc-other"));
        await store.saveDeal(owned(3, "acc-seller"));
        await store.saveDeal(owned(4, undefined)); // operator-entered, no owner
        const mine = await store.listDealsForOwner("acc-seller");
        expect(mine.map((d) => d.id)).toEqual(["deal-3", "deal-1"]);
      });

      it("never returns an ownerless deal to anyone", async () => {
        await store.saveDeal(owned(4, undefined));
        expect(await store.listDealsForOwner("acc-seller")).toEqual([]);
      });
    });

    describe("money going out", () => {
      const recipient = {
        id: "rec-1",
        name: "Marsh Surveyors",
        kind: "provider" as const,
        connectedAccountId: "acct_1",
        verifiedAt: "2026-08-01T00:00:00.000Z",
        verifiedBy: "Jo Bloggs",
        verificationEvidence: "Companies House and bank account holder confirmed.",
      };
      const payout = {
        id: "pay-1",
        recipientId: "rec-1",
        sourceReference: "deal-1",
        amount: fromMajor(450),
        currency: "GBP",
        gross: fromMajor(500),
        basis: "Surveyor: 10% of the fee the surveyor is paid.",
        collectedAt: "2026-08-01T00:00:00.000Z",
        createdAt: "2026-09-01T00:00:00.000Z",
        authorisedBy: "Jo Bloggs",
        idempotencyKey: "payout:rec-1:deal-1",
      };

      it("upserts a recipient by id", async () => {
        await store.savePayoutRecipient(recipient);
        await store.savePayoutRecipient({ ...recipient, name: "Marsh & Co Surveyors" });
        expect(await store.listPayoutRecipients()).toHaveLength(1);
        expect((await store.getPayoutRecipient("rec-1"))?.name).toBe("Marsh & Co Surveyors");
      });

      it("pays once, whatever the caller does", async () => {
        // A duplicate payment in is refundable. A duplicate payment out is
        // gone, which is why the key is the check rather than a read.
        expect(await store.recordPayout(payout)).toBe(true);
        expect(await store.recordPayout({ ...payout, id: "pay-2" })).toBe(false);
        expect(await store.listPayouts()).toHaveLength(1);
      });

      it("cannot be raced into paying twice", async () => {
        const attempts = await Promise.all(
          Array.from({ length: 8 }, (_, i) => store.recordPayout({ ...payout, id: `race-${i}` })),
        );
        expect(attempts.filter(Boolean)).toHaveLength(1);
        expect(await store.listPayouts()).toHaveLength(1);
      });

      it("closes as settled once, and keeps the amount", async () => {
        await store.recordPayout(payout);
        expect(
          await store.closePayout("pay-1", {
            settledAt: "2026-09-02T00:00:00.000Z",
            transferReference: "tr_1",
          }),
        ).toBe(true);
        // Closed once. A second close would overwrite the outcome of the first.
        expect(
          await store.closePayout("pay-1", {
            failedAt: "2026-09-03T00:00:00.000Z",
            failureReason: "changed my mind",
          }),
        ).toBe(false);

        const [stored] = await store.listPayouts();
        expect(stored?.settledAt).toBe("2026-09-02T00:00:00.000Z");
        expect(stored?.transferReference).toBe("tr_1");
        expect(stored?.failedAt).toBeUndefined();
        expect(stored?.amount).toBe(fromMajor(450));
      });

      it("closes as failed, and keeps the record either way", async () => {
        // A transfer that was attempted happened, whichever way it went.
        await store.recordPayout(payout);
        expect(
          await store.closePayout("pay-1", {
            failedAt: "2026-09-02T00:00:00.000Z",
            failureReason: "The provider answered 402.",
          }),
        ).toBe(true);

        const [stored] = await store.listPayouts();
        expect(stored?.failureReason).toBe("The provider answered 402.");
        expect(stored?.settledAt).toBeUndefined();
      });
    });

    describe("agent decisions", () => {
      const decision = {
        id: "dec-1",
        dealId: "deal-1",
        agentId: "terms" as const,
        proposalKey: "terms:cheapest:off-1",
        decision: "accepted" as const,
        byAccountId: "acc-1",
        byName: "Jo Bloggs",
        note: "Cheapest in total.",
        at: "2026-08-30T09:00:00.000Z",
        proposalHeadline: "Example Bridging is cheapest in total",
        effect: "record-selection" as const,
      };

      it("round-trips a decision and scopes it to its deal", async () => {
        await store.saveAgentDecision(decision);
        await store.saveAgentDecision({ ...decision, id: "dec-2", dealId: "deal-2" });
        const mine = await store.listAgentDecisions("deal-1");
        expect(mine).toHaveLength(1);
        expect(mine[0]).toEqual(decision);
        expect(await store.listAgentDecisions("deal-3")).toHaveLength(0);
      });

      it("appends a change of mind rather than replacing it, newest first", async () => {
        await store.saveAgentDecision(decision);
        await store.saveAgentDecision({
          ...decision,
          id: "dec-2",
          decision: "dismissed",
          at: "2026-08-31T09:00:00.000Z",
        });
        const all = await store.listAgentDecisions("deal-1");
        expect(all).toHaveLength(2);
        expect(all[0]?.id).toBe("dec-2");
      });
    });

    describe("billing: money that must move exactly once", () => {
      const at = "2026-08-01T00:00:00.000Z";
      const later = "2026-08-01T00:05:00.000Z";

      const topUp = (overrides: Record<string, unknown> = {}) => ({
        accountId: "acc-1",
        idempotencyKey: "pay_abc",
        at,
        purchased: {
          lotId: "lot-1",
          amount: fromMajor(100),
          cashGross: fromMajor(100),
          cashTax: fromMajor(16.67),
          expiresAt: "2027-08-01T00:00:00.000Z",
        },
        paymentReference: "pay_abc",
        entryIdPrefix: "e1",
        reason: "Top-up",
        ...overrides,
      });

      it("applies a top-up once, however many times the provider delivers it", async () => {
        // Providers redeliver on timeout by design. Applying the second
        // delivery hands over the balance a second time for one payment.
        const first = await store.applyTopUp(topUp());
        const second = await store.applyTopUp(topUp());

        expect(first).toMatchObject({ applied: true, duplicate: false, balance: fromMajor(100) });
        expect(second).toMatchObject({ applied: false, duplicate: true, balance: fromMajor(100) });
        expect(await store.listCreditLots("acc-1")).toHaveLength(1);
      });

      it("keeps a bonus in its own lot, with no cash behind it", async () => {
        await store.applyTopUp(
          topUp({
            granted: { lotId: "lot-2", amount: fromMajor(10), expiresAt: "2026-11-01T00:00:00.000Z" },
          }),
        );

        const lots = await store.listCreditLots("acc-1");
        const granted = lots.find((l) => l.kind === "granted");
        expect(lots).toHaveLength(2);
        expect(granted?.cashGross).toBe(0);
        expect(await store.listLedgerEntries("acc-1")).toHaveLength(2);
      });

      it("refuses a spend it cannot cover, and changes nothing", async () => {
        await store.applyTopUp(topUp({ purchased: { ...topUp().purchased, amount: fromMajor(5), cashGross: fromMajor(5), cashTax: 0 } }));

        const result = await store.spendCredits({
          accountId: "acc-1",
          idempotencyKey: "op-1",
          at: later,
          amount: fromMajor(9),
          entryIdPrefix: "s1",
          reference: "ai-deal-analysis",
          reason: "Analysis",
        });

        expect(result.ok).toBe(false);
        expect(result.shortfall).toBe(fromMajor(4));
        expect(result.balance).toBe(fromMajor(5));
        expect(await store.listLedgerEntries("acc-1")).toHaveLength(1);
      });

      it("charges once for a retried operation", async () => {
        await store.applyTopUp(topUp());
        const spend = {
          accountId: "acc-1",
          idempotencyKey: "op-1",
          at: later,
          amount: fromMajor(10),
          entryIdPrefix: "s1",
          reference: "ai-deal-analysis",
          reason: "Analysis",
        };

        await store.spendCredits(spend);
        const retry = await store.spendCredits(spend);

        expect(retry.duplicate).toBe(true);
        expect(retry.balance).toBe(fromMajor(90));
      });

      it("cannot be made to overspend by simultaneous requests", async () => {
        // The reason the read and the write are one operation. Twenty-five
        // requests against ten pounds of balance: exactly ten may succeed.
        await store.applyTopUp(
          topUp({ purchased: { ...topUp().purchased, amount: fromMajor(10), cashGross: fromMajor(10), cashTax: 0 } }),
        );

        const attempts = await Promise.all(
          Array.from({ length: 25 }, (_, i) =>
            store.spendCredits({
              accountId: "acc-1",
              idempotencyKey: `op-${i}`,
              at: later,
              amount: fromMajor(1),
              entryIdPrefix: `s${i}`,
              reference: "ai-deal-analysis",
              reason: "Analysis",
            }),
          ),
        );

        expect(attempts.filter((a) => a.ok).length).toBe(10);
        const lots = await store.listCreditLots("acc-1");
        expect(lots[0]?.remaining).toBe(0);
        expect(availableBalance(lots, new Date(later))).toBe(0);
      });

      it("never lets a balance go below zero", async () => {
        await store.applyTopUp(
          topUp({ purchased: { ...topUp().purchased, amount: fromMajor(3), cashGross: fromMajor(3), cashTax: 0 } }),
        );
        await Promise.all(
          Array.from({ length: 10 }, (_, i) =>
            store.spendCredits({
              accountId: "acc-1",
              idempotencyKey: `op-${i}`,
              at: later,
              amount: fromMajor(1),
              entryIdPrefix: `s${i}`,
              reference: "op",
              reason: "op",
            }),
          ),
        );

        for (const lot of await store.listCreditLots("acc-1")) {
          expect(lot.remaining).toBeGreaterThanOrEqual(0);
        }
      });

      it("takes back the whole lot on a dispute, spent or not", async () => {
        // The money came back out in full, so the reversal is in full. What was
        // already consumed is a loss, and it has to be visible as one.
        await store.applyTopUp(topUp());
        await store.spendCredits({
          accountId: "acc-1",
          idempotencyKey: "op-1",
          at: later,
          amount: fromMajor(70),
          entryIdPrefix: "s1",
          reference: "op",
          reason: "op",
        });

        const result = await store.reverseLotsForPayment({
          paymentReference: "pay_abc",
          refundedGross: "full",
          kind: "chargeback",
          at: later,
          entryIdPrefix: "cb1",
        });
        expect(result.lotsReversed).toBe(1);
        expect(result.debt).toBe(fromMajor(70));

        const lots = await store.listCreditLots("acc-1");
        const entries = await store.listLedgerEntries("acc-1");
        expect(lots[0]?.voidedAt).toBeDefined();
        expect(availableBalance(lots, new Date(later))).toBe(0);

        const position = standing(lots, entries, new Date(later));
        expect(position.owed).toBe(fromMajor(70));
        expect(position.maySpend).toBe(false);
      });

      it("takes only what a partial refund paid for, leaving the rest spendable", async () => {
        // Stripping balance a customer still owns is the fastest way to turn a
        // refund into a dispute.
        await store.applyTopUp(topUp());

        const result = await store.reverseLotsForPayment({
          paymentReference: "pay_abc",
          refundedGross: fromMajor(40),
          kind: "refund",
          at: later,
          entryIdPrefix: "rf1",
        });

        expect(result.balanceRemoved).toBe(fromMajor(40));
        expect(result.debt).toBe(0);

        const lots = await store.listCreditLots("acc-1");
        expect(lots[0]?.voidedAt).toBeUndefined();
        expect(availableBalance(lots, new Date(later))).toBe(fromMajor(60));
      });

      it("counts a plan allowance up to its limit and no further", async () => {
        const use = (item: string) =>
          store.recordAllowanceUse({
            accountId: "acc-1",
            idempotencyKey: `memo:acc-1:${item}:${at}`,
            at: later,
            periodStart: at,
            limit: 2,
            entryId: `al-${item}`,
            reference: item,
            reason: "memorandum",
          });

        expect((await use("deal-1")).allowed).toBe(true);
        expect((await use("deal-2")).allowed).toBe(true);
        const third = await use("deal-3");
        expect(third.allowed).toBe(false);
        expect(third.used).toBe(2);
      });

      it("does not charge twice for reopening the same item", async () => {
        const once = {
          accountId: "acc-1",
          idempotencyKey: "memo:acc-1:deal-1",
          at: later,
          periodStart: at,
          limit: 1,
          entryId: "al-1",
          reference: "deal-1",
          reason: "memorandum",
        };
        expect((await store.recordAllowanceUse(once)).allowed).toBe(true);
        const again = await store.recordAllowanceUse({ ...once, entryId: "al-2" });
        expect(again.allowed).toBe(true);
        expect(again.duplicate).toBe(true);
      });

      it("cannot be raced past its allowance limit", async () => {
        // Two simultaneous opens must not both see the count below the limit.
        const attempts = await Promise.all(
          Array.from({ length: 10 }, (_, i) =>
            store.recordAllowanceUse({
              accountId: "acc-1",
              idempotencyKey: `memo:acc-1:deal-${i}`,
              at: later,
              periodStart: at,
              limit: 3,
              entryId: `al-${i}`,
              reference: `deal-${i}`,
              reason: "memorandum",
            }),
          ),
        );
        expect(attempts.filter((a) => a.allowed).length).toBe(3);
      });

      it("records a note once, however often it is retried", async () => {
        const note = {
          accountId: "acc-1",
          idempotencyKey: "fee:pay_abc",
          at: later,
          kind: "fee" as const,
          amount: -fromMajor(15) as never,
          entryId: "fee-1",
          reason: "Dispute fee.",
        };
        expect(await store.recordNote(note)).toBe(true);
        expect(await store.recordNote({ ...note, entryId: "fee-2" })).toBe(false);
        expect((await store.listLedgerEntries("acc-1")).filter((e) => e.kind === "fee")).toHaveLength(1);
      });

      it("writes off lapsed balance with an entry rather than silently", async () => {
        await store.applyTopUp(
          topUp({ purchased: { ...topUp().purchased, expiresAt: "2026-08-02T00:00:00.000Z" } }),
        );

        const expired = await store.expireLapsedCredits("2026-09-01T00:00:00.000Z", "x1");
        expect(expired).toBe(1);

        const entries = await store.listLedgerEntries("acc-1");
        expect(entries.some((e) => e.kind === "expire" && e.amount === -fromMajor(100))).toBe(true);
        expect(availableBalance(await store.listCreditLots("acc-1"), new Date("2026-09-01"))).toBe(0);
      });

      it("hands a provider event to exactly one caller", async () => {
        const claims = await Promise.all(
          Array.from({ length: 5 }, () => store.claimBillingEvent("evt_1", "payment.succeeded", at)),
        );
        expect(claims.filter(Boolean)).toHaveLength(1);
      });

      it("keeps one account's balance out of another's", async () => {
        await store.applyTopUp(topUp());
        await store.applyTopUp(
          topUp({ accountId: "acc-2", idempotencyKey: "pay_def", paymentReference: "pay_def", entryIdPrefix: "e2", purchased: { ...topUp().purchased, lotId: "lot-9" } }),
        );

        expect(await store.listCreditLots("acc-1")).toHaveLength(1);
        expect(await store.listLedgerEntries("acc-2")).toHaveLength(1);
      });

      it("stores and returns a subscription unchanged", async () => {
        const subscription = {
          id: "sub-1",
          accountId: "acc-1",
          planId: "buyer-professional" as const,
          status: "active" as const,
          currentPeriodStart: at,
          currentPeriodEnd: "2026-09-01T00:00:00.000Z",
        };
        await store.saveSubscription(subscription);
        expect(await store.getSubscription("acc-1")).toEqual(subscription);
      });
    });

    describe("blog view counts", () => {
      it("starts at one and climbs", async () => {
        expect(await store.recordBlogView("a-post", "2026-08-01T00:00:00.000Z")).toMatchObject({
          slug: "a-post",
          views: 1,
        });
        expect(await store.recordBlogView("a-post", "2026-08-01T00:01:00.000Z")).toMatchObject({
          views: 2,
        });
      });

      it("counts each post separately", async () => {
        await store.recordBlogView("a-post", "2026-08-01T00:00:00.000Z");
        await store.recordBlogView("a-post", "2026-08-01T00:00:00.000Z");
        await store.recordBlogView("b-post", "2026-08-01T00:00:00.000Z");

        const views = await store.listBlogViews();
        expect(views.find((v) => v.slug === "a-post")?.views).toBe(2);
        expect(views.find((v) => v.slug === "b-post")?.views).toBe(1);
      });

      it("loses no count when views arrive at the same time", async () => {
        // The whole reason both engines increment atomically rather than reading,
        // adding one and writing back. A read-modify-write drops most of these.
        await Promise.all(
          Array.from({ length: 25 }, () => store.recordBlogView("busy", "2026-08-01T00:00:00.000Z")),
        );

        const busy = (await store.listBlogViews()).find((v) => v.slug === "busy");
        expect(busy?.views).toBe(25);
      });

      it("returns the most-read post first", async () => {
        await store.recordBlogView("quiet", "2026-08-01T00:00:00.000Z");
        for (let i = 0; i < 3; i += 1) {
          await store.recordBlogView("loud", "2026-08-01T00:00:00.000Z");
        }

        expect((await store.listBlogViews())[0]?.slug).toBe("loud");
      });

      it("records when a post was last opened", async () => {
        await store.recordBlogView("a-post", "2026-08-01T00:00:00.000Z");
        await store.recordBlogView("a-post", "2026-08-02T09:30:00.000Z");

        const row = (await store.listBlogViews()).find((v) => v.slug === "a-post");
        expect(row?.lastViewedAt).toBe("2026-08-02T09:30:00.000Z");
      });

      it("reports nothing for a post nobody has opened", async () => {
        expect(await store.listBlogViews()).toEqual([]);
      });
    });

    describe("the sourced-property worklist", () => {
      const ADDRESS = "B29 6AD|14|ACACIA AVENUE";
      const lead: SourcedLead = {
        signalKey: "prepared-but-unsold",
        label: "Prepared for sale, never sold",
        addressKey: ADDRESS,
        postcode: "B29 6AD",
        summary: "A certificate was lodged and no sale has been registered since.",
        strength: "strong",
        heightenedProtection: false,
        provenance: { sourceKey: "epc-register", asOf: "2025-01-01" },
        lawfulNextStep: "Confirm the registered owner on the title before any approach.",
      };
      const prop = (over: Partial<Parameters<Store["saveSourcedProperty"]>[0]> = {}) => ({
        id: ADDRESS,
        lead,
        firstSeenAt: "2026-10-01T00:00:00.000Z",
        lastSeenAt: "2026-10-01T00:00:00.000Z",
        ...over,
      });

      it("is empty to begin with", async () => {
        expect(await store.listSourcedProperties()).toEqual([]);
      });

      it("round-trips a property and lists it", async () => {
        await store.saveSourcedProperty(prop());
        const all = await store.listSourcedProperties();
        expect(all).toHaveLength(1);
        expect(all[0]?.lead.postcode).toBe("B29 6AD");
      });

      it("upserts by address, preserving firstSeenAt but refreshing lastSeenAt", async () => {
        await store.saveSourcedProperty(prop());
        await store.saveSourcedProperty(prop({ firstSeenAt: "2026-10-20T00:00:00.000Z", lastSeenAt: "2026-10-20T00:00:00.000Z" }));
        const all = await store.listSourcedProperties();
        expect(all).toHaveLength(1);
        expect(all[0]?.firstSeenAt).toBe("2026-10-01T00:00:00.000Z");
        expect(all[0]?.lastSeenAt).toBe("2026-10-20T00:00:00.000Z");
      });

      it("keeps a dismissal through a rerun, so a fresh dataset cannot re-surface it", async () => {
        await store.saveSourcedProperty(prop());
        await store.saveSourcedProperty(
          prop({ dismissed: { at: "2026-10-05T00:00:00.000Z", by: "ops@example.com", reason: "sold privately" } }),
        );
        // A later run carries no dismissal; it must not clear the one recorded.
        await store.saveSourcedProperty(prop({ lastSeenAt: "2026-10-25T00:00:00.000Z" }));
        const all = await store.listSourcedProperties();
        expect(all[0]?.dismissed?.reason).toBe("sold privately");
      });
    });

    describe("intake conversations", () => {
      const conversation = (over: Partial<IntakeConversation> = {}): IntakeConversation => ({
        id: "conv-1",
        createdAt: "2026-06-01T09:00:00.000Z",
        updatedAt: "2026-06-01T09:00:00.000Z",
        status: "needs-review",
        messages: [{ id: "m1", from: "seller", text: "A flat to sell.", at: "2026-06-01T09:00:00.000Z" }],
        ...over,
      });

      it("is empty to begin with", async () => {
        expect(await store.listIntakeConversations()).toEqual([]);
        expect(await store.getIntakeConversation("conv-1")).toBeUndefined();
      });

      it("round-trips a conversation and fetches it by id", async () => {
        await store.saveIntakeConversation(conversation());
        expect(await store.getIntakeConversation("conv-1")).toEqual(conversation());
      });

      it("upserts by id rather than duplicating, newest first", async () => {
        await store.saveIntakeConversation(conversation());
        await store.saveIntakeConversation(
          conversation({ status: "awaiting-seller", updatedAt: "2026-06-02T09:00:00.000Z" }),
        );
        const all = await store.listIntakeConversations();
        expect(all).toHaveLength(1);
        expect(all[0]?.status).toBe("awaiting-seller");
      });

      it("orders the queue by most recently updated", async () => {
        await store.saveIntakeConversation(conversation({ id: "older", updatedAt: "2026-06-01T09:00:00.000Z" }));
        await store.saveIntakeConversation(conversation({ id: "newer", updatedAt: "2026-06-03T09:00:00.000Z" }));
        const all = await store.listIntakeConversations();
        expect(all.map((c) => c.id)).toEqual(["newer", "older"]);
      });

      it("compare-and-swaps on the input version (§20.5 / AG05)", async () => {
        await store.saveIntakeConversation(conversation({ id: "cas-1", rev: 1 }));

        // A stale expected version is refused — nothing is written.
        const stale = await store.saveIntakeConversationIfCurrent(
          conversation({ id: "cas-1", rev: 2, status: "awaiting-seller" }),
          0,
        );
        expect(stale).toBeUndefined();
        expect((await store.getIntakeConversation("cas-1"))?.status).toBe("needs-review");

        // The current expected version applies and advances rev.
        const applied = await store.saveIntakeConversationIfCurrent(
          conversation({ id: "cas-1", rev: 2, status: "awaiting-seller" }),
          1,
        );
        expect(applied?.status).toBe("awaiting-seller");
        expect((await store.getIntakeConversation("cas-1"))?.rev).toBe(2);
      });
    });

    describe("agent runs (the §20.5 ledger)", () => {
      // Every test uses a unique subject id and asserts only on that subject, so
      // it is correct on both engines regardless of whether the reset clears the
      // ledger (the file store's replaceAll does not touch it, by design).
      const seed = (id: string, subjectId: string, startedAt = "2026-06-01T09:00:00.000Z") => {
        const s: AgentRunSeed = {
          id,
          kind: "intake-qualification",
          subjectType: "intake-conversation",
          subjectId,
          agentId: "seller_qualification",
          agentVersion: "intake-1",
          autonomy: "routine",
          provider: "none",
          model: "none",
          startedAt,
        };
        return beginRun(s);
      };

      it("round-trips a run and fetches it by id", async () => {
        const run = seed("ar-rt", "subj-rt");
        await store.saveAgentRun(run);
        expect(await store.getAgentRun("ar-rt")).toEqual(run);
      });

      it("upserts by id as the run moves through its lifecycle", async () => {
        await store.saveAgentRun(seed("ar-up", "subj-up"));
        await store.saveAgentRun(
          closeRun(seed("ar-up", "subj-up"), { state: "succeeded", finishedAt: "2026-06-01T09:00:05.000Z", summary: "done" }),
        );
        expect((await store.getAgentRun("ar-up"))?.state).toBe("succeeded");
        expect(await store.listAgentRuns("subj-up")).toHaveLength(1);
      });

      it("lists a subject's runs, most recent first, and scopes by subject", async () => {
        await store.saveAgentRun(seed("older", "subj-list", "2026-06-01T09:00:00.000Z"));
        await store.saveAgentRun(seed("newer", "subj-list", "2026-06-03T09:00:00.000Z"));
        await store.saveAgentRun(seed("other", "subj-elsewhere"));
        expect((await store.listAgentRuns("subj-list")).map((r) => r.id)).toEqual(["newer", "older"]);
      });
    });

    describe("the operator worklist (§9/A03)", () => {
      const task = (id: string) =>
        openTask({ id, type: "outreach-reply", subjectType: "outreach-message", subjectId: `subj-${id}`, reason: "A reply.", createdAt: "2026-06-01T09:00:00.000Z" });

      it("round-trips a task and fetches it by id", async () => {
        await store.saveOperatorTask(task("wl-rt"));
        expect(await store.getOperatorTask("wl-rt")).toEqual(task("wl-rt"));
      });

      it("upserts by id as the task is resolved", async () => {
        await store.saveOperatorTask(task("wl-up"));
        await store.saveOperatorTask(
          resolveTask(task("wl-up"), { by: "acc-1", byName: "Jo", note: "done", at: "2026-06-01T10:00:00.000Z" }),
        );
        const got = await store.getOperatorTask("wl-up");
        expect(got?.status).toBe("resolved");
        expect((await store.listOperatorTasks()).filter((t) => t.id === "wl-up")).toHaveLength(1);
      });
    });

    describe("Deal Hunt (queries, runs, results, bundles, claims)", () => {
      const query = (id: string, investor = "inv-1") => ({
        id,
        tenantId: "lode",
        investorId: investor,
        revision: 1,
        criteria: {
          schemaVersion: "1.0",
          geographyId: "pilot-birmingham",
          propertyTypes: ["house"],
          askingPriceLimitPence: fromMajor(225_000),
          priceOperator: "lt" as const,
          returnedWithinDays: 30,
          eventRequirement: "returned_to_market" as const,
          priceBaseline: "before_under_offer" as const,
          minimumDropBps: 500,
          evidenceSections: ["sold", "rent"] as const,
          resultLimit: 20,
        },
        policyVersion: "deal-hunt-1",
        confirmedAt: "2026-06-15T09:00:00.000Z",
      });

      const run = (id: string, investor = "inv-1", createdAt = "2026-06-15T09:00:00.000Z") => ({
        id,
        queryId: `q-${id}`,
        investorId: investor,
        state: "queued" as const,
        sourceWatermark: "2026-06-15T00:00:00.000Z",
        runAt: "2026-06-15T12:00:00.000Z",
        attempts: 0,
        coverage: "Queued.",
        correlationId: `corr-${id}`,
        createdAt,
        updatedAt: createdAt,
      });

      const result = (id: string, runId: string, rank: number) => ({
        id,
        runId,
        propertyId: `p-${id}`,
        listingId: `l-${id}`,
        episodeKey: `ep-${id}`,
        baselineObservationId: "o1",
        currentObservationId: "o3",
        returnEventObservationId: "o3",
        reason: "returned_to_market_reason_unverified" as const,
        baselinePence: fromMajor(214_950),
        currentPence: fromMajor(199_950),
        dropPence: fromMajor(15_000),
        dropBps: bps(698),
        rank,
        resultWatermark: "2026-06-07T00:00:00.000Z",
        matchReasons: ["Returned to market (reason unverified)."],
        provenance: ["fixture"],
        stale: false,
        enrichment: { sold: "pending" as const, rent: "pending" as const },
      });

      it("round-trips a query, a run and its results", async () => {
        await store.saveDealHuntQuery(query("q-dh"));
        expect(await store.getDealHuntQuery("q-dh")).toEqual(query("q-dh"));
        await store.saveDealHuntRun(run("dh"));
        expect(await store.getDealHuntRun("dh")).toEqual(run("dh"));
        await store.saveDealHuntResult(result("r2", "dh", 2));
        await store.saveDealHuntResult(result("r1", "dh", 1));
        const results = await store.listDealHuntResults("dh");
        expect(results.map((r) => r.id)).toEqual(["r1", "r2"]); // ordered by rank
      });

      it("lists a specific investor's runs, newest first", async () => {
        await store.saveDealHuntRun(run("older", "inv-list", "2026-06-01T09:00:00.000Z"));
        await store.saveDealHuntRun(run("newer", "inv-list", "2026-06-03T09:00:00.000Z"));
        await store.saveDealHuntRun(run("other", "inv-elsewhere"));
        const runs = await store.listDealHuntRuns("inv-list");
        expect(runs.map((r) => r.id)).toEqual(["newer", "older"]);
      });

      it("upserts a run as it advances, and a result when marked stale", async () => {
        await store.saveDealHuntRun(run("up"));
        await store.saveDealHuntRun({ ...run("up"), state: "completed", updatedAt: "2026-06-15T09:05:00.000Z" });
        expect((await store.getDealHuntRun("up"))?.state).toBe("completed");
        await store.saveDealHuntResult(result("rs", "up", 1));
        await store.saveDealHuntResult({ ...result("rs", "up", 1), stale: true });
        expect((await store.getDealHuntResult("rs"))?.stale).toBe(true);
        expect((await store.listDealHuntResults("up")).filter((r) => r.id === "rs")).toHaveLength(1);
      });

      it("stores a comparable bundle and reads it by id", async () => {
        const bundle = {
          id: "cb-1",
          tenantId: "lode",
          propertyId: "p-r1",
          useType: "house",
          policyVersion: "comparable-policy-1",
          bundle: {
            policyVersion: "comparable-policy-1",
            asOf: "2026-06-15",
            sold: { used: [], rejected: [], widened: false, confidence: "low" as const, requiresReview: true, reason: "none", asOf: "2026-06-15" },
            rental: { unavailable: true, asOf: "2026-06-15" },
            coverage: { soldCount: 0, soldThin: true, advertisedRentCount: 0, agreedRentCount: 0, rentUnavailable: true },
          },
          createdAt: "2026-06-15T09:00:00.000Z",
        };
        await store.saveComparableBundle(bundle);
        expect(await store.getComparableBundle("cb-1")).toEqual(bundle);
      });

      it("appends evidence claims and reads them by property, oldest first", async () => {
        const claim = (id: string, observedAt: string) => ({
          id,
          tenantId: "lode",
          propertyId: "p-claims",
          field: "asking_price",
          value: "19995000",
          sourceType: "fixture",
          sourceLocator: "obs:o3",
          effectiveAt: observedAt,
          observedAt,
          confidence: "confirmed" as const,
          entitlement: "pilot",
          revision: 1,
        });
        await store.saveEvidenceClaim(claim("c2", "2026-06-07T00:00:00.000Z"));
        await store.saveEvidenceClaim(claim("c1", "2026-06-01T00:00:00.000Z"));
        const claims = await store.listEvidenceClaims("p-claims");
        expect(claims.map((c) => c.id)).toEqual(["c1", "c2"]);
      });

      it("round-trips a decision snapshot and upserts on revoke (IND14)", async () => {
        const snap = {
          id: "snap-rt",
          tenantId: "lode",
          subjectId: "deal-snap",
          subjectType: "deal",
          actorId: "op-1",
          evidenceSetVersion: "ev-1",
          calculationIds: ["calc-1"],
          decision: {
            investigationPriority: ["Returned and reduced."],
            economics: { basePence: fromMajor(30_000), downsidePence: fromMajor(5_000), maxSupportedPricePence: fromMajor(200_000), currentAskPence: fromMajor(190_000), headroomPence: fromMajor(10_000) },
            executionBlockers: [],
            evidenceCoverage: { confirmed: 3, userReported: 0, inferred: 0, missing: [] },
            verdict: "within-target" as const,
            statement: "Within target.",
          },
          blockers: [],
          reasonCodes: [],
          visibility: "reviewer" as const,
          createdAt: "2026-06-15T09:00:00.000Z",
          expiresAt: "2026-07-15T09:00:00.000Z",
          revoked: false,
        };
        await store.saveDecisionSnapshot(snap);
        expect(await store.getDecisionSnapshot("snap-rt")).toEqual(snap);
        await store.saveDecisionSnapshot({ ...snap, revoked: true });
        expect((await store.getDecisionSnapshot("snap-rt"))?.revoked).toBe(true);
        expect((await store.listDecisionSnapshots("deal-snap")).filter((s) => s.id === "snap-rt")).toHaveLength(1);
      });

      it("round-trips a comparison run and lists it by investor (IND08)", async () => {
        const cmp = {
          id: "cmp-rt",
          tenantId: "lode",
          investorId: "inv-cmp",
          sharedAssumptions: { version: "v1", strategy: "flip", financeRateBps: 900, downsideDefinition: "stress" },
          entries: [],
          resultWatermark: "2026-06-15T09:00:00.000Z",
          createdAt: "2026-06-15T09:00:00.000Z",
        };
        await store.saveComparisonRun(cmp);
        expect(await store.getComparisonRun("cmp-rt")).toEqual(cmp);
        expect((await store.listComparisonRuns("inv-cmp")).map((c) => c.id)).toContain("cmp-rt");
      });

      it("round-trips a watch cursor and upserts as it advances", async () => {
        const w = {
          id: "w-rt",
          tenantId: "lode",
          ownerId: "inv-w",
          queryId: "q-w",
          queryRevision: 1,
          scope: "search" as const,
          watermark: "2026-06-01T00:00:00.000Z",
          delivery: { inApp: true, email: false },
          dedupeKeys: [],
          enabled: true,
          createdAt: "2026-06-01T00:00:00.000Z",
          updatedAt: "2026-06-01T00:00:00.000Z",
        };
        await store.saveWatchCursor(w);
        expect(await store.getWatchCursor("w-rt")).toEqual(w);
        await store.saveWatchCursor({ ...w, enabled: false, dedupeKeys: ["w-rt|p1|e1|-"] });
        expect((await store.getWatchCursor("w-rt"))?.enabled).toBe(false);
        expect((await store.listWatchCursors("inv-w")).filter((x) => x.id === "w-rt")).toHaveLength(1);
      });

      it("round-trips a layout hypothesis and an auction lot by property (IND10/IND11)", async () => {
        const h = {
          id: "lh-rt",
          tenantId: "lode",
          propertyId: "p-spec",
          planVersion: "plan-1",
          page: 1,
          coordinateUnits: "unknown" as const,
          scaleConfirmed: false,
          proposedChange: "knock through",
          regions: [],
          confidence: "low" as const,
          unresolvedChecks: ["scale", "circulation", "access", "planning permission"],
          dimensionsPermitted: false,
          createdAt: "2026-06-15T09:00:00.000Z",
        };
        await store.saveLayoutHypothesis(h);
        expect((await store.listLayoutHypotheses("p-spec")).map((x) => x.id)).toContain("lh-rt");

        const lot = {
          id: "al-rt",
          tenantId: "lode",
          propertyId: "p-spec",
          lot: {
            id: "al-rt",
            propertyId: "p-spec",
            charges: [],
            auctionDate: "2026-05-15T00:00:00.000Z",
            conditions: [],
            outcome: "unsold-confirmed" as const,
          },
          createdAt: "2026-06-15T09:00:00.000Z",
        };
        await store.saveAuctionLot(lot);
        expect(await (async () => (await store.listAuctionLots("p-spec")).find((x) => x.id === "al-rt"))()).toEqual(lot);
      });
    });

    describe("contacted leads (suppressed from future runs)", () => {
      const entry = (over: Partial<Parameters<Store["markContactedLead"]>[0]> = {}) => ({
        key: "B29 6AD|14|ACACIA AVENUE",
        signalKey: "prepared-but-unsold" as const,
        contactedAt: "2026-10-28T00:00:00.000Z",
        by: "ops@example.com",
        ...over,
      });

      it("is empty to begin with", async () => {
        expect(await store.listContactedLeads()).toEqual([]);
      });

      it("marks a lead and lists it", async () => {
        const marked = await store.markContactedLead(entry());
        expect(marked).toBe(true);
        const all = await store.listContactedLeads();
        expect(all).toHaveLength(1);
        expect(all[0]?.key).toBe("B29 6AD|14|ACACIA AVENUE");
      });

      it("is idempotent — a second mark of the same key returns false and adds no row", async () => {
        await store.markContactedLead(entry());
        const second = await store.markContactedLead(entry({ by: "someone@example.com" }));
        expect(second).toBe(false);
        expect(await store.listContactedLeads()).toHaveLength(1);
      });

      it("keeps a notice URL as the key, so a live lead is suppressed without warehousing it", async () => {
        await store.markContactedLead(
          entry({ key: "https://www.thegazette.co.uk/notice/4601234", signalKey: "probate-notice" }),
        );
        const all = await store.listContactedLeads();
        expect(all[0]?.key).toBe("https://www.thegazette.co.uk/notice/4601234");
        expect(all[0]?.signalKey).toBe("probate-notice");
      });

      it("clears a mark, so the lead can surface again", async () => {
        await store.markContactedLead(entry());
        expect(await store.clearContactedLead(entry().key)).toBe(true);
        expect(await store.listContactedLeads()).toEqual([]);
        // Clearing something already gone is a no-op, not an error.
        expect(await store.clearContactedLead(entry().key)).toBe(false);
      });

      it("keeps the three start-a-deal facts, and clears them with the mark", async () => {
        await store.markContactedLead(
          entry({
            key: "https://www.thegazette.co.uk/notice/5238809",
            signalKey: "owner-insolvent",
            startFacts: { postcode: "B2 2UB", address: "1 Example St, Birmingham", subjectName: "A Debtor" },
          }),
        );
        const all = await store.listContactedLeads();
        expect(all[0]?.startFacts).toEqual({
          postcode: "B2 2UB",
          address: "1 Example St, Birmingham",
          subjectName: "A Debtor",
        });
        // Restore deletes the entry, and the facts with it.
        await store.clearContactedLead("https://www.thegazette.co.uk/notice/5238809");
        expect(await store.listContactedLeads()).toEqual([]);
      });
    });

    describe("imported listings", () => {
      const base = {
        id: "https://www.auctions.co.uk/lot/1",
        listing: {
          sourceUrl: "https://www.auctions.co.uk/lot/1",
          publisherHost: "www.auctions.co.uk",
          postcode: "B29 6AD",
          priceGbp: 185000,
        },
        role: "auctioneer" as const,
        category: "agent-authorised" as const,
        confirmedBy: "instructed-agent" as const,
        warrantedBy: "ops@example.com",
        submittedAt: "2026-10-01T00:00:00.000Z",
        status: "draft" as const,
      };

      it("round-trips an imported listing", async () => {
        await store.saveImportedListing(base);
        const all = await store.listImportedListings();
        expect(all).toHaveLength(1);
        expect(all[0]?.listing.postcode).toBe("B29 6AD");
        expect(all[0]?.category).toBe("agent-authorised");
      });

      it("upserts by id, keeping when it was first submitted, and can be withdrawn", async () => {
        await store.saveImportedListing(base);
        await store.saveImportedListing({ ...base, submittedAt: "2026-10-20T00:00:00.000Z", status: "withdrawn" });
        const all = await store.listImportedListings();
        expect(all).toHaveLength(1);
        expect(all[0]?.submittedAt).toBe("2026-10-01T00:00:00.000Z");
        expect(all[0]?.status).toBe("withdrawn");
      });
    });
  });

}

// A scratch file, so the suite does not truncate the developer's own seeded
// store. replaceAll cannot clear subscribers by design — they are consent
// records — so the only honest reset is a fresh file.
const SCRATCH = mkdtempSync(path.join(tmpdir(), "lode-store-"));
process.env.LODE_DATA_FILE = path.join(SCRATCH, "lode.json");

afterAll(() => {
  rmSync(SCRATCH, { recursive: true, force: true });
});

contract(
  "file",
  async () => fileStore,
  async () => {
    // Queue through the write chain first. Deleting the file outright would
    // race a write still in flight from the previous test, which would then
    // land after the delete and recreate it.
    await fileStore.replaceAll({ deals: [], buyBoxes: [], fundingBoxes: [], subscribers: [], accounts: [], auditEvents: [], blogViews: [], subscriptions: [], creditLots: [], ledgerEntries: [], billingEvents: [], discoveryCandidates: [], outreachMessages: [], suppressions: [], dataRoomGrants: [], agentDecisions: [], dealFees: [], reveals: [], payoutRecipients: [], payouts: [], pendingCharges: [] });
    rmSync(process.env.LODE_DATA_FILE ?? "", { force: true });
  },
);

if (TEST_URL === undefined || TEST_URL === "") {
  describe.skip("postgres store (set TEST_DATABASE_URL to run)", () => {
    it("is skipped", () => undefined);
  });
} else {
  process.env.DATABASE_URL = TEST_URL;

  const { postgresStore, closePostgres } = await import("@backend/store/postgresStore");
  const { Pool } = await import("pg");
  const pool = new Pool({ connectionString: TEST_URL });

  afterAll(async () => {
    await closePostgres();
    await pool.end();
  });

  /**
   * The append-only guarantee, which only Postgres can make.
   *
   * The file store cannot enforce this and does not claim to, so this sits
   * outside the shared contract. It is here because the mechanism changed —
   * DO INSTEAD NOTHING rules made INSERT ... ON CONFLICT illegal on the same
   * table, which broke recordNote() — and a guarantee whose mechanism changed
   * with nothing checking it is a guarantee somebody is about to lose.
   */
  describe("postgres: the ledger and the audit trail cannot be rewritten", () => {
    beforeEach(async () => {
      await postgresStore.listDeals().catch(() => undefined);
      await pool.query("TRUNCATE ledger_entries, audit_events RESTART IDENTITY CASCADE");
    });

    it("silently discards an UPDATE or a DELETE against the ledger", async () => {
      await postgresStore.recordNote({
        accountId: "acc-1",
        idempotencyKey: "fee:pay_xyz",
        at: "2026-08-01T00:00:00.000Z",
        kind: "fee",
        amount: fromMajor(15),
        entryId: "led-1",
        reason: "Dispute fee.",
      });

      await pool.query("UPDATE ledger_entries SET amount = 0 WHERE id = 'led-1'");
      await pool.query("DELETE FROM ledger_entries WHERE id = 'led-1'");

      const { rows } = await pool.query<{ amount: string }>(
        "SELECT amount FROM ledger_entries WHERE id = 'led-1'",
      );
      expect(rows).toHaveLength(1);
      expect(Number(rows[0]?.amount)).toBe(fromMajor(15));
    });

    it("silently discards an UPDATE or a DELETE against the audit trail", async () => {
      await postgresStore.appendAudit({
        id: "aud-1",
        at: "2026-08-01T00:00:00.000Z",
        action: "viewed-seller-data",
        subject: "deal-1",
        detail: "Original.",
      });

      await pool.query("UPDATE audit_events SET data = '{}'::jsonb WHERE id = 'aud-1'");
      await pool.query("DELETE FROM audit_events WHERE id = 'aud-1'");

      const events = await postgresStore.listAudit({ subject: "deal-1" });
      expect(events).toHaveLength(1);
      expect(events[0]?.detail).toBe("Original.");
    });

    it("still allows the idempotent insert the ledger depends on", async () => {
      // The reason the mechanism had to change. ON CONFLICT is illegal on a
      // table carrying a rule, so this threw against Postgres and worked
      // against the file store — which is the worst possible combination.
      const note = {
        accountId: "acc-1",
        idempotencyKey: "fee:pay_once",
        at: "2026-08-01T00:00:00.000Z",
        kind: "fee" as const,
        amount: fromMajor(15),
        entryId: "led-2",
        reason: "Dispute fee.",
      };
      expect(await postgresStore.recordNote(note)).toBe(true);
      expect(await postgresStore.recordNote({ ...note, entryId: "led-3" })).toBe(false);
      expect(await postgresStore.listLedgerEntries("acc-1")).toHaveLength(1);
    });
  });

  contract(
    "postgres",
    async () => postgresStore,
    async () => {
      // Truncate rather than replaceAll: the reset has to be unconditional,
      // including the subscribers replaceAll is required to preserve.
      //
      // Every table, read from the catalogue rather than listed by hand. A
      // hand-written list is a list that goes stale the next time a table is
      // added, and a reset that misses a table does not fail — it leaves the
      // previous test's rows in place and produces failures in whichever test
      // happens to run next, which is the most expensive kind of green.
      await postgresStore.listDeals().catch(() => undefined); // ensures the schema exists
      const { rows } = await pool.query<{ name: string }>(
        `SELECT quote_ident(tablename) AS name FROM pg_tables WHERE schemaname = current_schema()`,
      );
      if (rows.length > 0) {
        await pool.query(
          `TRUNCATE ${rows.map((r) => r.name).join(", ")} RESTART IDENTITY CASCADE`,
        );
      }
    },
  );
}
