import {
  PRO_MONTHLY_VOICE_SECONDS,
  PRO_QUARTERLY_VOICE_SECONDS,
  TIME_PACK_GRANTS_SECONDS,
  matchProPlanByVariantId,
  type CheckoutPackId,
  type CheckoutPlan,
} from "@/config/pricing";
import { parseCreditsBalance } from "@/utils/credits";
import { stripeCustomerId, getStripe } from "@/utils/stripe";
import { createAdminClient } from "@/utils/supabase/admin";
import { NextResponse } from "next/server";
import type Stripe from "stripe";

const PACK_TYPES: Record<string, CheckoutPackId> = {
  "1h": "pack_1h",
  "3h": "pack_3h",
  "10h": "pack_10h",
  pack_1h: "pack_1h",
  pack_3h: "pack_3h",
  pack_10h: "pack_10h",
};

type ProfileBillingRow = {
  credits_balance: unknown;
  plan_tier: string | null;
  subscription_expires_at: string | null;
};

function readPlanType(value: string | undefined): CheckoutPlan | null {
  if (value === "pro_monthly" || value === "pro_quarterly") return value;
  return null;
}

function readPackId(metadata: Stripe.Metadata | null | undefined): CheckoutPackId | null {
  const raw = metadata?.packType ?? metadata?.pack_id;
  if (!raw) return null;
  return PACK_TYPES[raw] ?? null;
}

function subscriptionPeriodFor(plan: CheckoutPlan): "monthly" | "quarterly" {
  return plan === "pro_quarterly" ? "quarterly" : "monthly";
}

function grantSecondsForPlan(plan: CheckoutPlan): number {
  return plan === "pro_quarterly"
    ? PRO_QUARTERLY_VOICE_SECONDS
    : PRO_MONTHLY_VOICE_SECONDS;
}

function addCalendarMonths(base: Date, months: number): Date {
  const next = new Date(base);
  next.setMonth(next.getMonth() + months);
  return next;
}

function computeExtendedSubscriptionExpiry(
  currentExpiresAt: string | null,
  months: number,
): string {
  const now = new Date();
  const current = currentExpiresAt ? new Date(currentExpiresAt) : null;
  const base =
    current && !Number.isNaN(current.getTime()) && current > now ? current : now;
  return addCalendarMonths(base, months).toISOString();
}

function unixToIso(unix: number | null | undefined): string | null {
  if (!unix || !Number.isFinite(unix)) return null;
  return new Date(unix * 1000).toISOString();
}

function subscriptionPeriodEnd(subscription: Stripe.Subscription): string | null {
  const legacy = (
    subscription as Stripe.Subscription & { current_period_end?: number }
  ).current_period_end;
  const itemPeriod = (
    subscription.items?.data?.[0] as
      | (Stripe.SubscriptionItem & { current_period_end?: number })
      | undefined
  )?.current_period_end;
  return unixToIso(legacy ?? itemPeriod);
}

function subscriptionPriceId(subscription: Stripe.Subscription): string | null {
  const price = subscription.items?.data?.[0]?.price;
  if (!price) return null;
  return typeof price === "string" ? price : price.id;
}

const QUARTERLY_UPGRADE_DIFFERENCE_SECONDS =
  PRO_QUARTERLY_VOICE_SECONDS - PRO_MONTHLY_VOICE_SECONDS;

function planFromSubscription(subscription: Stripe.Subscription): CheckoutPlan | null {
  return (
    matchProPlanByVariantId(subscriptionPriceId(subscription)) ??
    readPlanType(subscription.metadata?.planType)
  );
}

function keepsProAccess(status: string): boolean {
  return status === "active" || status === "trialing" || status === "past_due";
}

function invoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  const legacy = (
    invoice as Stripe.Invoice & {
      subscription?: string | { id: string } | null;
    }
  ).subscription;
  const legacyId = stripeCustomerId(legacy);
  if (legacyId) return legacyId;

  const parent = invoice.parent?.subscription_details?.subscription;
  return stripeCustomerId(parent);
}

async function fetchProfileBilling(userId: string) {
  const admin = createAdminClient();
  const { data, error } = await admin
    .from("profiles")
    .select("credits_balance, plan_tier, subscription_expires_at")
    .eq("id", userId)
    .single();

  if (error || !data) {
    throw new Error("Profile not found");
  }

  const row = data as ProfileBillingRow;
  return {
    creditsBalance: parseCreditsBalance(row.credits_balance),
    planTier: row.plan_tier,
    subscriptionExpiresAt: row.subscription_expires_at,
  };
}

