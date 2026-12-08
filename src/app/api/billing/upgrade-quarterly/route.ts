import { stripePriceProMonthly, stripePriceProQuarterly } from "@/config/pricing";
import { resolveSiteOrigin } from "@/utils/site-origin";
import { getStripe, stripeKeyMode } from "@/utils/stripe";
import {
  resolveStripeCustomer,
  writeStripeCustomerId,
} from "@/utils/stripe-customer";
import { createClient } from "@/utils/supabase/server";
import { NextResponse } from "next/server";
import Stripe from "stripe";

const ACTIVE_SUBSCRIPTION_STATUSES = new Set(["active", "trialing", "past_due"]);

let quarterlyPortalConfigId: string | null = null;

function priceIdOf(
  price: string | Stripe.Price | Stripe.DeletedPrice | null | undefined,
): string | null {
  if (!price || typeof price === "string") return price ?? null;
  return "id" in price ? price.id : null;
}

function productIdOf(price: Stripe.Price): string | null {
  const product = price.product;
  if (!product) return null;
  return typeof product === "string" ? product : product.id;
}

async function quarterlyUpgradePortalConfig(
  stripe: Stripe,
  quarterlyPriceId: string,
  returnUrl: string,
): Promise<string> {
  if (quarterlyPortalConfigId) return quarterlyPortalConfigId;
  const quarterlyPrice = await stripe.prices.retrieve(quarterlyPriceId);
  const quarterlyProduct = productIdOf(quarterlyPrice);
  if (!quarterlyProduct) {
    throw new Error("Stripe price is missing a product");
  }
  // Portal configs reject two prices on one product when both use the same
  // billing interval. Monthly and quarterly are both `month` (interval_count
  // 1 and 3), so the confirm flow only registers the destination price.
  const config = await stripe.billingPortal.configurations.create({
    default_return_url: returnUrl,
    features: {
      payment_method_update: { enabled: true },
      subscription_update: {
        enabled: true,
        default_allowed_updates: ["price"],
        proration_behavior: "always_invoice",
        products: [{ product: quarterlyProduct, prices: [quarterlyPriceId] }],
      },
    },
  });
  quarterlyPortalConfigId = config.id;
  return config.id;
}

function upgradeErrorResponse(err: unknown, step: string) {
  const message = err instanceof Error ? err.message : "request failed";
  console.error(`Stripe quarterly upgrade error at ${step}:`, message);
  if (err instanceof Stripe.errors.StripeInvalidRequestError) {
    return NextResponse.json(
      { error: "stripe_invalid_request", message, step },
      { status: 400 },
    );
  }
  return NextResponse.json(
    { error: "Failed to open quarterly upgrade", step },
    { status: 500 },
  );
}

export async function POST(request: Request) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!process.env.STRIPE_SECRET_KEY?.trim()) {
    return NextResponse.json({ error: "Missing STRIPE_SECRET_KEY" }, { status: 500 });
  }

  const monthlyPriceId = stripePriceProMonthly();
  const quarterlyPriceId = stripePriceProQuarterly();
  if (!monthlyPriceId || !quarterlyPriceId) {
    return NextResponse.json(
      { error: "Quarterly upgrade is not configured" },
      { status: 500 },
    );
  }

  const { data: profile, error } = await supabase
    .from("profiles")
    .select("stripe_customer_id, email")
    .eq("id", user.id)
    .maybeSingle();
  if (error && !/stripe_customer_id/i.test(error.message)) {
    console.error("quarterly upgrade profile read failed:", error.message);
    return NextResponse.json({ error: "Failed to read profile" }, { status: 500 });
  }

  let customerId =
    (profile as { stripe_customer_id?: string | null } | null)?.stripe_customer_id?.trim() ||
    null;
  const email = profile?.email?.trim() || user.email || null;
  const returnUrl = `${resolveSiteOrigin(request)}/dashboard`;

  try {
    const stripe = getStripe();
    const stripeMode = stripeKeyMode();
    const resolved = await resolveStripeCustomer({
      stripe,
      userId: user.id,
      storedCustomerId: customerId,
      email,
    });
    if (resolved.customerIds.length === 0) {
      return NextResponse.json(
        {
          error: "stripe_customer_not_in_mode",
          message: resolved.staleCustomerId
            ? `Saved Stripe customer ${resolved.staleCustomerId} does not exist in Stripe ${stripeMode} mode, and no customer with this email exists there. profiles.stripe_customer_id was cleared. Set it to the ${stripeMode} customer id from the Stripe Dashboard.`
            : `No Stripe customer is linked to this account in Stripe ${stripeMode} mode.`,
          stripeMode,
          step: "customer_lookup",
        },
        { status: 409 },
      );
    }

    const active: Stripe.Subscription[] = [];
    let monthly: Stripe.Subscription | undefined;
    customerId = resolved.customerIds[0];
    for (const candidateId of resolved.customerIds) {
      const listed = await stripe.subscriptions.list({
        customer: candidateId,
        status: "all",
        limit: 20,
      });
      const activeForCustomer = listed.data.filter((subscription) =>
        ACTIVE_SUBSCRIPTION_STATUSES.has(subscription.status),
      );
      active.push(...activeForCustomer);
      monthly = activeForCustomer.find((subscription) =>
        subscription.items.data.some((item) => priceIdOf(item.price) === monthlyPriceId),
      );
      if (monthly) {
        customerId = candidateId;
        if (candidateId !== resolved.customerId) {
          await writeStripeCustomerId(user.id, candidateId);
        }
        break;
      }
    }
    if (!monthly) {
      if (active.length === 0) {
        return NextResponse.json(
          {
            error: "no_active_subscription",
            message: "No active Stripe subscription was found.",
          },
          { status: 404 },
        );
      }
      const alreadyQuarterly = active.some((subscription) =>
        subscription.items.data.some(
          (item) => priceIdOf(item.price) === quarterlyPriceId,
        ),
      );
      return NextResponse.json(
        alreadyQuarterly
          ? {
              error: "already_quarterly",
              message: "This subscription is already on the quarterly plan.",
            }
          : {
              error: "not_monthly",
              message: "The active subscription is not the monthly Pro plan.",
            },
        { status: 409 },
      );
    }

    const item = monthly.items.data.find(
      (entry) => priceIdOf(entry.price) === monthlyPriceId,
    );
    if (!item) {
      return NextResponse.json(
        {
          error: "not_monthly",
          message: "The active subscription is not the monthly Pro plan.",
        },
        { status: 409 },
      );
    }

    let configuration: string;
    try {
      configuration = await quarterlyUpgradePortalConfig(
        stripe,
        quarterlyPriceId,
        returnUrl,
      );
    } catch (err) {
      return upgradeErrorResponse(err, "portal_configuration");
    }

    try {
      const session = await stripe.billingPortal.sessions.create({
        customer: customerId,
        return_url: returnUrl,
        configuration,
        flow_data: {
          type: "subscription_update_confirm",
          after_completion: {
            type: "redirect",
            redirect: { return_url: `${returnUrl}?payment=success` },
          },
          subscription_update_confirm: {
            subscription: monthly.id,
            items: [{ id: item.id, price: quarterlyPriceId, quantity: 1 }],
          },
        },
      });
      if (!session.url) {
        return NextResponse.json(
          { error: "Upgrade confirmation URL is missing", step: "portal_session" },
          { status: 502 },
        );
      }
      return NextResponse.json({ url: session.url });
    } catch (err) {
      return upgradeErrorResponse(err, "portal_session");
    }
  } catch (err) {
    return upgradeErrorResponse(err, "subscription_lookup");
  }
}
