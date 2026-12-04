import "server-only";

import type { NextResponse } from "next/server";
import { revalidateCartAgainstTervona } from "@/lib/cart-revalidate";
import { bffJson } from "@/lib/customer/bff";
import { CUSTOMER_MESSAGES } from "@/lib/customer/messages";
import {
  TervonaCustomerError,
  tervonaCreateStorefrontOrder,
  tervonaInitializeCheckoutPayment,
} from "@/lib/tervona/customer-client";
import {
  cartFingerprint,
  checkoutAccessToken,
  parseIdempotencyCookie,
  type CheckoutAccessCookie,
  type CheckoutIdempotencyCookie,
} from "@/lib/checkout/access";
import { resolveCheckoutIdempotencyKey } from "@/lib/checkout/idempotency-key";
import {
  applyCheckoutAccessCookie,
  applyIdempotencyCookie,
  mintIdempotencyKey,
} from "@/lib/checkout/cookies";
import { previewMatchesOrderAmount } from "@/lib/checkout/coupon";
import { isAllowedIyzicoCheckoutUrl } from "@/lib/checkout/iyzico-url";
import type { CheckoutPlaceInput } from "@/lib/checkout/parse";

export function checkoutErrorResponse(error: unknown): NextResponse {
  if (error instanceof TervonaCustomerError) {
    const remote = (error.remoteMessage ?? "").toLowerCase();
    if (error.status === 409 && error.code === "INSUFFICIENT_STOCK") {
      return bffJson(
        {
          error:
            "Bazı ürünlerin stoğu değişti. Lütfen sepetinizi kontrol edip tekrar deneyin.",
          code: "INSUFFICIENT_STOCK",
          items: error.items ?? [],
        },
        409,
      );
    }
    if (error.status === 409) {
      return bffJson(
        {
          error:
            "Bu ürün şu anda satışa uygun değil. Lütfen sepetinizi güncelleyin.",
          code: error.code,
        },
        409,
      );
    }
    if (error.status === 400 || error.status === 409) {
      if (remote.includes("manual review")) {
        return bffJson(
          {
            error:
              "Ödemeniz manuel incelemede. Lütfen tekrar ödeme yapmayın; gerekirse bizimle iletişime geçin.",
            code: "PAYMENT_MANUAL_REVIEW",
          },
          409,
        );
      }
      if (remote.includes("already in progress")) {
        return bffJson(
          {
            error: "Ödeme zaten başlatılıyor. Lütfen bekleyin.",
            code: "PAYMENT_IN_PROGRESS",
          },
          409,
        );
      }
      if (remote.includes("not payable") || remote.includes("order is not payable")) {
        return bffJson(
          {
            error:
              "Bu sipariş için şu an yeni bir kart ödemesi başlatılamıyor. Sipariş durumunu kontrol edin veya bizimle iletişime geçin.",
            code: "PAYMENT_NOT_RETRYABLE",
          },
          409,
        );
      }
      if (
        error.code === "COUPON_INVALID" ||
        error.code === "COUPON_NOT_APPLICABLE" ||
        remote.includes("coupon")
      ) {
        return bffJson(
          {
            error:
              error.remoteMessage?.trim() ||
              "İndirim kodu bu sipariş için geçerli değil.",
            code: error.code ?? "COUPON_INVALID",
          },
          400,
        );
      }
      if (error.status === 400) {
        return bffJson({ error: CUSTOMER_MESSAGES.invalidInput }, 400);
      }
    }
    if (error.status === 429) {
      return bffJson({ error: CUSTOMER_MESSAGES.tooMany }, 429);
    }
    if (error.status === 401) {
      return bffJson({ error: CUSTOMER_MESSAGES.unauthorized }, 401);
    }
    if (error.code === "HAVALE_UNAVAILABLE") {
      return bffJson(
        {
          error:
            "Havale / EFT şu an kullanılamıyor. Lütfen kart ile ödeyin veya daha sonra deneyin.",
          code: "HAVALE_UNAVAILABLE",
        },
        503,
      );
    }
    if (error.code === "IDEMPOTENCY_CONFLICT") {
      return bffJson(
        {
          error:
            "Bu sipariş denemesi farklı bir ödeme yöntemi veya indirim koduyla zaten kullanıldı. Sepeti yenileyip tekrar deneyin.",
          code: "IDEMPOTENCY_CONFLICT",
        },
        409,
      );
    }
    if (error.status === 504 || remote.includes("timeout")) {
      return bffJson(
        {
          error:
            "Bağlantı zaman aşımına uğradı. Ödeme alınmadıysa biraz sonra tekrar deneyebilirsiniz.",
          code: "PROVIDER_TIMEOUT",
        },
        504,
      );
    }
    if (error.status >= 500) {
      return bffJson(
        {
          error:
            "Ödeme sağlayıcısında geçici bir sorun oluştu. Lütfen biraz sonra tekrar deneyin.",
          code: "PROVIDER_UNAVAILABLE",
        },
        error.status >= 500 ? error.status : 503,
      );
    }
    return bffJson({ error: CUSTOMER_MESSAGES.unavailable }, 503);
  }
  return bffJson(
    {
      error:
        "Bağlantı hatası oluştu. Sepetiniz ve siparişiniz korunur; lütfen tekrar deneyin.",
      code: "CONNECTION_ERROR",
    },
    503,
  );
}

export type CreatedCheckoutOrder = {
  orderId: string;
  orderNumber: string;
  paymentStatus: string;
  amount: number;
  currency: string;
  /** Authoritative lines sent to Tervona (post stock revalidation). */
  orderItems: { productId: string; variantId: string; quantity: number }[];
  access: CheckoutAccessCookie;
  idempotency: CheckoutIdempotencyCookie;
};

