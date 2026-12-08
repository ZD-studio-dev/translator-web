import { createAdminClient } from "@/utils/supabase/admin";
import Stripe from "stripe";

export function isStripeResourceMissing(err: unknown): boolean {
  return (
    err instanceof Stripe.errors.StripeInvalidRequestError &&
    err.code === "resource_missing"
  );
}

export function stripeRequestMessage(err: unknown): string {
  return err instanceof Error ? err.message : "request failed";
}

export async function writeStripeCustomerId(userId: string, customerId: string | null) {
  try {
    const admin = createAdminClient();
    const { error } = await admin
      .from("profiles")
      .update({ stripe_customer_id: customerId })
      .eq("id", userId);
    if (!error) return;
    if (/stripe_customer_id/i.test(error.message)) return;
    console.error("failed to update stripe_customer_id:", error.message);
  } catch (err) {
    console.error(
      "failed to update stripe_customer_id:",
      err instanceof Error ? err.message : "update failed",
    );
  }
}

/**
 * Use the stored customer only when it exists in the Stripe account of the
 * current secret key. A test-mode id saved during local Sandbox runs is
 * missing in Live mode: clear it and rebind the first customer with this email.
 */
export async function resolveStripeCustomer(options: {
  stripe: Stripe;
  userId: string;
  storedCustomerId: string | null;
  email: string | null;
}): Promise<{
  customerId: string | null;
  customerIds: string[];
  staleCustomerId: string | null;
}> {
  const { stripe, userId, email } = options;
  let stored = options.storedCustomerId;
  let staleCustomerId: string | null = null;

  if (stored) {
    try {
      const customer = await stripe.customers.retrieve(stored);
      if ("deleted" in customer && customer.deleted) {
        staleCustomerId = stored;
        stored = null;
        await writeStripeCustomerId(userId, null);
      }
    } catch (err) {
      if (!isStripeResourceMissing(err)) throw err;
      staleCustomerId = stored;
      stored = null;
      await writeStripeCustomerId(userId, null);
    }
  }

  const customerIds: string[] = [];
  if (stored) customerIds.push(stored);

  if (email) {
    const listed = await stripe.customers.list({ email, limit: 10 });
    for (const customer of listed.data) {
      if (!customerIds.includes(customer.id)) customerIds.push(customer.id);
    }
  }

  const customerId = customerIds[0] ?? null;
  if (customerId && customerId !== options.storedCustomerId) {
    await writeStripeCustomerId(userId, customerId);
  }

  return { customerId, customerIds, staleCustomerId };
}
