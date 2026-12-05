import type { BuyBox, FundingBox } from "@shared/domain/matching";
import type { IntakeConversation } from "@shared/domain/intakeConversation";
import type { AgentRunRecord } from "@shared/domain/agentRun";
import type { OperatorTask } from "@shared/domain/operatorTask";
import type { DealHuntQuery, DealHuntRun, DealHuntResult } from "@shared/domain/dealHuntRun";
import type { EvidenceClaim } from "@shared/domain/evidenceClaim";
import type { PricePaidSale } from "@backend/sources/pricePaidBulk";
import type { MergeRecord } from "@shared/domain/propertyResolution";
import type { DecisionSnapshot } from "@shared/domain/decisionSnapshot";
import type { ComparisonRun } from "@shared/domain/comparison";
import type { WatchCursor } from "@shared/domain/watchCursor";
import type { LayoutHypothesis } from "@shared/domain/floorplan";
import type { StoredAuctionLot } from "@backend/store/schema";
import type { StoredComparableBundle } from "@backend/store/schema";
import type { RefundTrigger } from "@shared/domain/reveal";
import type { PayoutRecipient } from "@shared/domain/payouts";
import type { Subscriber } from "@shared/domain/newsletter";
import type { Account } from "@shared/domain/accounts";
import type { AgentDecision } from "@shared/domain/agents";
import { fileStore } from "@backend/store/fileStore";
import { sealed } from "@backend/store/sealing";
import type {
  AccountImage,
  AllowanceInput,
  AllowanceResult,
  AuditEvent,
  BlogViewCount,
  DealImage,
  ImageKind,
  NoteInput,
  ReversalInput,
  ReversalResult,
  SpendInput,
  SpendResult,
  DataRoomGrant,
  DealFee,
  PayoutRecord,
  RevealRecord,
  OutreachMessage,
  PendingCharge,
  StoredCandidate,
  StoredSourcedProperty,
  ContactedLead,
  StoredImportedListing,
  StoredNotification,
  Suppression,
  TopUpInput,
  TopUpResult,
  Database,
  DealRecord,
  Store,
  SubscriberTokenField,
} from "@backend/store/schema";

export type {
  AllowanceInput,
  AllowanceResult,
  AuditAction,
  AuditEvent,
  BlogViewCount,
  NoteInput,
  ReversalInput,
  ReversalResult,
  SpendInput,
  SpendResult,
  DataRoomGrant,
  DealFee,
  OutreachMessage,
  PendingCharge,
  StoredCandidate,
  StoredSourcedProperty,
  ContactedLead,
  StoredImportedListing,
  Suppression,
  TopUpInput,
  TopUpResult,
  Database,
  DealRecord,
} from "@backend/store/schema";

/**
 * The repository.
 *
 * One narrow interface over persistence, and the only module the rest of the
 * app imports. Nothing in `src/domain` imports it, and it imports no domain
 * logic beyond types, which is what lets the storage engine change without any
 * engine code changing with it.
 *
 * Which engine runs is decided by `DATABASE_URL` alone:
 *
 *  - set   → Postgres. Real concurrency, durability, reachable from more than
 *            one process. Required on any host that runs more than one
 *            instance, which includes every serverless deployment.
 *  - unset → the JSON file. Zero configuration, correct for a single-process
 *            development server, and wrong anywhere else — instances do not
 *            share a filesystem, so writes silently diverge.
 *
 * The Postgres module is imported lazily so a development machine with no
 * database never loads the driver.
 */

let selected: Store | undefined;

async function store(): Promise<Store> {
  if (selected !== undefined) return selected;
  const url = process.env.DATABASE_URL;
  if (url !== undefined && url !== "") {
    const { postgresStore } = await import("@backend/store/postgresStore");
    selected = sealed(postgresStore);
  } else {
    selected = sealed(fileStore);
    warnAboutTheFileStore();
  }
  return selected;
}

/**
 * Say so, loudly, once, when the file store is serving.
 *
 * The preflight blocks on an unset `DATABASE_URL`, but a preflight is a
 * deploy-time gate and gates get skipped. Falling back silently means a
 * deployment can run for weeks on a JSON file, and on any host running more
 * than one instance the instances do not share a filesystem: writes land on
 * whichever container served the request and diverge without erroring. By the
 * time somebody notices, the reconciliation is manual and the loser is
 * whichever seller's enquiry went to the other container.
 *
 * Written to stderr rather than thrown. Throwing would stop local development,
 * which is the case this store exists for; a line in the log that a human
 * reads once is the proportionate answer, and it names the consequence rather
 * than the setting.
 */
