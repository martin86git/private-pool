// The testing checklist from the brief, against a real Postgres database.
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  closePool,
  createPool,
  extendPool,
  joinedCount,
  leavePool,
  MAX_ATTEMPTS,
  recordJoin,
  runScheduledJob,
  type CreatePoolInput,
} from "../engine.server";
import { FakeGateway } from "./fake-gateway";

const db = new PrismaClient();
const SHOP = "private-pool-dev.myshopify.com";
const OPENS = new Date("2026-12-03T09:00:00Z");
const CLOSES = new Date("2026-12-17T23:59:00Z");
const AFTER_CLOSE = new Date("2026-12-18T00:05:00Z");

let clock: Date;
let gateway: FakeGateway;
const deps = () => ({ db, gateway, now: () => clock });

beforeEach(async () => {
  await db.$executeRawUnsafe('TRUNCATE "Pool", "PoolTier", "PoolVariant", "PoolEntry", "PoolAction" RESTART IDENTITY CASCADE');
  clock = new Date("2026-12-04T10:00:00Z");
  gateway = new FakeGateway();
});
afterAll(() => db.$disconnect());

async function makePool(overrides: Partial<CreatePoolInput> = {}) {
  const res = await createPool(deps(), {
    shop: SHOP,
    title: "Pool #1",
    startsAt: OPENS,
    endsAt: CLOSES,
    tiers: [
      { minJoiners: 10, discountBps: 2500 },
      { minJoiners: 20, discountBps: 3000 },
    ],
    variants: [
      { productId: "gid://shopify/Product/1", variantId: "gid://shopify/ProductVariant/S" },
      { productId: "gid://shopify/Product/1", variantId: "gid://shopify/ProductVariant/M" },
    ],
    failureMode: "CANCEL_AND_REFUND",
    returnsPolicy: "FINAL_SALE",
    ...overrides,
  });
  if (!res.ok) throw new Error(res.error);
  return res.poolId;
}

let orderSeq = 1000;
async function join(poolId: number, n = 1, extra: Partial<Parameters<typeof recordJoin>[1]> = {}) {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const orderId = `gid://shopify/Order/${++orderSeq}`;
    const res = await recordJoin(deps(), {
      shop: SHOP,
      poolId,
      orderId,
      orderName: `#${orderSeq}`,
      lineItemId: `gid://shopify/LineItem/${orderSeq}`,
      variantId: "gid://shopify/ProductVariant/S",
      quantity: 1,
      fullUnitPriceCents: 48000,
      paidCents: 48000,
      currency: "USD",
      customerEmail: `shopper${orderSeq}@example.com`,
      orderCreatedAt: clock,
      ...extra,
    });
    expect(res.result).toBe("joined");
    ids.push(orderId);
  }
  return ids;
}

const actionsFor = (poolId: number) => db.poolAction.findMany({ where: { poolId }, orderBy: { id: "asc" } });

describe("1. pool fills within the window", () => {
  it("every joiner pays the discounted price", async () => {
    const poolId = await makePool();
    const orders = await join(poolId, 10);
    clock = AFTER_CLOSE;
    const summary = await runScheduledJob(deps());

    expect(summary.closed[0]).toMatchObject({ outcome: "UNLOCKED", status: "CLOSED", succeeded: 10 });
    expect(gateway.refunds).toHaveLength(10);
    expect(gateway.refunds.every((r) => r.kind === "difference" && r.amountCents === 12000)).toBe(true);
    expect(new Set(gateway.refunds.map((r) => r.orderId))).toEqual(new Set(orders));
    const pool = await db.pool.findUniqueOrThrow({ where: { id: poolId } });
    expect(pool).toMatchObject({ finalJoinedCount: 10, finalDiscountBps: 2500, needsAttention: false });
    expect(await db.poolEntry.count({ where: { poolId, status: "SETTLED" } })).toBe(10);
  });

  it("logs every payment action against its order", async () => {
    const poolId = await makePool();
    await join(poolId, 10);
    clock = AFTER_CLOSE;
    await runScheduledJob(deps());
    const actions = await actionsFor(poolId);
    expect(actions).toHaveLength(10);
    for (const a of actions) {
      expect(a).toMatchObject({ kind: "REFUND_DIFFERENCE", status: "SUCCEEDED", attempts: 1, amountCents: 12000 });
      expect(a.reference).toMatch(/^refund-/);
      expect(a.idempotencyKey).toBe(`private-pool-${poolId}-entry-${a.entryId}-refund_difference`);
    }
  });

  it("doesn't close before the end time", async () => {
    const poolId = await makePool();
    await join(poolId, 10);
    await runScheduledJob(deps());
    expect((await db.pool.findUniqueOrThrow({ where: { id: poolId } })).status).toBe("LIVE");
    expect(gateway.calls).toHaveLength(0);
  });
});

