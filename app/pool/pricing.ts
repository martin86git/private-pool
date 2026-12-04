// Pure pricing rules. No database, no Shopify: easy to test and reason about.
// Money is in minor units (cents); discounts in basis points (2500 = 25%).

export interface Tier {
  minJoiners: number;
  discountBps: number;
}

/** The highest tier the pool has reached, or null if it hasn't unlocked. Everyone gets this tier. */
export function resolveTier(tiers: Tier[], joinedCount: number): Tier | null {
  let reached: Tier | null = null;
  for (const tier of [...tiers].sort((a, b) => a.minJoiners - b.minJoiners)) {
    if (joinedCount >= tier.minJoiners) reached = tier;
  }
  return reached;
}

/** The pool price for a line: full price less the tier discount, rounded to the nearest cent. */
export function poolPriceCents(fullUnitPriceCents: number, quantity: number, discountBps: number): number {
  const full = fullUnitPriceCents * quantity;
  return full - Math.round((full * discountBps) / 10_000);
}

/**
 * How much to refund so the shopper ends up paying the pool price.
 * Based on what they actually paid, so a discount code they also used is never refunded twice.
 * Never negative: we never charge more after the fact.
 */
export function refundDifferenceCents(
  paidCents: number,
  fullUnitPriceCents: number,
  quantity: number,
  discountBps: number,
): number {
  return Math.max(0, paidCents - poolPriceCents(fullUnitPriceCents, quantity, discountBps));
}

export function validateTiers(tiers: Tier[]): string | null {
  if (tiers.length === 0) return "A pool needs at least one tier.";
  const sorted = [...tiers].sort((a, b) => a.minJoiners - b.minJoiners);
  for (let i = 0; i < sorted.length; i++) {
    const t = sorted[i];
    if (!Number.isInteger(t.minJoiners) || t.minJoiners < 2) return "Each tier needs at least 2 joiners.";
    if (!Number.isInteger(t.discountBps) || t.discountBps <= 0 || t.discountBps >= 10_000)
      return "Discounts must be between 0% and 100%.";
    if (i > 0 && t.minJoiners === sorted[i - 1].minJoiners) return "Two tiers can't share the same joiner count.";
    if (i > 0 && t.discountBps <= sorted[i - 1].discountBps) return "Higher tiers must give a bigger discount.";
  }
  return null;
}