function warnAboutTheFileStore(): void {
  process.stderr.write(
    "STORE: DATABASE_URL is not set, so this process is serving from a JSON file. " +
      "That is correct for local development and wrong on any host running more than one " +
      "instance — instances do not share a filesystem and writes will diverge silently. " +
      "Run `npm run preflight` before deploying.\n",
  );
}

/** Which engine is serving this process. Reported by scripts, never inferred. */
export async function storeKind(): Promise<Store["kind"]> {
  return (await store()).kind;
}

export async function listDeals(): Promise<readonly DealRecord[]> {
  return (await store()).listDeals();
}

export async function pageDeals(limit: number, offset = 0) {
  return (await store()).pageDeals(limit, offset);
}

export async function listDealsForOwner(ownerAccountId: string) {
  return (await store()).listDealsForOwner(ownerAccountId);
}

export async function getDeal(id: string): Promise<DealRecord | undefined> {
  return (await store()).getDeal(id);
}

export async function saveDeal(deal: DealRecord): Promise<DealRecord> {
  return (await store()).saveDeal(deal);
}

/** Returns true where a deal existed and was removed. */
export async function deleteDeal(id: string): Promise<boolean> {
  return (await store()).deleteDeal(id);
}

export async function listBuyBoxes(): Promise<readonly BuyBox[]> {
  return (await store()).listBuyBoxes();
}

export async function getBuyBox(id: string): Promise<BuyBox | undefined> {
  return (await store()).getBuyBox(id);
}

export async function saveBuyBox(box: BuyBox): Promise<BuyBox> {
  return (await store()).saveBuyBox(box);
}

/** Returns true where a box existed and was removed. */
export async function deleteBuyBox(id: string): Promise<boolean> {
  return (await store()).deleteBuyBox(id);
}

export async function listFundingBoxes(): Promise<readonly FundingBox[]> {
  return (await store()).listFundingBoxes();
}

export async function getFundingBox(id: string): Promise<FundingBox | undefined> {
  return (await store()).getFundingBox(id);
}

export async function saveFundingBox(box: FundingBox): Promise<FundingBox> {
  return (await store()).saveFundingBox(box);
}

/** Returns true where a box existed and was removed. */
export async function deleteFundingBox(id: string): Promise<boolean> {
  return (await store()).deleteFundingBox(id);
}

export async function replaceAll(db: Database): Promise<void> {
  return (await store()).replaceAll(db);
}

// --- Subscribers -----------------------------------------------------------

export async function listSubscribers(): Promise<readonly Subscriber[]> {
  return (await store()).listSubscribers();
}

export async function findSubscriberByEmail(email: string): Promise<Subscriber | undefined> {
  return (await store()).findSubscriberByEmail(email);
}

/**
 * Upsert by email.
 *
 * Email is the natural key: a second signup for an address that already exists
 * must update that record rather than create a duplicate, or one person ends up
 * receiving the newsletter twice and unsubscribing only half of themselves.
 */
export async function saveSubscriber(subscriber: Subscriber): Promise<Subscriber> {
  return (await store()).saveSubscriber(subscriber);
}

/**
 * Apply a change to a subscriber found by token, atomically.
 *
 * Confirmation and unsubscribe both arrive as URLs that may be clicked twice
 * (mail clients prefetch links). The lookup and the write are one operation so
 * the second click cannot race the first.
 */
export async function updateSubscriberByToken(
  field: SubscriberTokenField,
  token: string,
  change: (current: Subscriber) => Subscriber,
): Promise<Subscriber | undefined> {
  return (await store()).updateSubscriberByToken(field, token, change);
}

/** Record that an issue was sent, so a re-run cannot send it twice. */
export async function markIssueSent(ids: readonly string[], weekKey: string): Promise<number> {
  return (await store()).markIssueSent(ids, weekKey);
}

// --- Accounts and audit ----------------------------------------------------

export async function listAccounts(): Promise<readonly Account[]> {
  return (await store()).listAccounts();
}

export async function getAccount(id: string): Promise<Account | undefined> {
  return (await store()).getAccount(id);
}