export async function createStorefrontOrderForCheckout(input: {
  parsed: CheckoutPlaceInput;
  sessionToken: string | null;
  clientIp?: string;
  idempotencyRaw: string | undefined;
}): Promise<CreatedCheckoutOrder | NextResponse> {
  const stock = await revalidateCartAgainstTervona(input.parsed.items);
  if (!stock.ok) {
    return bffJson(
      {
        error:
          stock.items.length === 0
            ? "Sepetinizdeki ürünler stokta kalmadı."
            : "Stok değişti. Lütfen sepetinizi kontrol edip tekrar deneyin.",
        code: "STOCK_CHANGED",
        items: stock.items,
        issues: stock.issues,
      },
      409,
    );
  }

  // Authoritative IDs from revalidated cart — never size-only remapping.
  const orderItems = stock.items.map((line) => ({
    productId: line.productId,
    variantId: line.variationId,
    quantity: line.quantity,
  }));

  for (const line of stock.items) {
    if (!(line.variantSku ?? "").trim()) {
      return bffJson(
        {
          error:
            "Sepet kimliği doğrulanamadı. Lütfen ürünü sepetten çıkarıp yeniden ekleyin.",
          code: "CART_IDENTITY_INVALID",
          items: [],
          issues: stock.issues,
        },
        409,
      );
    }
  }

  const paymentMethod = input.parsed.paymentMethod ?? "card";
  const couponCode = input.parsed.couponCode;
  const fingerprint = cartFingerprint(orderItems, {
    paymentMethod,
    couponCode,
  });
  const idempotency = resolveCheckoutIdempotencyKey({
    fingerprint,
    cookie: parseIdempotencyCookie(input.idempotencyRaw),
    clientKey: input.parsed.checkoutAttemptKey,
    mint: mintIdempotencyKey,
  });

  const created = await tervonaCreateStorefrontOrder({
    payload: {
      items: orderItems,
      customer: input.parsed.customer,
      shippingAddress: input.parsed.shippingAddress,
      ...(paymentMethod === "bank_transfer"
        ? { paymentMethod: "bank_transfer" }
        : {}),
      ...(couponCode ? { couponCode } : {}),
    },
    idempotencyKey: idempotency.key,
    sessionToken: input.sessionToken,
    clientIp: input.clientIp,
  });

  const accessToken = checkoutAccessToken(created.orderId);
  if (!accessToken) {
    return bffJson({ error: CUSTOMER_MESSAGES.unavailable }, 503);
  }

  return {
    orderId: created.orderId,
    orderNumber: created.orderNumber,
    paymentStatus: created.paymentStatus || "pending",
    amount: typeof created.amount === "number" ? created.amount : 0,
    currency: created.currency || "TRY",
    orderItems,
    access: {
      orderId: created.orderId,
      orderNumber: created.orderNumber,
      accessToken,
    },
    idempotency,
  };
}

/**
 * When a coupon was used, refuse to send the shopper into payment unless a
 * fresh Tervona preview amount matches the authoritative order amount.
 * Keeps checkout cookies so the created order remains safely reachable.
 */
export function rejectCouponAmountMismatch(input: {
  created: CreatedCheckoutOrder;
  previewAmountTl: number | null | undefined;
}): NextResponse | null {
  const previewOk =
    input.previewAmountTl !== null &&
    input.previewAmountTl !== undefined &&
    Number.isFinite(input.previewAmountTl) &&
    previewMatchesOrderAmount(input.previewAmountTl, input.created.amount);
  if (previewOk) {
    return null;
  }
  return bffJson(
    {
      error:
        "İndirim tutarı doğrulanamadı. Lütfen indirim kodunu yeniden uygulayıp tekrar deneyin.",
      code: "COUPON_AMOUNT_MISMATCH",
      orderId: input.created.orderId,
      orderNumber: input.created.orderNumber,
      amount: input.created.amount,
      currency: input.created.currency,
    },
    409,
  );
}

export async function initializePaymentForCheckout(input: {
  orderId: string;
  sessionToken: string | null;
  clientIp?: string;
}): Promise<
  | { status: string; paymentPageUrl?: string; orderId: string }
  | NextResponse
> {
  const initialized = await tervonaInitializeCheckoutPayment({
    orderId: input.orderId,
    sessionToken: input.sessionToken,
    clientIp: input.clientIp,
  });

  // Already paid — never treat processing as success.
  if (initialized.status === "paid") {
    return { status: "paid", orderId: input.orderId };
  }
  if (initialized.status === "processing") {
    if (!isAllowedIyzicoCheckoutUrl(initialized.paymentPageUrl)) {
      return bffJson(
        {
          error:
            "Ödeme sayfası alınamadı. Lütfen biraz sonra tekrar deneyin.",
          code: "PAYMENT_PAGE_UNAVAILABLE",
        },
        502,
      );
    }
    return {
      status: "processing",
      paymentPageUrl: initialized.paymentPageUrl,
      orderId: input.orderId,
    };
  }
  if (initialized.status === "failed") {
    return bffJson(
      {
        error: "Ödeme başlatılamadı. Lütfen tekrar deneyin.",
        code: "PAYMENT_INIT_FAILED",
        status: "failed",
      },
      502,
    );
  }
  return bffJson(
    {
      error:
        "Ödeme durumu beklenmeyen bir yanıt verdi. Lütfen sipariş durumunu kontrol edin.",
      code: "PAYMENT_UNEXPECTED_STATUS",
      status: initialized.status,
    },
    502,
  );
}

export function attachCheckoutCookies(
  response: NextResponse,
  created: CreatedCheckoutOrder,
): NextResponse {
  applyIdempotencyCookie(response, created.idempotency);
  applyCheckoutAccessCookie(response, created.access);
  return response;
}