async function eventAlreadyApplied(userId: string, eventId: string): Promise<boolean> {
  const admin = createAdminClient();
  const byColumn = await admin
    .from("credit_transactions")
    .select("id")
    .eq("user_id", userId)
    .eq("stripe_event_id", eventId)
    .limit(1)
    .maybeSingle();

  if (!byColumn.error) {
    return Boolean(byColumn.data);
  }

  if (!/stripe_event_id/i.test(byColumn.error.message ?? "")) {
    throw byColumn.error;
  }

  const { data, error } = await admin
    .from("credit_transactions")
    .select("description")
    .eq("user_id", userId)
    .ilike("description", "%Stripe evt%")
    .order("created_at", { ascending: false })
    .limit(100);

  if (error) throw error;
  return (data ?? []).some((row) =>
    String((row as { description?: string }).description ?? "").includes(eventId),
  );
}

async function saveStripeCustomerId(userId: string, customerId: string | null) {
  if (!customerId) return;
  const admin = createAdminClient();
  const { error } = await admin
    .from("profiles")
    .update({ stripe_customer_id: customerId })
    .eq("id", userId);
  if (!error) return;
  if (/stripe_customer_id/i.test(error.message)) {
    console.error(
      "profiles.stripe_customer_id is missing; billing status was still updated",
    );
    return;
  }
  throw error;
}

async function updateProfile(userId: string, patch: Record<string, unknown>) {
  const admin = createAdminClient();
  const { error } = await admin.from("profiles").update(patch).eq("id", userId);
  if (error) throw error;
}

async function applyTimeGrant(params: {
  userId: string;
  grantSeconds: number;
  type: string;
  description: string;
  eventId: string;
  profilePatch?: Record<string, unknown>;
}) {
  if (await eventAlreadyApplied(params.userId, params.eventId)) {
    return { duplicate: true as const };
  }

  const admin = createAdminClient();
  const profile = await fetchProfileBilling(params.userId);
  const newBalance = profile.creditsBalance + params.grantSeconds;

  const { error: profileError } = await admin
    .from("profiles")
    .update({
      credits_balance: newBalance,
      ...params.profilePatch,
    })
    .eq("id", params.userId);
  if (profileError) throw profileError;

  const insert = await admin.from("credit_transactions").insert({
    user_id: params.userId,
    session_id: null,
    amount: params.grantSeconds,
    balance_after: newBalance,
    type: params.type,
    description: params.description,
    stripe_event_id: params.eventId,
  });

  if (insert.error && /stripe_event_id/i.test(insert.error.message)) {
    const retry = await admin.from("credit_transactions").insert({
      user_id: params.userId,
      session_id: null,
      amount: params.grantSeconds,
      balance_after: newBalance,
      type: params.type,
      description: params.description,
    });
    if (retry.error) throw retry.error;
  } else if (insert.error) {
    const duplicate = /duplicate|unique/i.test(insert.error.message);
    if (duplicate) return { duplicate: true as const };
    throw insert.error;
  }

  return {
    duplicate: false as const,
    newBalance,
    grantAmount: params.grantSeconds,
  };
}

async function syncSubscription(
  userId: string,
  subscription: Stripe.Subscription,
  options?: { active?: boolean },
) {
  const plan = planFromSubscription(subscription);
  const status = subscription.status || "unknown";
  const active = options?.active ?? keepsProAccess(status);
  const patch: Record<string, unknown> = {
    subscription_status: status,
  };
  if (plan) {
    patch.plan_tier = plan;
    patch.subscription_period = subscriptionPeriodFor(plan);
  }
  if (active) {
    patch.is_pro = true;
    patch.plan = "pro";
    const periodEnd = subscriptionPeriodEnd(subscription);
    if (periodEnd) patch.subscription_expires_at = periodEnd;
  } else {
    patch.is_pro = false;
    patch.plan = "free";
    patch.plan_tier = "free";
    patch.subscription_period = null;
  }

  await updateProfile(userId, patch);
  await saveStripeCustomerId(userId, stripeCustomerId(subscription.customer));
  return { plan, status, active };
}

