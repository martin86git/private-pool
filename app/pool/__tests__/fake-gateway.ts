import type { CancelAndRefundInput, GatewayResult, PaymentGateway, RefundDifferenceInput } from "../gateway";

/**
 * Behaves like Shopify for our purposes: a repeated idempotency key returns the first result
 * without moving money again. Records every real money movement so tests can count them.
 */
export class FakeGateway implements PaymentGateway {
  /** Real money movements (one per distinct successful key). */
  refunds: { kind: "difference" | "cancel"; orderId: string; amountCents: number; key: string }[] = [];
  /** Every call made, including repeats and failures. */
  calls: string[] = [];
  private results = new Map<string, GatewayResult>();
  private failures = new Map<string, { remaining: number; retryable: boolean }>();
  private throwAfterSuccess = new Set<string>();
  delayMs = 0;

  /** Make the next `times` calls for this order fail. */
  failFor(orderId: string, times: number, retryable = true) {
    this.failures.set(orderId, { remaining: times, retryable });
  }

  /** Simulates a crash after Shopify succeeded but before we heard back. */
  loseResponseOnce(orderId: string) {
    this.throwAfterSuccess.add(orderId);
  }

  refundDifference(input: RefundDifferenceInput) {
    return this.handle("difference", input.orderId, input.amountCents, input.idempotencyKey);
  }

  cancelAndRefund(input: CancelAndRefundInput) {
    return this.handle("cancel", input.orderId, input.amountCents, input.idempotencyKey);
  }

  private async handle(kind: "difference" | "cancel", orderId: string, amountCents: number, key: string): Promise<GatewayResult> {
    this.calls.push(key);
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    const previous = this.results.get(key);
    if (previous) return previous; // Shopify idempotency: same key, same result, no new refund

    const failure = this.failures.get(orderId);
    if (failure && failure.remaining > 0) {
      failure.remaining--;
      return { ok: false, retryable: failure.retryable, error: "Card issuer declined the refund" };
    }

    this.refunds.push({ kind, orderId, amountCents, key });
    const result: GatewayResult = { ok: true, reference: `refund-${this.refunds.length}` };
    this.results.set(key, result);
    if (this.throwAfterSuccess.delete(orderId)) throw new Error("Connection reset");
    return result;
  }
}