describe("2. pool fails", () => {
  it("cancel mode: every order is cancelled and refunded in full", async () => {
    const poolId = await makePool({ failureMode: "CANCEL_AND_REFUND" });
    await join(poolId, 7);
    clock = AFTER_CLOSE;
    const summary = await runScheduledJob(deps());
    expect(summary.closed[0]).toMatchObject({ outcome: "FAILED", status: "CLOSED" });
    expect(gateway.refunds).toHaveLength(7);
    expect(gateway.refunds.every((r) => r.kind === "cancel" && r.amountCents === 48000)).toBe(true);
    expect(await db.poolEntry.count({ where: { poolId, status: "CANCELLED" } })).toBe(7);
  });

  it("full-price mode: no money moves and orders are settled", async () => {
    const poolId = await makePool({ failureMode: "KEEP_FULL_PRICE" });
    await join(poolId, 7);
    clock = AFTER_CLOSE;
    const summary = await runScheduledJob(deps());
    expect(summary.closed[0]).toMatchObject({ outcome: "FAILED", status: "CLOSED" });
    expect(gateway.calls).toHaveLength(0);
    expect(await db.poolEntry.count({ where: { poolId, status: "SETTLED" } })).toBe(7);
  });

  it("a pool nobody joined closes cleanly", async () => {
    const poolId = await makePool();
    clock = AFTER_CLOSE;
    const summary = await runScheduledJob(deps());
    expect(summary.closed[0]).toMatchObject({ outcome: "FAILED", status: "CLOSED" });
    expect(gateway.calls).toHaveLength(0);
  });
});

describe("3. oversubscription", () => {
  it("everyone, including the earliest joiners, gets the highest tier reached", async () => {
    const poolId = await makePool();
    await join(poolId, 23);
    clock = AFTER_CLOSE;
    await runScheduledJob(deps());
    expect(gateway.refunds).toHaveLength(23);
    expect(gateway.refunds.every((r) => r.amountCents === 14400)).toBe(true); // $480 -> $336
    expect((await db.pool.findUniqueOrThrow({ where: { id: poolId } })).finalDiscountBps).toBe(3000);
  });

  it("19 joiners stays on the first tier", async () => {
    const poolId = await makePool();
    await join(poolId, 19);
    clock = AFTER_CLOSE;
    await runScheduledJob(deps());
    expect(gateway.refunds.every((r) => r.amountCents === 12000)).toBe(true);
  });
});

describe("4. a customer leaves before the pool closes", () => {
  it("is refunded in full and no longer counted", async () => {
    const poolId = await makePool();
    await join(poolId, 10);
    const entry = await db.poolEntry.findFirstOrThrow({ where: { poolId } });
    const res = await leavePool(deps(), entry.id);
    expect(res.ok).toBe(true);
    expect(gateway.refunds).toEqual([expect.objectContaining({ kind: "cancel", amountCents: 48000, orderId: entry.orderId })]);
    expect(await joinedCount(db, poolId)).toBe(9);

    // Now 9 joined: the pool fails, and the leaver isn't refunded a second time.
    clock = AFTER_CLOSE;
    await runScheduledJob(deps());
    expect(gateway.refunds).toHaveLength(10); // 1 leave + 9 cancellations
    expect(gateway.refunds.filter((r) => r.orderId === entry.orderId)).toHaveLength(1);
    expect((await db.poolEntry.findUniqueOrThrow({ where: { id: entry.id } })).status).toBe("LEFT");
  });

  it("can't leave twice", async () => {
    const poolId = await makePool();
    await join(poolId, 1);
    const entry = await db.poolEntry.findFirstOrThrow({ where: { poolId } });
    await leavePool(deps(), entry.id);
    expect(await leavePool(deps(), entry.id)).toMatchObject({ ok: false });
    expect(gateway.refunds).toHaveLength(1);
  });

  it("can't leave once the pool has closed", async () => {
    const poolId = await makePool();
    await join(poolId, 10);
    clock = AFTER_CLOSE;
    await runScheduledJob(deps());
    const entry = await db.poolEntry.findFirstOrThrow({ where: { poolId } });
    expect(await leavePool(deps(), entry.id)).toMatchObject({ ok: false });
    expect(gateway.refunds).toHaveLength(10);
  });

  it("a failed leave refund is retried by the job, not lost", async () => {
    const poolId = await makePool();
    const [orderId] = await join(poolId, 1);
    gateway.failFor(orderId, 1);
    const entry = await db.poolEntry.findFirstOrThrow({ where: { poolId } });
    await leavePool(deps(), entry.id);
    expect(gateway.refunds).toHaveLength(0);
    await runScheduledJob(deps()); // pool still open
    expect(gateway.refunds).toHaveLength(1);
  });
});

