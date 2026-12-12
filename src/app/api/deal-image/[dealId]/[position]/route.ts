import { currentViewer } from "@/app/operator/guard";
import { getDealImage, listRevealsForDeal } from "@backend/store/repository";
import { MAX_DEAL_IMAGES } from "@backend/store/schema";
import { can } from "@shared/domain/accounts";

export const dynamic = "force-dynamic";

/**
 * Serve a property photo.
 *
 * Not public, and gated per DEAL, not per permission class. A photo is deal
 * material, so it is shown to staff (who run the pipeline, via `view-seller-data`)
 * and to an account that has actually OPENED this specific opportunity — a
 * non-refunded reveal for this deal. It is deliberately NOT shown to every
 * holder of `view-deal-material` (every certified investor/funder): deal ids
 * appear on the public `/opportunities` list, so a blanket permission check
 * would let any certified account pull every property's photos without paying
 * to reveal any of them, defeating the reveal paywall (decisions #62/#63). The
 * bytes come straight from the store; nothing is computed here.
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ dealId: string; position: string }> },
) {
  const { dealId, position } = await params;
  const index = Number(position);
  if (!Number.isInteger(index) || index < 0 || index >= MAX_DEAL_IMAGES) {
    return new Response("Not found", { status: 404 });
  }

  const viewer = await currentViewer();
  if (viewer === undefined) return new Response("Unauthorized", { status: 401 });

  // Staff see every deal's material. Everyone else must have opened THIS deal.
  const isStaff =
    viewer.kind === "shared-operator" ||
    (viewer.kind === "account" && can(viewer.account, "view-seller-data").allowed);
  let allowed = isStaff;
  if (!allowed && viewer.kind === "account") {
    const reveals = await listRevealsForDeal(dealId);
    allowed = reveals.some((r) => r.accountId === viewer.account.id && r.refundedAt === undefined);
  }
  if (!allowed) return new Response("Forbidden", { status: 403 });

  const image = await getDealImage(dealId, index);
  if (image === undefined) return new Response("Not found", { status: 404 });

  return new Response(Buffer.from(image.dataBase64, "base64"), {
    headers: {
      "content-type": image.contentType,
      "content-length": String(image.byteLength),
      // Private: a deal photo is only for people already admitted to the deal,
      // so a shared proxy must never cache it. The viewer's browser may briefly.
      "cache-control": "private, max-age=300",
    },
  });
}