export async function findAccountByEmail(email: string): Promise<Account | undefined> {
  return (await store()).findAccountByEmail(email);
}

export async function saveAccount(account: Account): Promise<Account> {
  return (await store()).saveAccount(account);
}

export async function getAccountImage(
  accountId: string,
  kind: ImageKind,
): Promise<AccountImage | undefined> {
  return (await store()).getAccountImage(accountId, kind);
}

export async function saveAccountImage(image: AccountImage): Promise<AccountImage> {
  return (await store()).saveAccountImage(image);
}

export async function deleteAccountImage(accountId: string, kind: ImageKind): Promise<boolean> {
  return (await store()).deleteAccountImage(accountId, kind);
}

export async function getDealImage(
  dealId: string,
  position: number,
): Promise<DealImage | undefined> {
  return (await store()).getDealImage(dealId, position);
}

export async function listDealImages(dealId: string): Promise<readonly DealImage[]> {
  return (await store()).listDealImages(dealId);
}

export async function saveDealImage(image: DealImage): Promise<DealImage> {
  return (await store()).saveDealImage(image);
}

export async function deleteDealImage(dealId: string, position: number): Promise<boolean> {
  return (await store()).deleteDealImage(dealId, position);
}

export async function recordNotification(notification: StoredNotification) {
  return (await store()).recordNotification(notification);
}

export async function listNotificationsForAccount(accountId: string) {
  return (await store()).listNotificationsForAccount(accountId);
}

export async function markNotificationRead(id: string): Promise<boolean> {
  return (await store()).markNotificationRead(id);
}

/** Append only. There is deliberately no update or delete. */
/* ------------------------------------------------------------------ billing */

export async function getSubscription(accountId: string) {
  return (await store()).getSubscription(accountId);
}

export async function listSubscriptions() {
  return (await store()).listSubscriptions();
}

export async function saveSubscription(subscription: Parameters<Store["saveSubscription"]>[0]) {
  return (await store()).saveSubscription(subscription);
}

export async function claimBillingEvent(eventId: string, type: string, at: string) {
  return (await store()).claimBillingEvent(eventId, type, at);
}

export async function listCreditLots(accountId: string) {
  return (await store()).listCreditLots(accountId);
}

export async function listLedgerEntries(accountId: string) {
  return (await store()).listLedgerEntries(accountId);
}

export async function applyTopUp(input: TopUpInput): Promise<TopUpResult> {
  return (await store()).applyTopUp(input);
}

export async function spendCredits(input: SpendInput): Promise<SpendResult> {
  return (await store()).spendCredits(input);
}

export async function reverseLotsForPayment(input: ReversalInput): Promise<ReversalResult> {
  return (await store()).reverseLotsForPayment(input);
}

export async function listDiscoveryCandidates() {
  return (await store()).listDiscoveryCandidates();
}

export async function saveDiscoveryCandidate(entry: StoredCandidate) {
  return (await store()).saveDiscoveryCandidate(entry);
}

export async function listSourcedProperties() {
  return (await store()).listSourcedProperties();
}

export async function saveSourcedProperty(entry: StoredSourcedProperty) {
  return (await store()).saveSourcedProperty(entry);
}

export async function listIntakeConversations() {
  return (await store()).listIntakeConversations();
}

export async function getIntakeConversation(id: string) {
  return (await store()).getIntakeConversation(id);
}

export async function saveIntakeConversation(conversation: IntakeConversation) {
  return (await store()).saveIntakeConversation(conversation);
}

export async function saveIntakeConversationIfCurrent(
  conversation: IntakeConversation,
  expectedRev: number,
) {
  return (await store()).saveIntakeConversationIfCurrent(conversation, expectedRev);
}

export async function listAgentRuns(subjectId?: string) {
  return (await store()).listAgentRuns(subjectId);
}

export async function getAgentRun(id: string) {
  return (await store()).getAgentRun(id);
}

export async function saveAgentRun(run: AgentRunRecord) {
  return (await store()).saveAgentRun(run);
}

export async function listOperatorTasks() {
  return (await store()).listOperatorTasks();
}

export async function getOperatorTask(id: string) {
  return (await store()).getOperatorTask(id);
}

export async function saveOperatorTask(task: OperatorTask) {
  return (await store()).saveOperatorTask(task);
}