describe("5. joins and stock", () => {
  it("counts paid orders only once, even if Shopify sends the webhook twice", async () => {
    const poolId = await makePool();
    const input = {
      shop: SHOP, poolId, orderId: "gid://shopify/Order/1", orderName: "#1", lineItemId: "gid://shopify/LineItem/1",
      variantId: "gid://shopify/ProductVariant/S", quantity: 1, fullUnitPriceCents: 48000, paidCents: 48000,
      currency: "USD", customerEmail: null, orderCreatedAt: clock,
    };
    const results = await Promise.all([recordJoin(deps(), input), recordJoin(deps(), input), recordJoin(deps(), input)]);
    expect(results.filter((r) => r.result === "joined")).toHaveLength(1);
    expect(await joinedCount(db, poolId)).toBe(1);
  });

  it("rejects a size that isn't in the pool, and flags it", async () => {
    const poolId = await makePool();
    const res = await recordJoin(deps(), {
      shop: SHOP, poolId, orderId: "gid://shopify/Order/2", orderName: "#2", lineItemId: "gid://shopify/LineItem/2",
      variantId: "gid://shopify/ProductVariant/XL", quantity: 1, fullUnitPriceCents: 48000, paidCents: 48000,
      currency: "USD", customerEmail: null, orderCreatedAt: clock,
    });
    expect(res.result).toBe("rejected");
    expect(await joinedCount(db, poolId)).toBe(0);
    expect((await db.pool.findUniqueOrThrow({ where: { id: poolId } })).needsAttention).toBe(true);
  });

  it("rejects an order placed after the pool closed", async () => {
    const poolId = await makePool();
    clock = AFTER_CLOSE;
    await runScheduledJob(deps());
    const res = await recordJoin(deps(), {
      shop: SHOP, poolId, orderId: "gid://shopify/Order/3", orderName: "#3", lineItemId: "gid://shopify/LineItem/3",
      variantId: "gid://shopify/ProductVariant/S", quantity: 1, fullUnitPriceCents: 48000, paidCents: 48000,
      currency: "USD", customerEmail: null, orderCreatedAt: clock,
    });
    expect(res).toMatchObject({ result: "rejected", reason: "The pool had already closed." });
  });

  it("won't put the same size in two overlapping pools", async () => {
    await makePool();
    const res = await createPool(deps(), {
      shop: SHOP, title: "Pool #2", startsAt: OPENS, endsAt: CLOSES,
      tiers: [{ minJoiners: 5, discountBps: 2000 }],
      variants: [{ productId: "gid://shopify/Product/1", variantId: "gid://shopify/ProductVariant/M" }],
      failureMode: "CANCEL_AND_REFUND", returnsPolicy: "FINAL_SALE",
    });
    expect(res.ok).toBe(false);
  });
});

describe("6. a failed payment at close", () => {
  it("is retried on the next run and succeeds", async () => {
    const poolId = await makePool();
    const orders = await join(poolId, 10);
    gateway.failFor(orders[3], 1);
    clock = AFTER_CLOSE;
    const first = await runScheduledJob(deps());
    expect(first.closed[0]).toMatchObject({ status: "CLOSING", succeeded: 9, failed: 1 });

    clock = new Date(AFTER_CLOSE.getTime() + 15 * 60_000);
    const second = await runScheduledJob(deps());
    expect(second.closed[0]).toMatchObject({ status: "CLOSED", succeeded: 1, failed: 0 });
    expect(gateway.refunds).toHaveLength(10);
  });

  it(`is flagged for a person after ${MAX_ATTEMPTS} attempts, never silently dropped`, async () => {
    const poolId = await makePool();
    const orders = await join(poolId, 10);
    gateway.failFor(orders[0], 99);
    clock = AFTER_CLOSE;
    for (let i = 0; i < MAX_ATTEMPTS + 2; i++) {
      await runScheduledJob(deps());
      clock = new Date(clock.getTime() + 15 * 60_000);
    }
    const stuck = await db.poolAction.findFirstOrThrow({ where: { poolId, entry: { orderId: orders[0] } } });
    expect(stuck).toMatchObject({ status: "NEEDS_ATTENTION", attempts: MAX_ATTEMPTS });
    expect(stuck.lastError).toContain("declined");
    const pool = await db.pool.findUniqueOrThrow({ where: { id: poolId } });
    expect(pool).toMatchObject({ status: "CLOSED", needsAttention: true });
    expect(gateway.calls.filter((k) => k === stuck.idempotencyKey)).toHaveLength(MAX_ATTEMPTS);
  });

  it("a non-retryable error is flagged straight away", async () => {
    const poolId = await makePool();
    const orders = await join(poolId, 10);
    gateway.failFor(orders[0], 1, false);
    clock = AFTER_CLOSE;
    await runScheduledJob(deps());
    const action = await db.poolAction.findFirstOrThrow({ where: { poolId, entry: { orderId: orders[0] } } });
    expect(action).toMatchObject({ status: "NEEDS_ATTENTION", attempts: 1 });
  });

  it("a lost response after Shopify succeeded doesn't refund twice", async () => {
    const poolId = await makePool();
    const orders = await join(poolId, 10);
    gateway.loseResponseOnce(orders[5]);
    clock = AFTER_CLOSE;
    await runScheduledJob(deps());
    clock = new Date(AFTER_CLOSE.getTime() + 15 * 60_000);
    await runScheduledJob(deps());
    expect(gateway.refunds.filter((r) => r.orderId === orders[5])).toHaveLength(1);
    expect((await db.pool.findUniqueOrThrow({ where: { id: poolId } })).status).toBe("CLOSED");
  });

  it("a run that crashed mid-refund is picked up after its lock expires, with the same key", async () => {
    const poolId = await makePool();
    await join(poolId, 10);
    clock = AFTER_CLOSE;
    await runScheduledJob(deps());
    // Simulate a crash: one action left IN_FLIGHT with an expired lock.
    const a = (await actionsFor(poolId))[0];
    await db.poolAction.update({ where: { id: a.id }, data: { status: "IN_FLIGHT", lockedUntil: AFTER_CLOSE } });
    await db.pool.update({ where: { id: poolId }, data: { status: "CLOSING" } });
    clock = new Date(AFTER_CLOSE.getTime() + 10 * 60_000);
    await runScheduledJob(deps());
    expect(gateway.refunds).toHaveLength(10); // the retry reused the key: no new refund
    expect((await db.poolAction.findUniqueOrThrow({ where: { id: a.id } })).status).toBe("SUCCEEDED");
  });
});

