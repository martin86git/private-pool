import { describe, expect, it } from "vitest";
import { poolPriceCents, refundDifferenceCents, resolveTier, validateTiers } from "../pricing";

const tiers = [
  { minJoiners: 10, discountBps: 2500 },
  { minJoiners: 20, discountBps: 3000 },
];

describe("tiers", () => {
  it("isn't unlocked below the first threshold", () => {
    expect(resolveTier(tiers, 0)).toBeNull();
    expect(resolveTier(tiers, 9)).toBeNull();
  });
  it("unlocks at exactly the threshold", () => {
    expect(resolveTier(tiers, 10)?.discountBps).toBe(2500);
  });
  it("stays on the first tier until the next is reached", () => {
    expect(resolveTier(tiers, 19)?.discountBps).toBe(2500);
  });
  it("moves to the highest tier reached", () => {
    expect(resolveTier(tiers, 20)?.discountBps).toBe(3000);
    expect(resolveTier(tiers, 57)?.discountBps).toBe(3000);
  });
  it("doesn't depend on the order tiers are stored in", () => {
    expect(resolveTier([...tiers].reverse(), 20)?.discountBps).toBe(3000);
  });
});

describe("prices", () => {
  it("$480 at 25% off is $360, a $120 refund", () => {
    expect(poolPriceCents(48000, 1, 2500)).toBe(36000);
    expect(refundDifferenceCents(48000, 48000, 1, 2500)).toBe(12000);
  });
  it("$480 at 30% off is $336, a $144 refund", () => {
    expect(refundDifferenceCents(48000, 48000, 1, 3000)).toBe(14400);
  });
  it("scales with quantity", () => {
    expect(refundDifferenceCents(96000, 48000, 2, 2500)).toBe(24000);
  });
  it("rounds to the nearest cent", () => {
    // $99.99 at 25% off: discount $24.9975 -> $25.00, price $74.99
    expect(poolPriceCents(9999, 1, 2500)).toBe(7499);
  });
  it("doesn't refund a discount code twice", () => {
    // Paid $400 with a code; the pool price is $360, so only $40 more comes back.
    expect(refundDifferenceCents(40000, 48000, 1, 2500)).toBe(4000);
  });
  it("never goes negative (never charges more after the fact)", () => {
    expect(refundDifferenceCents(30000, 48000, 1, 2500)).toBe(0);
  });
});

describe("tier validation", () => {
  it("accepts the standard setup", () => expect(validateTiers(tiers)).toBeNull());
  it("needs a tier", () => expect(validateTiers([])).not.toBeNull());
  it("rejects a higher tier with a smaller discount", () =>
    expect(validateTiers([{ minJoiners: 10, discountBps: 2500 }, { minJoiners: 20, discountBps: 2000 }])).not.toBeNull());
  it("rejects 100% off", () => expect(validateTiers([{ minJoiners: 10, discountBps: 10000 }])).not.toBeNull());
});
