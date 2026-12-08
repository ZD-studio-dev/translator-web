import { resolveSiteOrigin } from "@/utils/site-origin";
import { getStripe, stripeKeyMode } from "@/utils/stripe";
import {
  resolveStripeCustomer,
  stripeRequestMessage,
} from "@/utils/stripe-customer";
import { createClient } from "@/utils/supabase/server";
import { NextResponse } from "next/server";
import Stripe from "stripe";

export async function POST(request: Request) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (!process.env.STRIPE_SECRET_KEY?.trim()) {
    return NextResponse.json(
      { error: "Missing STRIPE_SECRET_KEY" },
      { status: 500 },
    );
  }

  const { data: profile, error } = await supabase
    .from("profiles")
    .select("stripe_customer_id, email")
    .eq("id", user.id)
    .maybeSingle();

  if (error && !/stripe_customer_id/i.test(error.message)) {
    console.error("billing portal profile read failed:", error.message);
    return NextResponse.json({ error: "Failed to read profile" }, { status: 500 });
  }

  let customerId =
    (profile as { stripe_customer_id?: string | null } | null)?.stripe_customer_id?.trim() ||
    null;
  const email = profile?.email?.trim() || user.email || null;

  try {
    const stripe = getStripe();
    const stripeMode = stripeKeyMode();
    const resolved = await resolveStripeCustomer({
      stripe,
      userId: user.id,
      storedCustomerId: customerId,
      email,
    });
    if (!resolved.customerId) {
      return NextResponse.json(
        {
          error: "no_stripe_customer",
          message: resolved.staleCustomerId
            ? `Saved Stripe customer ${resolved.staleCustomerId} does not exist in Stripe ${stripeMode} mode. profiles.stripe_customer_id was cleared.`
            : "No Stripe customer is linked to this account.",
          stripeMode,
        },
        { status: 404 },
      );
    }

    const session = await stripe.billingPortal.sessions.create({
      customer: resolved.customerId,
      return_url: `${resolveSiteOrigin(request)}/dashboard`,
    });
    return NextResponse.json({ url: session.url });
  } catch (err) {
    const message = stripeRequestMessage(err);
    console.error("Stripe billing portal error:", message);
    if (err instanceof Stripe.errors.StripeInvalidRequestError) {
      return NextResponse.json(
        { error: message, stripeMode: stripeKeyMode() },
        { status: 400 },
      );
    }
    return NextResponse.json(
      { error: "Failed to open billing portal" },
      { status: 500 },
    );
  }
}
