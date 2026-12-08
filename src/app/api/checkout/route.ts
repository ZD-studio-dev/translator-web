import {
  checkoutMetadata,
  checkoutPriceEnvName,
  normalizePackId,
  payloadFromPriceId,
  resolveCheckoutPriceId,
  type CheckoutPayload,
} from "@/config/pricing";
import { isUserPro, type ProfileCreditsRow } from "@/utils/api/client-session";
import { parseCreditsBalance } from "@/utils/credits";
import { resolveSiteOrigin } from "@/utils/site-origin";
import { getStripe, stripeKeyMode } from "@/utils/stripe";
import {
  isStripeResourceMissing,
  resolveStripeCustomer,
  stripeRequestMessage,
} from "@/utils/stripe-customer";
import { createClient } from "@/utils/supabase/server";
import { NextResponse } from "next/server";
import Stripe from "stripe";

function parseCheckoutBody(body: unknown): CheckoutPayload | null {
  if (!body || typeof body !== "object") {
    return { plan: "pro_monthly" };
  }
  const record = body as Record<string, unknown>;
  if (typeof record.priceId === "string" && record.priceId.trim()) {
    return payloadFromPriceId(record.priceId);
  }
  const packId = normalizePackId(
    typeof record.pack_id === "string" ? record.pack_id : undefined,
  );
  if (packId) {
    return { pack_id: packId };
  }
  const plan = record.plan;
  if (plan === "pro_quarterly") {
    return { plan: "pro_quarterly" };
  }
  if (plan === "pro_monthly") {
    return { plan: "pro_monthly" };
  }
  return { plan: "pro_monthly" };
}

export async function POST(request: Request) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let checkoutPayload: CheckoutPayload | null = { plan: "pro_monthly" };
  try {
    const json = await request.json();
    checkoutPayload = parseCheckoutBody(json);
  } catch {
    checkoutPayload = { plan: "pro_monthly" };
  }

  if (!checkoutPayload) {
    return NextResponse.json({ error: "Unknown priceId" }, { status: 400 });
  }

  const profileSelect =
    "email, plan_tier, credits_balance, is_pro, plan, subscription_expires_at, subscription_status";
  const withCustomer = await supabase
    .from("profiles")
    .select(`${profileSelect}, stripe_customer_id`)
    .eq("id", user.id)
    .maybeSingle();
  const profileResult =
    withCustomer.error && /stripe_customer_id/i.test(withCustomer.error.message)
      ? await supabase
          .from("profiles")
          .select(profileSelect)
          .eq("id", user.id)
          .maybeSingle()
      : withCustomer;
  const profile = profileResult.data;

  const row = profile
    ? ({
        ...profile,
        credits_balance: parseCreditsBalance(profile.credits_balance),
      } as ProfileCreditsRow & { stripe_customer_id?: string | null })
    : null;

  if ("pack_id" in checkoutPayload) {
    if (!row || !isUserPro(row)) {
      return NextResponse.json({ error: "packs_pro_only" }, { status: 403 });
    }
  }

  const priceEnv = checkoutPriceEnvName(checkoutPayload);
  const priceId = resolveCheckoutPriceId(checkoutPayload);
  if (!priceId) {
    return NextResponse.json(
      {
        error: `${priceEnv} is not set`,
        code: "missing_stripe_price",
        env: priceEnv,
        stripeMode: stripeKeyMode(),
      },
      { status: 400 },
    );
  }

  if (!process.env.STRIPE_SECRET_KEY?.trim()) {
    return NextResponse.json(
      { error: "Missing STRIPE_SECRET_KEY" },
      { status: 500 },
    );
  }

  const userEmail = user.email?.trim() || null;
  const storedCustomerId = row?.stripe_customer_id?.trim() || null;
  const userId = user.id;
  const siteOrigin = resolveSiteOrigin(request);
  const dashboardUrl = `${siteOrigin}/dashboard`;
  const metadata = checkoutMetadata(checkoutPayload, userId);
  const mode = "pack_id" in checkoutPayload ? "payment" : "subscription";
  const stripeMode = stripeKeyMode();

  try {
    const stripe = getStripe();
    const resolved = await resolveStripeCustomer({
      stripe,
      userId,
      storedCustomerId,
      email: userEmail,
    });
    if (!resolved.customerId && !userEmail) {
      return NextResponse.json(
        { error: "Account email is required for checkout" },
        { status: 400 },
      );
    }

    const session = await stripe.checkout.sessions.create({
      mode,
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${dashboardUrl}?payment=success`,
      cancel_url: `${dashboardUrl}?payment=cancelled`,
      client_reference_id: userId,
      metadata,
      ...(resolved.customerId
        ? { customer: resolved.customerId }
        : { customer_email: userEmail ?? undefined }),
      ...(mode === "subscription"
        ? { subscription_data: { metadata } }
        : {}),
    });

    if (!session.url) {
      return NextResponse.json(
        { error: "Checkout URL missing from Stripe response" },
        { status: 502 },
      );
    }

    return NextResponse.json({ url: session.url });
  } catch (err) {
    const message = stripeRequestMessage(err);
    console.error("Stripe checkout error:", message);
    if (
      err instanceof Stripe.errors.StripeInvalidRequestError &&
      /No such price/i.test(message)
    ) {
      return NextResponse.json(
        {
          error: `${priceEnv} (${priceId}) is not a price in Stripe ${stripeMode} mode`,
          code: "invalid_stripe_price",
          env: priceEnv,
          priceId,
          stripeMode,
        },
        { status: 400 },
      );
    }
    if (isStripeResourceMissing(err)) {
      return NextResponse.json(
        {
          error: message,
          code: "stripe_invalid_request",
          env: priceEnv,
          priceId,
          stripeMode,
        },
        { status: 400 },
      );
    }
    return NextResponse.json(
      { error: "Failed to create checkout session", stripeMode },
      { status: 500 },
    );
  }
}