async function handleCheckoutCompleted(
  event: Stripe.Event,
  session: Stripe.Checkout.Session,
) {
  const userId = session.metadata?.userId || session.client_reference_id || "";
  if (!userId) {
    return NextResponse.json({ received: true, skipped: true, reason: "no userId" });
  }

  await saveStripeCustomerId(userId, stripeCustomerId(session.customer));

  if (session.mode === "payment") {
    if (session.payment_status !== "paid") {
      return NextResponse.json({
        received: true,
        skipped: true,
        reason: "payment not paid",
      });
    }
    const packId = readPackId(session.metadata);
    if (!packId) {
      return NextResponse.json({
        received: true,
        skipped: true,
        reason: "payment missing packType",
      });
    }
    const grantSeconds = TIME_PACK_GRANTS_SECONDS[packId];
    const result = await applyTimeGrant({
      userId,
      grantSeconds,
      type: "topup",
      eventId: event.id,
      description: `Voice time pack (${session.metadata?.packType ?? packId}) - Stripe ${event.id} Checkout ${session.id}`,
    });
    return NextResponse.json({
      received: true,
      kind: "time_pack",
      pack_id: packId,
      ...result,
    });
  }

  if (session.mode === "subscription") {
    const subscriptionId = stripeCustomerId(session.subscription);
    if (!subscriptionId) {
      return NextResponse.json({
        received: true,
        skipped: true,
        reason: "subscription id missing",
      });
    }
    const subscription = await getStripe().subscriptions.retrieve(subscriptionId);
    const synced = await syncSubscription(userId, subscription);
    return NextResponse.json({
      received: true,
      updated: true,
      kind: "subscription_checkout",
      ...synced,
    });
  }

  return NextResponse.json({
    received: true,
    ignored: session.mode,
  });
}

function subscriptionProfilePatch(
  plan: CheckoutPlan,
  subscription: Stripe.Subscription,
  expiresAt: string,
): Record<string, unknown> {
  return {
    plan_tier: plan,
    is_pro: true,
    plan: "pro",
    subscription_status: subscription.status || "active",
    subscription_period: subscriptionPeriodFor(plan),
    subscription_expires_at: expiresAt,
  };
}

async function subscriptionExpiresAtFor(
  userId: string,
  subscription: Stripe.Subscription,
  plan: CheckoutPlan,
): Promise<string> {
  const periodEnd = subscriptionPeriodEnd(subscription);
  if (periodEnd) return periodEnd;
  const profile = await fetchProfileBilling(userId);
  return computeExtendedSubscriptionExpiry(
    profile.subscriptionExpiresAt,
    plan === "pro_quarterly" ? 3 : 1,
  );
}

async function alignSubscriptionPlanMetadata(
  subscription: Stripe.Subscription,
  plan: CheckoutPlan,
  userId: string,
) {
  if (
    subscription.metadata?.planType === plan &&
    subscription.metadata?.userId === userId
  ) {
    return;
  }
  try {
    await getStripe().subscriptions.update(subscription.id, {
      metadata: {
        ...subscription.metadata,
        userId,
        planType: plan,
      },
    });
  } catch (err) {
    console.error(
      "failed to align subscription plan metadata",
      err instanceof Error ? err.message : "update failed",
    );
  }
}

async function quarterlyUpgradeAlreadyGranted(
  userId: string,
  subscriptionId: string,
): Promise<boolean> {
  const admin = createAdminClient();
  const { data, error } = await admin
    .from("credit_transactions")
    .select("description")
    .eq("user_id", userId)
    .eq("type", "subscription_grant")
    .order("created_at", { ascending: false })
    .limit(50);

  if (error) throw error;
  return (data ?? []).some((row) => {
    const description = String(
      (row as { description?: string }).description ?? "",
    );
    return (
      description.includes("upgrade difference") &&
      description.includes(`Subscription ${subscriptionId}`)
    );
  });
}

