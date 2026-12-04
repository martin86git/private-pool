// The only way the pool engine moves money. The real implementation calls the Shopify Admin API;
// tests use a fake that behaves like Shopify (including idempotency keys).

export type GatewayResult =
  | { ok: true; reference: string }
  | { ok: false; retryable: boolean; error: string };

export interface RefundDifferenceInput {
  shop: string;
  orderId: string;
  lineItemId: string;
  quantity: number;
  amountCents: number;
  currency: string;
  /** Sent to Shopify. The same key always returns the first result instead of refunding again. */
  idempotencyKey: string;
  note: string;
}

export interface CancelAndRefundInput {
  shop: string;
  orderId: string;
  amountCents: number;
  currency: string;
  idempotencyKey: string;
  /** Why the order is cancelled; shown on the order in Shopify admin. */
  note: string;
}

export interface PaymentGateway {
  /** Pool unlocked: refund the difference so the shopper pays the tier price. */
  refundDifference(input: RefundDifferenceInput): Promise<GatewayResult>;
  /** Pool failed (cancel mode) or shopper left: cancel the order, refund in full, restock. */
  cancelAndRefund(input: CancelAndRefundInput): Promise<GatewayResult>;
}
