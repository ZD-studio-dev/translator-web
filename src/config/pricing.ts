export type CheckoutPlan = "pro_monthly" | "pro_quarterly";

export type CheckoutPackId = "pack_1h" | "pack_3h" | "pack_10h";

/** Display prices (USD). Stripe Prices are the amounts actually charged. */
export const PRICING_USD = {
  proMonthly: 7.9,
  proQuarterly: 19.9,
  /** 19.90 / 3 — shown as equivalent monthly on quarterly card */
  proQuarterlyEquivalentMonthly: 6.63,
  pack1h: 3.9,
  pack3h: 7.9,
  pack10h: 21.9,
} as const;

export const PACK_USD: Record<CheckoutPackId, number> = {
  pack_1h: PRICING_USD.pack1h,
  pack_3h: PRICING_USD.pack3h,
  pack_10h: PRICING_USD.pack10h,
};

export const PACK_MINUTES: Record<CheckoutPackId, number> = {
  pack_1h: 60,
  pack_3h: 180,
  pack_10h: 600,
};

export function packPerMinuteUsd(packId: CheckoutPackId): number {
  return PACK_USD[packId] / PACK_MINUTES[packId];
}

export function formatPerMinuteUsd(amount: number): string {
  return `$${(Math.round(amount * 1000) / 1000).toFixed(3)}`;
}

export function formatUsd(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

/** Previous monthly list price, shown struck through on the monthly card. */
export const PRO_MONTHLY_COMPARE_AT_USD = 14.9;

/** 3× the original monthly price ($14.90) — quarterly card strike-through. */
export const PRO_QUARTERLY_COMPARE_AT_USD =
  Math.round(PRO_MONTHLY_COMPARE_AT_USD * 3 * 100) / 100;

export const PRO_QUARTERLY_TOTAL_SAVINGS_USD =
  Math.round((PRO_QUARTERLY_COMPARE_AT_USD - PRICING_USD.proQuarterly) * 100) /
  100;

/** Seconds granted into the shared S2T + S2S balance (`credits_balance`). */
export const TIME_PACK_GRANTS_SECONDS: Record<CheckoutPackId, number> = {
  pack_1h: 3600,
  pack_3h: 10800,
  pack_10h: 36000,
};

/** Pro Monthly grant: 360 minutes, shared by subtitles and voice. */
export const PRO_MONTHLY_VOICE_SECONDS = 21600;
/** Pro Quarterly grant: 1,080 minutes, shared by subtitles and voice. */
export const PRO_QUARTERLY_VOICE_SECONDS = 64800;

/** @deprecated Use TIME_PACK_GRANTS_SECONDS — legacy pack ids */
export const CREDIT_PACK_GRANTS = {
  starter: TIME_PACK_GRANTS_SECONDS.pack_1h,
  popular: TIME_PACK_GRANTS_SECONDS.pack_3h,
  pro: TIME_PACK_GRANTS_SECONDS.pack_10h,
  pack_1h: TIME_PACK_GRANTS_SECONDS.pack_1h,
  pack_3h: TIME_PACK_GRANTS_SECONDS.pack_3h,
  pack_10h: TIME_PACK_GRANTS_SECONDS.pack_10h,
};

export const PRO_MONTHLY_CREDIT_GRANT = PRO_MONTHLY_VOICE_SECONDS;

const LEGACY_PACK_IDS: Record<string, CheckoutPackId> = {
  starter: "pack_1h",
  popular: "pack_3h",
  pro: "pack_10h",
  pack_1h: "pack_1h",
  pack_3h: "pack_3h",
  pack_10h: "pack_10h",
};

export function normalizePackId(
  value: string | undefined,
): CheckoutPackId | null {
  if (!value) return null;
  return LEGACY_PACK_IDS[value] ?? null;
}

export type CheckoutPayload =
  | { plan: CheckoutPlan }
  | { pack_id: CheckoutPackId };

function readEnvValue(...names: string[]): string | null {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return null;
}

export function stripePriceProMonthly(): string | null {
  return readEnvValue("STRIPE_PRICE_PRO_MONTHLY");
}

export function stripePriceProQuarterly(): string | null {
  return readEnvValue("STRIPE_PRICE_PRO_QUARTERLY");
}

const PACK_PRICE_ENV: Record<CheckoutPackId, string> = {
  pack_1h: "STRIPE_PRICE_PACK_1H",
  pack_3h: "STRIPE_PRICE_PACK_3H",
  pack_10h: "STRIPE_PRICE_PACK_10H",
};

function stripePackPrice(packId: CheckoutPackId): string | null {
  return readEnvValue(PACK_PRICE_ENV[packId]);
}

/** Env var that supplies the Stripe Price for this checkout payload. */
export function checkoutPriceEnvName(payload: CheckoutPayload): string {
  if ("pack_id" in payload) return PACK_PRICE_ENV[payload.pack_id];
  if (payload.plan === "pro_quarterly") return "STRIPE_PRICE_PRO_QUARTERLY";
  return "STRIPE_PRICE_PRO_MONTHLY";
}

/** Match a Stripe Price, or a legacy Lemon variant id, to a Pro plan. */
export function matchProPlanByVariantId(variantId: unknown): CheckoutPlan | null {
  if (variantId == null) return null;
  const id = String(variantId).trim();
  if (!id) return null;
  if (id === stripePriceProQuarterly()) return "pro_quarterly";
  if (id === stripePriceProMonthly()) return "pro_monthly";
  if (
    id ===
    readEnvValue(
      "LEMONSQUEEZY_PRO_QUARTERLY_VARIANT_ID",
      "LEMONSQUEEZY_VARIANT_PRO_QUARTERLY",
      "LEMONSQUEEZY_VARIANT_PRO_QUARTERLY_ID",
    )
  ) {
    return "pro_quarterly";
  }
  if (
    id ===
    readEnvValue(
      "LEMONSQUEEZY_PRO_MONTHLY_VARIANT_ID",
      "LEMONSQUEEZY_VARIANT_PRO_MONTHLY",
      "LEMONSQUEEZY_VARIANT_ID",
    )
  ) {
    return "pro_monthly";
  }
  return null;
}

export function payloadFromPriceId(priceId: string): CheckoutPayload | null {
  const id = priceId.trim();
  if (!id) return null;
  if (id === stripePriceProMonthly()) return { plan: "pro_monthly" };
  if (id === stripePriceProQuarterly()) return { plan: "pro_quarterly" };
  if (id === stripePackPrice("pack_1h")) return { pack_id: "pack_1h" };
  if (id === stripePackPrice("pack_3h")) return { pack_id: "pack_3h" };
  if (id === stripePackPrice("pack_10h")) return { pack_id: "pack_10h" };
  return null;
}

export function resolveCheckoutPriceId(payload: CheckoutPayload): string | null {
  if ("pack_id" in payload) {
    return stripePackPrice(payload.pack_id);
  }
  if (payload.plan === "pro_quarterly") {
    return stripePriceProQuarterly();
  }
  return stripePriceProMonthly();
}

export function checkoutMetadata(
  payload: CheckoutPayload,
  userId: string,
): Record<string, string> {
  if ("pack_id" in payload) {
    const packType = payload.pack_id.replace("pack_", "");
    return {
      userId,
      packType,
      minutes: String(PACK_MINUTES[payload.pack_id]),
    };
  }
  return {
    userId,
    planType: payload.plan,
  };
}
