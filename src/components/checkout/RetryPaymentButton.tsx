"use client";

import { useRef, useState } from "react";

let retryPaymentInFlight = false;

type InitializeResponse = {
  error?: string;
  code?: string;
  status?: string;
  paymentPageUrl?: string;
  orderId?: string;
  orderNumber?: string;
};

type Props = {
  orderId: string;
  orderNumber?: string;
  className?: string;
};

export function RetryPaymentButton({ orderId, orderNumber, className }: Props) {
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const lock = useRef(false);

  async function onRetry() {
    if (lock.current || retryPaymentInFlight || submitting) {
      return;
    }
    lock.current = true;
    retryPaymentInFlight = true;
    setSubmitting(true);
    setError(null);

    let holdLock = false;
    try {
      const response = await fetch("/api/checkout/payments/initialize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId }),
      });
      const body = (await response.json().catch(() => ({}))) as InitializeResponse;

      if (response.status === 409) {
        if (body.code === "PAYMENT_MANUAL_REVIEW") {
          setError(
            body.error ||
              "Ödemeniz manuel incelemede. Lütfen tekrar ödeme yapmayın; gerekirse bizimle iletişime geçin.",
          );
          return;
        }
        if (body.code === "PAYMENT_IN_PROGRESS") {
          setError(body.error || "Ödeme zaten başlatılıyor. Lütfen bekleyin.");
          return;
        }
        if (body.code === "INSUFFICIENT_STOCK" || body.code === "STOCK_CHANGED") {
          setError(
            body.error ||
              "Bazı ürünlerin stoğu değişti. Lütfen sepetinizi kontrol edip tekrar deneyin.",
          );
          return;
        }
        setError(
          body.error ||
            "Bu sipariş için şu an yeni bir kart ödemesi başlatılamıyor.",
        );
        return;
      }

      if (!response.ok) {
        if (body.code === "PROVIDER_TIMEOUT" || body.code === "CONNECTION_ERROR") {
          setError(
            body.error ||
              "Bağlantı hatası oluştu. Ödeme alınmadıysa biraz sonra tekrar deneyin.",
          );
          return;
        }
        if (body.code === "PROVIDER_UNAVAILABLE") {
          setError(
            body.error ||
              "Ödeme sağlayıcısında geçici bir sorun oluştu. Lütfen biraz sonra tekrar deneyin.",
          );
          return;
        }
        setError(body.error || "Ödeme başlatılamadı. Lütfen tekrar deneyin.");
        return;
      }

      if (body.status === "paid") {
        const order = orderNumber
          ? `?order=${encodeURIComponent(orderNumber)}`
          : "";
        holdLock = true;
        window.location.assign(`/odeme/sonuc${order}`);
        return;
      }

      if (body.status === "processing" && body.paymentPageUrl) {
        holdLock = true;
        window.location.assign(body.paymentPageUrl);
        return;
      }

      setError(
        "Ödeme sayfası alınamadı. Lütfen biraz sonra tekrar deneyin. Ödeme başarılı sayılmaz.",
      );
    } catch {
      setError(
        "Bağlantı hatası oluştu. Siparişiniz korunur; lütfen tekrar deneyin.",
      );
    } finally {
      if (!holdLock) {
        retryPaymentInFlight = false;
        lock.current = false;
        setSubmitting(false);
      }
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        onClick={onRetry}
        disabled={submitting}
        className={
          className ??
          "inline-flex min-h-12 items-center justify-center rounded-xl bg-[var(--color-espresso)] px-6 text-sm font-semibold text-white transition hover:bg-[var(--color-espresso-hover)] disabled:cursor-not-allowed disabled:opacity-60"
        }
      >
        {submitting ? "Ödeme başlatılıyor…" : "Ödemeyi Tekrar Dene"}
      </button>
      {error ? (
        <p className="text-sm leading-relaxed text-red-800/90" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
