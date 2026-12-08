import { resolveSiteOrigin } from "@/utils/site-origin";
import { getStripe } from "@/utils/stripe";
import { createClient } from "@/utils/supabase/server";
import { NextResponse } from "next/server";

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
    if (!customerId && email) {
      const customers = await stripe.customers.list({ email, limit: 1 });
      customerId = customers.data[0]?.id ?? null;
    }
    if (!customerId) {
      return NextResponse.json({ error: "no_stripe_customer" }, { status: 404 });
    }

    const session = await stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: `${resolveSiteOrigin(request)}/dashboard`,
    });
    return NextResponse.json({ url: session.url });
  } catch (err) {
    console.error(
      "Stripe billing portal error:",
      err instanceof Error ? err.message : "request failed",
    );
    return NextResponse.json(
      { error: "Failed to open billing portal" },
      { status: 500 },
    );
  }
}
