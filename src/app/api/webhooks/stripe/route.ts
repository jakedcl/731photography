import type Stripe from "stripe";

import { sendTransactionalEmail } from "@/lib/email";
import {
  fulfillPrintOrder,
  type FulfillmentResult,
} from "@/lib/fulfillPrintOrder";
import {
  buildBuyerOrderConfirmation,
  buildOwnerOrderEmail,
} from "@/lib/orderEmails";
import { prodigiEnvironment } from "@/lib/prodigi";
import { getStripe } from "@/lib/stripe";

export const runtime = "nodejs";

const FULFILLMENT_COMPLETE = "fulfillmentComplete";
const PRODIGI_ORDER_ID = "prodigiOrderId";
const PRODIGI_SKU = "prodigiSku";

function fulfillmentFromMetadata(
  meta: Stripe.Metadata,
): FulfillmentResult | null {
  if (!meta[PRODIGI_ORDER_ID]?.trim()) return null;
  return {
    ok: true,
    environment: prodigiEnvironment(),
    prodigiOrderId: meta[PRODIGI_ORDER_ID],
    prodigiSku: meta[PRODIGI_SKU] || undefined,
  };
}

async function persistSessionMetadata(
  stripe: Stripe,
  sessionId: string,
  existing: Stripe.Metadata,
  patch: Record<string, string>,
) {
  await stripe.checkout.sessions.update(sessionId, {
    metadata: { ...existing, ...patch },
  });
}

export async function POST(request: Request) {
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    return Response.json(
      { error: "Webhook is not configured." },
      { status: 500 },
    );
  }

  const signature = request.headers.get("stripe-signature");
  if (!signature) {
    return Response.json({ error: "Missing signature." }, { status: 400 });
  }

  const rawBody = await request.text();
  const stripe = getStripe();

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
  } catch (err) {
    console.error("Stripe webhook signature error:", err);
    return Response.json({ error: "Invalid signature." }, { status: 400 });
  }

  if (event.type === "checkout.session.completed") {
    const session = event.data.object as Stripe.Checkout.Session;

    try {
      const full = await stripe.checkout.sessions.retrieve(session.id, {
        expand: ["customer_details"],
      });

      const meta = full.metadata || {};
      const details = full.customer_details;
      const address = details?.address;

      if (meta[FULFILLMENT_COMPLETE] === "true") {
        return Response.json({ received: true, alreadyFulfilled: true });
      }

      const fulfillment =
        fulfillmentFromMetadata(meta) ||
        (await fulfillPrintOrder({
          stripeSessionId: full.id,
          orderNumber: meta.orderNumber,
          slug: meta.slug || "",
          sizeSku: meta.sizeSku || "",
          sizeLabel: meta.sizeLabel,
          finishSku: meta.finishSku,
          finishLabel: meta.finishLabel,
          title: meta.title,
          customerName: details?.name,
          customerEmail: details?.email,
          customerPhone: details?.phone,
          address,
        }));

      if (!fulfillment.ok) {
        throw new Error(fulfillment.error || "Print fulfillment failed.");
      }

      if (!meta[PRODIGI_ORDER_ID] && fulfillment.prodigiOrderId) {
        const prodigiPatch: Record<string, string> = {
          [PRODIGI_ORDER_ID]: fulfillment.prodigiOrderId,
        };
        if (fulfillment.prodigiSku) {
          prodigiPatch[PRODIGI_SKU] = fulfillment.prodigiSku;
        }
        await persistSessionMetadata(stripe, full.id, meta, prodigiPatch);
        Object.assign(meta, prodigiPatch);
      }

      const ownerEmail = buildOwnerOrderEmail({
        title: meta.title,
        slug: meta.slug,
        sizeLabel: meta.sizeLabel,
        sizeSku: meta.sizeSku,
        finishLabel: meta.finishLabel,
        finishSku: meta.finishSku,
        priceCents: Number(meta.priceCents) || undefined,
        amountTotal: full.amount_total,
        stripeSessionId: full.id,
        orderNumber: meta.orderNumber,
        customerName: details?.name,
        customerEmail: details?.email,
        customerPhone: details?.phone,
        address,
        fulfillment,
      });

      await sendTransactionalEmail({
        subject: ownerEmail.subject,
        text: ownerEmail.text,
        html: ownerEmail.html,
        replyTo: details?.email || undefined,
      });

      if (details?.email) {
        try {
          const buyerEmail = buildBuyerOrderConfirmation({
            title: meta.title,
            sizeLabel: meta.sizeLabel,
            sizeSku: meta.sizeSku,
            finishLabel: meta.finishLabel,
            priceCents: Number(meta.priceCents) || undefined,
            amountTotal: full.amount_total,
            customerName: details?.name,
            orderNumber: meta.orderNumber,
          });
          await sendTransactionalEmail({
            to: details.email,
            subject: buyerEmail.subject,
            text: buyerEmail.text,
            html: buyerEmail.html,
          });
        } catch (err) {
          // Resend's default sender can only mail the account owner until a
          // custom domain is verified — don't fail the paid order for that.
          console.error("Buyer confirmation email failed:", err);
        }
      }

      await persistSessionMetadata(stripe, full.id, meta, {
        [FULFILLMENT_COMPLETE]: "true",
      });
    } catch (err) {
      console.error("Order fulfillment / email failed:", err);
      return Response.json(
        { error: "Fulfillment failed; Stripe will retry." },
        { status: 500 },
      );
    }
  }

  return Response.json({ received: true });
}