describe("7. the closing job runs twice", () => {
  it("one after the other: nothing is charged or refunded twice", async () => {
    const poolId = await makePool();
    await join(poolId, 12);
    clock = AFTER_CLOSE;
    await runScheduledJob(deps());
    await runScheduledJob(deps());
    await closePool(deps(), poolId);
    expect(gateway.refunds).toHaveLength(12);
    expect(gateway.calls).toHaveLength(12);
  });

  it("at the same time: each order is refunded exactly once", async () => {
    const poolId = await makePool();
    await join(poolId, 12);
    clock = AFTER_CLOSE;
    gateway.delayMs = 20; // widen the window for a race
    await Promise.all([runScheduledJob(deps()), runScheduledJob(deps()), runScheduledJob(deps())]);
    expect(gateway.refunds).toHaveLength(12);
    expect(gateway.calls).toHaveLength(12); // no second call even reached the gateway
    expect(new Set(gateway.refunds.map((r) => r.orderId)).size).toBe(12);
  });

  it("a join racing the close is either counted or rejected, never lost", async () => {
    const poolId = await makePool();
    await join(poolId, 9);
    clock = AFTER_CLOSE;
    const [, late] = await Promise.all([
      closePool(deps(), poolId),
      recordJoin(deps(), {
        shop: SHOP, poolId, orderId: "gid://shopify/Order/9999", orderName: "#9999", lineItemId: "gid://shopify/LineItem/9999",
        variantId: "gid://shopify/ProductVariant/S", quantity: 1, fullUnitPriceCents: 48000, paidCents: 48000,
        currency: "USD", customerEmail: null, orderCreatedAt: new Date("2026-12-17T23:58:00Z"),
      }),
    ]);
    const pool = await db.pool.findUniqueOrThrow({ where: { id: poolId } });
    if (late.result === "joined") {
      expect(pool.finalJoinedCount).toBe(10); // got in before the count
    } else {
      expect(pool.finalJoinedCount).toBe(9);
      expect(pool.needsAttention).toBe(true); // shown to the merchant to sort out
    }
  });
});

describe("close early and extend", () => {
  it("closing early settles straight away", async () => {
    const poolId = await makePool();
    await join(poolId, 10);
    const summary = await closePool(deps(), poolId, { early: true });
    expect(summary).toMatchObject({ outcome: "UNLOCKED", status: "CLOSED" });
    expect((await db.pool.findUniqueOrThrow({ where: { id: poolId } })).endsAt).toEqual(clock);
  });

  it("extending moves the close time, within 30 days", async () => {
    const poolId = await makePool();
    expect(await extendPool(deps(), poolId, new Date("2026-12-24T23:59:00Z"))).toEqual({ ok: true });
    expect(await extendPool(deps(), poolId, new Date("2027-01-10T00:00:00Z"))).toMatchObject({ ok: false });
    clock = AFTER_CLOSE;
    await runScheduledJob(deps());
    expect((await db.pool.findUniqueOrThrow({ where: { id: poolId } })).status).toBe("LIVE");
  });
});