export async function saveDealHuntQuery(query: DealHuntQuery) {
  return (await store()).saveDealHuntQuery(query);
}

export async function getDealHuntQuery(id: string) {
  return (await store()).getDealHuntQuery(id);
}

export async function saveDealHuntRun(run: DealHuntRun) {
  return (await store()).saveDealHuntRun(run);
}

export async function getDealHuntRun(id: string) {
  return (await store()).getDealHuntRun(id);
}

export async function listDealHuntRuns(investorId: string) {
  return (await store()).listDealHuntRuns(investorId);
}

export async function saveDealHuntResult(result: DealHuntResult) {
  return (await store()).saveDealHuntResult(result);
}

export async function listDealHuntResults(runId: string) {
  return (await store()).listDealHuntResults(runId);
}

export async function getDealHuntResult(id: string) {
  return (await store()).getDealHuntResult(id);
}

export async function saveComparableBundle(bundle: StoredComparableBundle) {
  return (await store()).saveComparableBundle(bundle);
}

export async function getComparableBundle(id: string) {
  return (await store()).getComparableBundle(id);
}

export async function savePricePaidSales(sales: readonly PricePaidSale[]) {
  return (await store()).savePricePaidSales(sales);
}

export async function listPricePaidSales(postcode: string) {
  return (await store()).listPricePaidSales(postcode);
}

export async function countPricePaidSales() {
  return (await store()).countPricePaidSales();
}

export async function saveBrownfieldSites(records: Parameters<Awaited<ReturnType<typeof store>>["saveBrownfieldSites"]>[0]) {
  return (await store()).saveBrownfieldSites(records);
}

export async function listBrownfieldSites(opts: { limit: number; offset?: number; postcodeArea?: string }) {
  return (await store()).listBrownfieldSites(opts);
}

export async function countBrownfieldSites() {
  return (await store()).countBrownfieldSites();
}

export async function deleteBrownfieldSites(references: readonly string[]) {
  return (await store()).deleteBrownfieldSites(references);
}

export async function saveLandDisposals(disposals: Parameters<Awaited<ReturnType<typeof store>>["saveLandDisposals"]>[0]) {
  return (await store()).saveLandDisposals(disposals);
}

export async function listLandDisposals(opts: { limit: number; offset?: number }) {
  return (await store()).listLandDisposals(opts);
}

export async function countLandDisposals() {
  return (await store()).countLandDisposals();
}

export async function savePropertyMerge(record: MergeRecord) {
  return (await store()).savePropertyMerge(record);
}

export async function listPropertyMerges() {
  return (await store()).listPropertyMerges();
}

export async function getPropertyMerge(id: string) {
  return (await store()).getPropertyMerge(id);
}

export async function saveEvidenceClaim(claim: EvidenceClaim) {
  return (await store()).saveEvidenceClaim(claim);
}

export async function listEvidenceClaims(propertyId: string) {
  return (await store()).listEvidenceClaims(propertyId);
}

export async function saveDecisionSnapshot(snapshot: DecisionSnapshot) {
  return (await store()).saveDecisionSnapshot(snapshot);
}

export async function getDecisionSnapshot(id: string) {
  return (await store()).getDecisionSnapshot(id);
}

export async function listDecisionSnapshots(subjectId: string) {
  return (await store()).listDecisionSnapshots(subjectId);
}

export async function saveComparisonRun(run: ComparisonRun) {
  return (await store()).saveComparisonRun(run);
}

export async function getComparisonRun(id: string) {
  return (await store()).getComparisonRun(id);
}

export async function listComparisonRuns(investorId: string) {
  return (await store()).listComparisonRuns(investorId);
}

export async function saveWatchCursor(watch: WatchCursor) {
  return (await store()).saveWatchCursor(watch);
}

export async function getWatchCursor(id: string) {
  return (await store()).getWatchCursor(id);
}

export async function listWatchCursors(ownerId: string) {
  return (await store()).listWatchCursors(ownerId);
}

export async function saveLayoutHypothesis(hypothesis: LayoutHypothesis) {
  return (await store()).saveLayoutHypothesis(hypothesis);
}

export async function listLayoutHypotheses(propertyId: string) {
  return (await store()).listLayoutHypotheses(propertyId);
}

export async function saveAuctionLot(lot: StoredAuctionLot) {
  return (await store()).saveAuctionLot(lot);
}

