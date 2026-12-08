"use client";

import { useState } from "react";

type BillingPortalButtonProps = {
  label: string;
  className?: string;
  fallbackNotice: string;
};

export function BillingPortalButton({
  label,
  className,
  fallbackNotice,
}: BillingPortalButtonProps) {
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function openPortal() {
    setLoading(true);
    setNotice(null);
    setError(null);
    try {
      const res = await fetch("/api/billing/portal", { method: "POST" });
      const data = (await res.json()) as { url?: string; error?: string };
      if (res.status === 404 || data.error === "no_stripe_customer") {
        setNotice(fallbackNotice);
        return;
      }
      if (data.url) {
        window.location.href = data.url;
        return;
      }
      setError(data.error ?? "Failed to open billing portal");
    } catch (err) {
      console.error("Billing portal error:", err);
      setError("Failed to open billing portal");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="w-full">
      <button
        type="button"
        onClick={openPortal}
        disabled={loading}
        className={className}
      >
        {label}
      </button>
      {notice ? (
        <p className="mt-2 text-xs leading-5 text-slate-500" role="status">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p className="mt-2 text-xs leading-5 text-red-600" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
