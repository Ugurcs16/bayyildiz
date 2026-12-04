/**
 * Static contract checks for Tervona canRetryPayment + Bayyıldız BFF retry UI.
 * Does not create real orders, payments, refunds, or touch production DB.
 */
import { readFileSync } from "node:fs";
import {
  checkoutViewKindFromPaymentStatus,
  refineCheckoutViewKind,
  shouldClearCart,
} from "../src/lib/checkout/result-state";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function testProcessingNeverPaid() {
  assert(
    checkoutViewKindFromPaymentStatus("processing") === "pending",
    "processing maps to pending view",
  );
  assert(!shouldClearCart("pending"), "processing/pending must not clear cart");
  assert(!shouldClearCart("manual_review"), "manual review must not clear cart");
}

function testCanRetryRefinement() {
  assert(
    refineCheckoutViewKind({
      paymentStatus: "failed",
      canRetryPayment: true,
    }) === "failed",
    "failed + retryable stays failed",
  );
  assert(
    refineCheckoutViewKind({
      paymentStatus: "processing",
      canRetryPayment: true,
    }) === "pending",
    "processing + retryable stays pending (not paid)",
  );
  assert(
    refineCheckoutViewKind({
      paymentStatus: "processing",
      canRetryPayment: false,
    }) === "manual_review",
    "processing + not retryable → manual review",
  );
  assert(
    refineCheckoutViewKind({
      paymentStatus: "pending",
      canRetryPayment: false,
    }) === "manual_review",
    "pending + not retryable → manual review",
  );
  assert(
    refineCheckoutViewKind({
      paymentStatus: "paid",
      canRetryPayment: false,
    }) === "paid",
    "paid stays paid",
  );
  assert(
    refineCheckoutViewKind({
      paymentStatus: "awaiting_transfer",
      canRetryPayment: false,
    }) === "awaiting_transfer",
    "havale stays awaiting_transfer",
  );
  assert(
    refineCheckoutViewKind({
      paymentStatus: "pending",
      canRetryPayment: false,
      hasBankTransfer: true,
    }) === "awaiting_transfer",
    "bank snapshot upgrades pending to awaiting_transfer",
  );
  assert(
    refineCheckoutViewKind({
      paymentStatus: "cancelled",
      canRetryPayment: false,
    }) === "failed",
    "cancelled without retry stays failed",
  );
}

function testSourceContracts() {
  const client = readFileSync("src/lib/tervona/customer-client.ts", "utf8");
  assert(
    /body:\s*\{\s*orderId:\s*input\.orderId,\s*\}/.test(client),
    "initialize posts only { orderId }",
  );
  assert(client.includes("canRetryPayment?: boolean"), "status DTO has canRetryPayment");

  const initRoute = readFileSync(
    "src/app/api/checkout/payments/initialize/route.ts",
    "utf8",
  );
  assert(
    initRoute.includes("assertInitializeAuthorized"),
    "initialize enforces order access",
  );
  assert(
    !initRoute.includes("identityNumber"),
    "initialize route must not pass TCKN",
  );
  assert(
    !initRoute.includes("amount:"),
    "initialize route must not forward client amount",
  );

  const place = readFileSync("src/lib/checkout/place.ts", "utf8");
  assert(
    place.includes('initialized.status === "processing"'),
    "initialize only redirects processing with paymentPageUrl",
  );
  assert(
    place.includes("PAYMENT_MANUAL_REVIEW"),
    "manual review mapped for clients",
  );
  assert(
    place.includes("PROVIDER_UNAVAILABLE") && place.includes("PROVIDER_TIMEOUT"),
    "provider/timeout messages mapped",
  );

  const parse = readFileSync("src/lib/checkout/parse.ts", "utf8");
  assert(
    parse.includes("body.status !== undefined"),
    "initialize rejects client status spoof",
  );

  const form = readFileSync("src/components/checkout/CheckoutForm.tsx", "utf8");
  assert(
    form.includes('body.status === "processing" && body.paymentPageUrl'),
    "checkout form requires processing before iyzico redirect",
  );
  assert(!form.includes("identityNumber"), "checkout form must not send TCKN");

  const sonuc = readFileSync("src/app/odeme/sonuc/page.tsx", "utf8");
  assert(sonuc.includes("RetryPaymentButton"), "result page mounts retry button");
  assert(sonuc.includes("manual_review"), "result page handles manual review");
  assert(
    !sonuc.includes('href="/odeme"'),
    "failed result must not auto-create via /odeme CTA",
  );

  const retry = readFileSync(
    "src/components/checkout/RetryPaymentButton.tsx",
    "utf8",
  );
  assert(
    retry.includes("Ödemeyi Tekrar Dene"),
    "retry CTA copy",
  );
  assert(
    retry.includes("let retryPaymentInFlight = false"),
    "module lock blocks concurrent initialize",
  );
  assert(
    retry.includes('JSON.stringify({ orderId })'),
    "retry body is only orderId",
  );
  assert(
    retry.includes('body.status === "paid"'),
    "retry paid → result screen",
  );
  assert(
    retry.includes('body.status === "processing" && body.paymentPageUrl'),
    "retry processing → iyzico url",
  );
  assert(!retry.includes("TERVONA_STOREFRONT_BFF_KEY"), "no BFF key in client");
  assert(!retry.includes("amount"), "retry must not send amount");

  const load = readFileSync("src/lib/checkout/load-result.ts", "utf8");
  assert(
    load.includes("canRetryPayment"),
    "load-result surfaces canRetryPayment",
  );
  assert(
    load.includes("refineCheckoutViewKind"),
    "load-result uses refine helper",
  );
}

function testNoInterestFreeThreeInstallmentCopy() {
  const roots = [
    "src/components/checkout/PaymentMethodSelector.tsx",
    "src/components/checkout/CheckoutForm.tsx",
    "src/components/home/CampaignSection.tsx",
    "src/components/home/HeroSection.tsx",
    "src/components/cart/CartView.tsx",
    "src/app/odeme/page.tsx",
    "src/app/odeme/sonuc/page.tsx",
    "src/lib/constants.ts",
  ];
  for (const file of roots) {
    let text = "";
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    assert(
      !/vade\s*farks[ıi]z\s*3\s*taksit/i.test(text),
      `${file} must not advertise interest-free 3 installments`,
    );
    assert(
      !/\b3\s*taksit\b/i.test(text),
      `${file} must not hardcode 3 taksit marketing`,
    );
  }
}

function main() {
  testProcessingNeverPaid();
  testCanRetryRefinement();
  testSourceContracts();
  testNoInterestFreeThreeInstallmentCopy();
  console.info("bayyildiz payment-retry checks passed");
}

main();
