import { handleStripeWebhook } from "@/utils/api/stripe-webhook-handler";

export async function POST(request: Request) {
  return handleStripeWebhook(request);
}