async function handleInvoicePaid(event: Stripe.Event, invoice: Stripe.Invoice) {
  const subscriptionId = invoiceSubscriptionId(invoice);
  if (!subscriptionId) {
    return NextResponse.json({
      received: true,
      skipped: true,
      reason: "invoice has no subscription",
    });
  }

  const subscription = await getStripe().subscriptions.retrieve(subscriptionId);
  const userId =
    subscription.metadata?.userId ||
    invoice.parent?.subscription_details?.metadata?.userId ||
    invoice.metadata?.userId ||
    "";
  if (!userId) {
    return NextResponse.json({ received: true, skipped: true, reason: "no userId" });
  }

  const plan = planFromSubscription(subscription) ?? "pro_monthly";
  const expiresAt = await subscriptionExpiresAtFor(userId, subscription, plan);
  const reason = invoice.billing_reason;
  await saveStripeCustomerId(userId, stripeCustomerId(subscription.customer));

  if (reason === "subscription_update") {
    await syncSubscription(userId, subscription);
    if (plan !== "pro_quarterly") {
      return NextResponse.json({
        received: true,
        updated: true,
        kind: "subscription_update",
        granted: false,
      });
    }
    if (
      (await eventAlreadyApplied(userId, event.id)) ||
      (await quarterlyUpgradeAlreadyGranted(userId, subscription.id))
    ) {
      return NextResponse.json({
        received: true,
        duplicate: true,
        kind: "quarterly_upgrade",
      });
    }
    const result = await applyTimeGrant({
      userId,
      grantSeconds: QUARTERLY_UPGRADE_DIFFERENCE_SECONDS,
      type: "subscription_grant",
      eventId: event.id,
      description: `Pro Quarterly upgrade difference - Stripe ${event.id} Invoice ${invoice.id} Subscription ${subscription.id}`,
      profilePatch: subscriptionProfilePatch(plan, subscription, expiresAt),
    });
    await alignSubscriptionPlanMetadata(subscription, plan, userId);
    return NextResponse.json({
      received: true,
      kind: "quarterly_upgrade",
      plan_tier: plan,
      grant_seconds: QUARTERLY_UPGRADE_DIFFERENCE_SECONDS,
      subscription_expires_at: expiresAt,
      ...result,
    });
  }

  if (reason !== "subscription_create" && reason !== "subscription_cycle") {
    await syncSubscription(userId, subscription);
    return NextResponse.json({
      received: true,
      skipped: true,
      reason: reason ?? "invoice is not a full subscription period",
    });
  }

  if ((invoice.amount_paid ?? 0) <= 0) {
    await syncSubscription(userId, subscription);
    return NextResponse.json({
      received: true,
      skipped: true,
      reason: "invoice amount is zero",
    });
  }

  const label = plan === "pro_quarterly" ? "Pro Quarterly" : "Pro Monthly";
  const result = await applyTimeGrant({
    userId,
    grantSeconds: grantSecondsForPlan(plan),
    type: "subscription_grant",
    eventId: event.id,
    description: `${label} meeting time grant - Stripe ${event.id} Invoice ${invoice.id}`,
    profilePatch: subscriptionProfilePatch(plan, subscription, expiresAt),
  });
  await alignSubscriptionPlanMetadata(subscription, plan, userId);

  return NextResponse.json({
    received: true,
    kind: plan,
    plan_tier: plan,
    billing_reason: reason,
    subscription_expires_at: expiresAt,
    ...result,
  });
}

async function handleSubscriptionUpdated(subscription: Stripe.Subscription) {
  const userId = subscription.metadata?.userId || "";
  if (!userId) {
    return NextResponse.json({ received: true, skipped: true, reason: "no userId" });
  }
  const synced = await syncSubscription(userId, subscription);
  return NextResponse.json({
    received: true,
    updated: true,
    kind: "subscription_updated",
    ...synced,
  });
}

async function handleSubscriptionDeleted(subscription: Stripe.Subscription) {
  const userId = subscription.metadata?.userId || "";
  if (!userId) {
    return NextResponse.json({ received: true, skipped: true, reason: "no userId" });
  }
  await updateProfile(userId, {
    is_pro: false,
    plan: "free",
    plan_tier: "free",
    subscription_status: "canceled",
    subscription_period: null,
  });
  await saveStripeCustomerId(userId, stripeCustomerId(subscription.customer));
  return NextResponse.json({
    received: true,
    updated: true,
    kind: "subscription_deleted",
  });
}

export async function handleStripeWebhook(request: Request) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
  if (!secret) {
    return NextResponse.json(
      { error: "STRIPE_WEBHOOK_SECRET is not configured" },
      { status: 500 },
    );
  }

  const signature = request.headers.get("stripe-signature");
  if (!signature) {
    return NextResponse.json({ error: "Missing signature" }, { status: 400 });
  }

  const rawBody = await request.text();
  let event: Stripe.Event;
  try {
    event = getStripe().webhooks.constructEvent(rawBody, signature, secret);
  } catch (err) {
    console.error(
      "Stripe webhook signature failed:",
      err instanceof Error ? err.message : "invalid signature",
    );
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  try {
    switch (event.type) {
      case "checkout.session.completed":
        return await handleCheckoutCompleted(
          event,
          event.data.object as Stripe.Checkout.Session,
        );
      case "invoice.paid":
        return await handleInvoicePaid(event, event.data.object as Stripe.Invoice);
      case "customer.subscription.updated":
        return await handleSubscriptionUpdated(
          event.data.object as Stripe.Subscription,
        );
      case "customer.subscription.deleted":
        return await handleSubscriptionDeleted(
          event.data.object as Stripe.Subscription,
        );
      default:
        return NextResponse.json({ received: true, ignored: event.type });
    }
  } catch (err) {
    console.error("Stripe webhook handler error:", err);
    return NextResponse.json({ error: "Webhook handler failed" }, { status: 500 });
  }
}
