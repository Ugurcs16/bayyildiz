import "server-only";

import { mapCustomerOrder } from "@/lib/customer/map-dto";
import { readCustomerSessionToken } from "@/lib/customer/session-cookie";
import {
  TervonaCustomerError,
  tervonaCheckoutStatus,
  tervonaListOrders,
  type TervonaCheckoutStatusResponse,
} from "@/lib/tervona/customer-client";
import { readCheckoutAccessCookie } from "@/lib/checkout/cookies";
import {
  guestLookupMatchesCookie,
  isOrderUuid,
  refineCheckoutViewKind,
  sanitizeOrderLookup,
  type CheckoutViewKind,
} from "@/lib/checkout/result-state";
import type {
  TervonaBankTransferDiscount,
  TervonaBankTransferInstructions,
} from "@/lib/tervona/havale-types";

export type CheckoutResultView = {
  kind: CheckoutViewKind;
  orderId?: string;
  orderNumber?: string;
  amount?: number;
  currency?: string;
  paymentStatus?: string;
  /** Same unpaid card order may call initialize again. */
  canRetryPayment?: boolean;
  /** Present only when Tervona returns bank instructions — never invented locally. */
  bankTransfer?: TervonaBankTransferInstructions;
};

function readNonNegInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const n = Math.trunc(value);
  if (n !== value || n < 0) return null;
  return n;
}

/** Accept complete API discount only — never invent from amountDue. */
function readBankTransferDiscount(
  raw: Record<string, unknown>,
): TervonaBankTransferDiscount | undefined {
  const discountRaw = raw.discount;
  if (!discountRaw || typeof discountRaw !== "object") return undefined;
  const d = discountRaw as Record<string, unknown>;
  const percentDiscountMinor = readNonNegInt(d.percentDiscountMinor);
  const roundingDiscountMinor = readNonNegInt(d.roundingDiscountMinor);
  const totalDiscountMinor = readNonNegInt(d.totalDiscountMinor);
  if (
    percentDiscountMinor === null ||
    roundingDiscountMinor === null ||
    totalDiscountMinor === null ||
    percentDiscountMinor + roundingDiscountMinor !== totalDiscountMinor
  ) {
    return undefined;
  }
  const percentDiscount =
    typeof d.percentDiscount === "number" && Number.isFinite(d.percentDiscount)
      ? d.percentDiscount
      : percentDiscountMinor / 100;
  const roundingDiscount =
    typeof d.roundingDiscount === "number" && Number.isFinite(d.roundingDiscount)
      ? d.roundingDiscount
      : roundingDiscountMinor / 100;
  const totalDiscount =
    typeof d.totalDiscount === "number" && Number.isFinite(d.totalDiscount)
      ? d.totalDiscount
      : totalDiscountMinor / 100;
  return {
    percentDiscount,
    percentDiscountMinor,
    roundingDiscount,
    roundingDiscountMinor,
    totalDiscount,
    totalDiscountMinor,
  };
}

function readBankTransfer(
  row: TervonaCheckoutStatusResponse,
): TervonaBankTransferInstructions | undefined {
  const raw = row.bankTransfer;
  if (!raw || typeof raw !== "object") return undefined;
  const beneficiaryName =
    typeof raw.beneficiaryName === "string" ? raw.beneficiaryName.trim() : "";
  const iban = typeof raw.iban === "string" ? raw.iban.trim() : "";
  const paymentReference =
    typeof raw.paymentReference === "string"
      ? raw.paymentReference.trim()
      : typeof row.orderNumber === "string"
        ? row.orderNumber.trim()
        : "";
  const amountDue =
    typeof raw.amountDue === "number" && Number.isFinite(raw.amountDue)
      ? raw.amountDue
      : typeof row.amount === "number" && Number.isFinite(row.amount)
        ? row.amount
        : NaN;
  if (!beneficiaryName || !iban || !paymentReference || !Number.isFinite(amountDue)) {
    return undefined;
  }
  const amountDueMinor =
    typeof raw.amountDueMinor === "number" && Number.isFinite(raw.amountDueMinor)
      ? Math.trunc(raw.amountDueMinor)
      : undefined;
  const discount = readBankTransferDiscount(raw as Record<string, unknown>);
  return {
    amountDue,
    amountDueMinor,
    currency: "TRY",
    beneficiaryName,
    iban,
    paymentReference,
    bankName: typeof raw.bankName === "string" ? raw.bankName : undefined,
    expiresAt: typeof raw.expiresAt === "string" ? raw.expiresAt : undefined,
    ...(discount ? { discount } : {}),
  };
}

function viewFromStatus(row: TervonaCheckoutStatusResponse): CheckoutResultView {
  const bankTransfer = readBankTransfer(row);
  const canRetryPayment = row.canRetryPayment === true;
  const kind = refineCheckoutViewKind({
    paymentStatus: row.paymentStatus,
    canRetryPayment,
    hasBankTransfer: Boolean(bankTransfer),
  });
  return {
    kind,
    orderId: row.orderId,
    orderNumber: row.orderNumber,
    amount: row.amount,
    currency: row.currency,
    paymentStatus: row.paymentStatus,
    canRetryPayment,
    bankTransfer,
  };
}

async function fetchStatus(input: {
  orderId: string;
  sessionToken?: string | null;
  checkoutAccess?: string | null;
}): Promise<CheckoutResultView> {
  try {
    const row = await tervonaCheckoutStatus(input);
    return viewFromStatus(row);
  } catch (error) {
    if (error instanceof TervonaCustomerError && (error.status === 404 || error.status === 401)) {
      return { kind: "unknown" };
    }
    return { kind: "pending" };
  }
}

async function orderIdForAuthenticatedLookup(
  queryOrder: string,
  sessionToken: string,
): Promise<string | null> {
  if (isOrderUuid(queryOrder)) {
    return queryOrder.toLowerCase();
  }
  try {
    const body = await tervonaListOrders(sessionToken);
    const rows =
      body && typeof body === "object" && Array.isArray((body as { orders?: unknown }).orders)
        ? (body as { orders: unknown[] }).orders
        : [];
    const match = rows
      .map(mapCustomerOrder)
      .find(
        (order) =>
          order && order.reference.toLowerCase() === queryOrder.toLowerCase(),
      );
    return match?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * Authoritative checkout result. Query `payment=` is ignored.
 * Guest lookup requires the signed checkout cookie bound to this attempt.
 */
export async function loadCheckoutResult(input: {
  queryOrder?: string | string[] | undefined;
  queryPayment?: string | string[] | undefined;
}): Promise<CheckoutResultView> {
  void input.queryPayment;
  const queryOrder = sanitizeOrderLookup(input.queryOrder);
  const cookie = await readCheckoutAccessCookie();
  const sessionToken = await readCustomerSessionToken();

  if (guestLookupMatchesCookie(queryOrder, cookie)) {
    return fetchStatus({
      orderId: cookie.orderId,
      checkoutAccess: cookie.accessToken,
      sessionToken,
    });
  }

  if (sessionToken && queryOrder) {
    const orderId = await orderIdForAuthenticatedLookup(queryOrder, sessionToken);
    if (!orderId) {
      return { kind: "unknown" };
    }
    return fetchStatus({
      orderId,
      sessionToken,
    });
  }

  return { kind: "unknown" };
}