export async function listAuctionLots(propertyId: string) {
  return (await store()).listAuctionLots(propertyId);
}

export async function listContactedLeads() {
  return (await store()).listContactedLeads();
}

export async function markContactedLead(entry: ContactedLead) {
  return (await store()).markContactedLead(entry);
}

export async function clearContactedLead(key: string) {
  return (await store()).clearContactedLead(key);
}

export async function listImportedListings() {
  return (await store()).listImportedListings();
}

export async function saveImportedListing(entry: StoredImportedListing) {
  return (await store()).saveImportedListing(entry);
}

export async function listOutreachMessages() {
  return (await store()).listOutreachMessages();
}

export async function saveOutreachMessage(message: OutreachMessage) {
  return (await store()).saveOutreachMessage(message);
}

export async function listSuppressions() {
  return (await store()).listSuppressions();
}

export async function addSuppression(entry: Suppression) {
  return (await store()).addSuppression(entry);
}

export async function listDealFees(dealId: string) {
  return (await store()).listDealFees(dealId);
}

export async function raiseDealFee(fee: DealFee) {
  return (await store()).raiseDealFee(fee);
}

export async function voidDealFee(id: string, at: string, by: string, reason: string) {
  return (await store()).voidDealFee(id, at, by, reason);
}

export async function listRevealsForAccount(accountId: string) {
  return (await store()).listRevealsForAccount(accountId);
}

export async function listRevealsForDeal(dealId: string) {
  return (await store()).listRevealsForDeal(dealId);
}

export async function recordReveal(record: RevealRecord) {
  return (await store()).recordReveal(record);
}

export async function refundReveal(id: string, at: string, trigger: RefundTrigger, reason: string) {
  return (await store()).refundReveal(id, at, trigger, reason);
}

export async function listPayoutRecipients() {
  return (await store()).listPayoutRecipients();
}

export async function getPayoutRecipient(id: string) {
  return (await store()).getPayoutRecipient(id);
}

export async function savePayoutRecipient(recipient: PayoutRecipient) {
  return (await store()).savePayoutRecipient(recipient);
}

export async function listPayouts() {
  return (await store()).listPayouts();
}

export async function recordPayout(payout: PayoutRecord) {
  return (await store()).recordPayout(payout);
}

export async function closePayout(
  id: string,
  outcome:
    | { readonly settledAt: string; readonly transferReference: string }
    | { readonly failedAt: string; readonly failureReason: string },
) {
  return (await store()).closePayout(id, outcome);
}

export async function listAgentDecisions(dealId: string) {
  return (await store()).listAgentDecisions(dealId);
}

export async function saveAgentDecision(decision: AgentDecision) {
  return (await store()).saveAgentDecision(decision);
}

export async function listDataRoomGrants() {
  return (await store()).listDataRoomGrants();
}

export async function getDataRoomGrant(token: string) {
  return (await store()).getDataRoomGrant(token);
}

export async function saveDataRoomGrant(grant: DataRoomGrant) {
  return (await store()).saveDataRoomGrant(grant);
}

export async function getPendingCharge(id: string) {
  return (await store()).getPendingCharge(id);
}

export async function savePendingCharge(charge: PendingCharge) {
  return (await store()).savePendingCharge(charge);
}

export async function recordAllowanceUse(input: AllowanceInput): Promise<AllowanceResult> {
  return (await store()).recordAllowanceUse(input);
}

export async function recordNote(input: NoteInput): Promise<boolean> {
  return (await store()).recordNote(input);
}

export async function expireLapsedCredits(now: string, entryIdPrefix: string) {
  return (await store()).expireLapsedCredits(now, entryIdPrefix);
}

export async function recordBlogView(slug: string, at: string): Promise<BlogViewCount> {
  return (await store()).recordBlogView(slug, at);
}

export async function listBlogViews(): Promise<readonly BlogViewCount[]> {
  return (await store()).listBlogViews();
}

export async function appendAudit(event: AuditEvent): Promise<AuditEvent> {
  return (await store()).appendAudit(event);
}

export async function listAudit(
  options?: { limit?: number; subject?: string },
): Promise<readonly AuditEvent[]> {
  return (await store()).listAudit(options);
}

/** True when the store has never been seeded. */
export async function isEmpty(): Promise<boolean> {
  return (await store()).isEmpty();
}
