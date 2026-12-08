"use client";

import { useState } from "react";
import { useLanguage } from "@/i18n/language-provider";

type UpgradeQuarterlyButtonProps = {
  label: string;
  className?: string;
  fallbackNotice: string;
};

export function UpgradeQuarterlyButton({
  label,
  className,
  fallbackNotice,
}: UpgradeQuarterlyButtonProps) {
  const { t } = useLanguage();
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function openCheckout() {
    const res = await fetch("/api/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ plan: "pro_quarterly" }),
    });
    const data = (await res.json()) as { url?: string; error?: string };
    if (res.status === 401) {
      window.location.href = "/login";
      return;
    }
    if (!data.url) {
      setError(data.error ?? t.dashboard.checkoutFailed);
      return;
    }
    window.location.href = data.url;
  }

  async function upgrade() {
    setLoading(true);
    setNotice(null);
    setError(null);
    try {
      const res = await fetch("/api/billing/upgrade-quarterly", { method: "POST" });
      const data = (await res.json()) as {
        url?: string;
        error?: string;
        message?: string;
      };
      if (res.status === 401) {
        window.location.href = "/login";
        return;
      }
      if (data.error === "no_active_subscription") {
        await openCheckout();
        return;
      }
      if (data.error === "already_quarterly") {
        setNotice(fallbackNotice);
        return;
      }
      if (data.url) {
        window.location.href = data.url;
        return;
      }
      setError(data.message ?? data.error ?? t.dashboard.checkoutFailed);
    } catch (err) {
      console.error("Quarterly upgrade error:", err);
      setError(t.dashboard.checkoutFailed);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="w-full">
      <button
        type="button"
        onClick={upgrade}
        disabled={loading}
        className={className}
      >
        {loading ? t.dashboard.upgradeRedirecting : label}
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
