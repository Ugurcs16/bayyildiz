import { bffError, bffJson, rejectCrossOrigin } from "@/lib/customer/bff";
import { CUSTOMER_MESSAGES } from "@/lib/customer/messages";
import { trustedClientIp } from "@/lib/customer/request-guard";
import { readCustomerSessionToken } from "@/lib/customer/session-cookie";
import { readCheckoutAccessCookie } from "@/lib/checkout/cookies";
import { parseInitializeBody, readCheckoutJson } from "@/lib/checkout/parse";
import {
  checkoutErrorResponse,
  initializePaymentForCheckout,
} from "@/lib/checkout/place";
import {
  checkoutClientIp,
  consumeCheckoutRateLimit,
} from "@/lib/checkout/rate-limit";
import { isOrderUuid } from "@/lib/checkout/result-state";
import {
  TervonaCustomerError,
  tervonaCheckoutStatus,
  tervonaListOrders,
} from "@/lib/tervona/customer-client";
import { mapCustomerOrder } from "@/lib/customer/map-dto";

export const dynamic = "force-dynamic";

/**
 * Guest: checkout-access cookie must match orderId.
 * Signed-in: session must own the order (status/list). Never trust client amount/status.
 */
async function assertInitializeAuthorized(input: {
  orderId: string;
  sessionToken: string | null;
  cookie: { orderId: string; accessToken: string } | null;
}): Promise<Response | null> {
  if (input.cookie) {
    if (input.cookie.orderId.toLowerCase() !== input.orderId.toLowerCase()) {
      return bffError(404);
    }
    return null;
  }

  if (!input.sessionToken) {
    return bffError(404);
  }

  try {
    await tervonaCheckoutStatus({
      orderId: input.orderId,
      sessionToken: input.sessionToken,
    });
    return null;
  } catch (error) {
    if (
      error instanceof TervonaCustomerError &&
      (error.status === 404 || error.status === 401)
    ) {
      // Fallback: resolve via customer order list (orderNumber vs id already UUID here).
      try {
        const body = await tervonaListOrders(input.sessionToken);
        const rows =
          body &&
          typeof body === "object" &&
          Array.isArray((body as { orders?: unknown }).orders)
            ? (body as { orders: unknown[] }).orders
            : [];
        const owned = rows
          .map(mapCustomerOrder)
          .some((order) => order && order.id.toLowerCase() === input.orderId.toLowerCase());
        if (owned) {
          return null;
        }
      } catch {
        // fall through
      }
      return bffError(404);
    }
    return checkoutErrorResponse(error);
  }
}

export async function POST(request: Request) {
  const blocked = rejectCrossOrigin(request);
  if (blocked) return blocked;
  if (!consumeCheckoutRateLimit("initializePayment", checkoutClientIp(request))) {
    return bffJson({ error: CUSTOMER_MESSAGES.tooMany }, 429);
  }

  const body = await readCheckoutJson(request);
  if (body instanceof Response) return body;
  const parsed = parseInitializeBody(body);
  if (parsed instanceof Response) return parsed;

  const cookie = await readCheckoutAccessCookie();
  const sessionToken = await readCustomerSessionToken();
  const orderId = parsed.orderId ?? cookie?.orderId;
  if (!orderId || !isOrderUuid(orderId)) {
    return bffError(404);
  }
  if (!cookie && !sessionToken) {
    return bffError(404);
  }

  const denied = await assertInitializeAuthorized({
    orderId,
    sessionToken,
    cookie: cookie
      ? { orderId: cookie.orderId, accessToken: cookie.accessToken }
      : null,
  });
  if (denied) return denied;

  try {
    const result = await initializePaymentForCheckout({
      orderId,
      sessionToken,
      clientIp: trustedClientIp(request),
    });
    if (result instanceof Response) return result;
    return bffJson({
      orderId: result.orderId,
      status: result.status,
      paymentPageUrl: result.paymentPageUrl,
    });
  } catch (error) {
    return checkoutErrorResponse(error);
  }
}
