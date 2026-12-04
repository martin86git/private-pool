// The pool engine: joins, leaving, closing and settling payments.
//
// Safety rules (see docs/decisions.md):
// - A pool's outcome is decided once, under a row lock, when it moves LIVE -> CLOSING. Re-runs reuse it.
// - Joins take the same lock, so a join can never slip in between counting and closing.
// - Each money movement is one PoolAction row, unique per (entry, kind). A worker must claim the row
//   before calling Shopify, and the same idempotency key is sent on every attempt, so a refund can
//   never happen twice even if a run crashes half-way or two runs overlap.
// - Failures are retried on the next run; after MAX_ATTEMPTS they are flagged, never dropped.

import { Prisma, type PrismaClient, type ActionKind, type PoolAction } from "@prisma/client";
import type { PaymentGateway, GatewayResult } from "./gateway";
import { refundDifferenceCents, resolveTier, validateTiers, type Tier } from "./pricing";

export const MAX_ATTEMPTS = 3;
export const MAX_POOL_DAYS = 30;
const LOCK_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

export interface EngineDeps {
  db: PrismaClient;
  gateway: PaymentGateway;
  now?: () => Date;
}

const nowOf = (deps: { now?: () => Date }) => (deps.now ? deps.now() : new Date());

export function idempotencyKey(poolId: number, entryId: number, kind: ActionKind): string {
  return `private-pool-${poolId}-entry-${entryId}-${kind.toLowerCase()}`;
}

async function lockPool(tx: Prisma.TransactionClient, poolId: number) {
  await tx.$queryRaw`SELECT id FROM "Pool" WHERE id = ${poolId} FOR UPDATE`;
  return tx.pool.findUnique({ where: { id: poolId }, include: { tiers: true, variants: true } });
}

// ---------------------------------------------------------------- creating and changing pools

export interface CreatePoolInput {
  shop: string;
  title: string;
  startsAt: Date;
  endsAt: Date;
  tiers: Tier[];
  variants: { productId: string; variantId: string }[];
  failureMode: "CANCEL_AND_REFUND" | "KEEP_FULL_PRICE";
  returnsPolicy: "FINAL_SALE" | "EXCHANGE_ONLY";
  countVisibility?: "FROM_HALFWAY" | "ALWAYS" | "NEVER";
  reminderEnabled?: boolean;
}

export type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string };

export async function createPool(deps: Pick<EngineDeps, "db" | "now">, input: CreatePoolInput): Promise<Result<{ poolId: number }>> {
  const now = nowOf(deps);
  const tierError = validateTiers(input.tiers);
  if (tierError) return { ok: false, error: tierError };
  if (input.variants.length === 0) return { ok: false, error: "Choose at least one product size." };
  if (input.endsAt <= input.startsAt) return { ok: false, error: "The pool must close after it opens." };
  if (input.endsAt <= now) return { ok: false, error: "The closing time is in the past." };
  if (input.endsAt.getTime() - input.startsAt.getTime() > MAX_POOL_DAYS * DAY_MS)
    return { ok: false, error: `Pools can run for up to ${MAX_POOL_DAYS} days.` };

  const variantIds = input.variants.map((v) => v.variantId);
  const clash = await deps.db.poolVariant.findFirst({
    where: {
      variantId: { in: variantIds },
      pool: {
        shop: input.shop,
        status: { in: ["SCHEDULED", "LIVE"] },
        startsAt: { lt: input.endsAt },
        endsAt: { gt: input.startsAt },
      },
    },
    include: { pool: true },
  });
  if (clash) return { ok: false, error: `A size you chose is already in ${clash.pool.title} at the same time.` };

  const pool = await deps.db.pool.create({
    data: {
      shop: input.shop,
      title: input.title,
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      status: input.startsAt <= now ? "LIVE" : "SCHEDULED",
      failureMode: input.failureMode,
      returnsPolicy: input.returnsPolicy,
      countVisibility: input.countVisibility ?? "FROM_HALFWAY",
      reminderEnabled: input.reminderEnabled ?? true,
      tiers: { create: input.tiers },
      variants: { create: input.variants },
    },
  });
  return { ok: true, poolId: pool.id };
}

/** Opens scheduled pools whose start time has passed. */
export async function openDuePools(deps: Pick<EngineDeps, "db" | "now">): Promise<number> {
  const { count } = await deps.db.pool.updateMany({
    where: { status: "SCHEDULED", startsAt: { lte: nowOf(deps) } },
    data: { status: "LIVE" },
  });
  return count;
}

export async function extendPool(deps: Pick<EngineDeps, "db" | "now">, poolId: number, newEndsAt: Date): Promise<Result> {
  const now = nowOf(deps);
  return deps.db.$transaction(async (tx) => {
    const pool = await lockPool(tx, poolId);
    if (!pool) return { ok: false, error: "Pool not found." };
    if (pool.status !== "LIVE" && pool.status !== "SCHEDULED") return { ok: false, error: "Only open or scheduled pools can be extended." };
    if (newEndsAt <= pool.endsAt || newEndsAt <= now) return { ok: false, error: "The new closing time must be later than the current one." };
    if (newEndsAt.getTime() - pool.startsAt.getTime() > MAX_POOL_DAYS * DAY_MS)
      return { ok: false, error: `Pools can run for up to ${MAX_POOL_DAYS} days.` };
    await tx.pool.update({ where: { id: poolId }, data: { endsAt: newEndsAt } });
    return { ok: true };
  });
}

// ---------------------------------------------------------------- joining and leaving

export interface JoinInput {
  shop: string;
  poolId: number;
  orderId: string;
  orderName: string;
  lineItemId: string;
  variantId: string;
  quantity: number;
  fullUnitPriceCents: number;
  paidCents: number;
  currency: string;
  customerEmail: string | null;
  orderCreatedAt: Date;
}

export type JoinResult =
  | { result: "joined"; entryId: number }
  | { result: "duplicate"; entryId: number }
  | { result: "rejected"; entryId: number; reason: string };

/**
 * Records a paid pool order line. Called from the orders/paid webhook, which Shopify may deliver
 * more than once: a repeat delivery is recognised and changes nothing.
 */
export async function recordJoin(deps: Pick<EngineDeps, "db">, input: JoinInput): Promise<JoinResult> {
  const existing = await deps.db.poolEntry.findUnique({
    where: { orderId_lineItemId: { orderId: input.orderId, lineItemId: input.lineItemId } },
  });
  if (existing) return { result: "duplicate", entryId: existing.id };

  try {
    return await deps.db.$transaction(async (tx) => {
      const pool = await lockPool(tx, input.poolId);
      let reason: string | null = null;
      if (!pool || pool.shop !== input.shop) reason = "Pool not found.";
      else if (!pool.variants.some((v) => v.variantId === input.variantId)) reason = "This size isn't part of the pool.";
      else if (pool.status === "SCHEDULED" || input.orderCreatedAt < pool.startsAt) reason = "The pool hadn't opened yet.";
      else if (pool.status !== "LIVE" || input.orderCreatedAt > pool.endsAt) reason = "The pool had already closed.";

      const entry = await tx.poolEntry.create({
        data: {
          poolId: input.poolId,
          shop: input.shop,
          orderId: input.orderId,
          orderName: input.orderName,
          lineItemId: input.lineItemId,
          variantId: input.variantId,
          quantity: input.quantity,
          fullUnitPriceCents: input.fullUnitPriceCents,
          paidCents: input.paidCents,
          currency: input.currency,
          customerEmail: input.customerEmail,
          orderCreatedAt: input.orderCreatedAt,
          status: reason ? "REJECTED" : "JOINED",
          rejectReason: reason,
        },
      });
      if (reason && pool) await tx.pool.update({ where: { id: pool.id }, data: { needsAttention: true } });
      return reason
        ? { result: "rejected" as const, entryId: entry.id, reason }
        : { result: "joined" as const, entryId: entry.id };
    });
  } catch (e) {
    // Two deliveries of the same webhook raced; the other one recorded it.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      const entry = await deps.db.poolEntry.findUniqueOrThrow({
        where: { orderId_lineItemId: { orderId: input.orderId, lineItemId: input.lineItemId } },
      });
      return { result: "duplicate", entryId: entry.id };
    }
    throw e;
  }
}

/** Joiners counted towards the pool: paid pool orders that haven't left. Never cart adds. */
export function joinedCount(db: PrismaClient | Prisma.TransactionClient, poolId: number): Promise<number> {
  return db.poolEntry.count({ where: { poolId, status: "JOINED" } });
}

/** A shopper leaves before the pool closes: full refund, stock released, no longer counted. */
export async function leavePool(deps: EngineDeps, entryId: number): Promise<Result> {
  const prepared = await deps.db.$transaction(async (tx) => {
    const entry = await tx.poolEntry.findUnique({ where: { id: entryId } });
    if (!entry) return { ok: false as const, error: "Order not found in any pool." };
    const pool = await lockPool(tx, entry.poolId);
    const fresh = await tx.poolEntry.findUniqueOrThrow({ where: { id: entryId } });
    if (!pool || pool.status !== "LIVE") return { ok: false as const, error: "The pool has closed, so it can't be left now." };
    if (fresh.status !== "JOINED") return { ok: false as const, error: "This order has already left the pool." };
    await tx.poolEntry.update({ where: { id: entryId }, data: { status: "LEFT" } });
    await tx.poolAction.create({
      data: {
        poolId: pool.id,
        entryId,
        kind: "LEAVE_REFUND",
        amountCents: fresh.paidCents,
        currency: fresh.currency,
        idempotencyKey: idempotencyKey(pool.id, entryId, "LEAVE_REFUND"),
      },
    });
    return { ok: true as const, poolId: pool.id };
  });
  if (!prepared.ok) return prepared;
  // Refund now. If Shopify fails, the action stays in the log and the next job run retries it.
  await settleActions(deps, prepared.poolId);
  return { ok: true };
}

// ---------------------------------------------------------------- closing

export interface CloseSummary {
  poolId: number;
  outcome: "UNLOCKED" | "FAILED" | null;
  status: string;
  succeeded: number;
  failed: number;
  needsAttention: number;
}

/**
 * Closes a pool and settles every order. Safe to call any number of times, including at the same time.
 * `early` lets the merchant close before the end time.
 */
export async function closePool(deps: EngineDeps, poolId: number, opts: { early?: boolean } = {}): Promise<CloseSummary> {
  const now = nowOf(deps);

  // 1. Decide the outcome once, under the pool lock.
  await deps.db.$transaction(async (tx) => {
    const pool = await lockPool(tx, poolId);
    if (!pool || pool.status !== "LIVE") return;
    if (!opts.early && pool.endsAt > now) return;
    const count = await joinedCount(tx, poolId);
    const tier = resolveTier(pool.tiers, count);
    await tx.pool.update({
      where: { id: poolId },
      data: {
        status: "CLOSING",
        outcome: tier ? "UNLOCKED" : "FAILED",
        finalJoinedCount: count,
        finalDiscountBps: tier?.discountBps ?? null,
        closedAt: now,
        endsAt: opts.early && pool.endsAt > now ? now : pool.endsAt,
      },
    });
  });

  // 2. Plan one action per joined order (skipped if it already exists), using the frozen outcome.
  const pool = await deps.db.pool.findUniqueOrThrow({ where: { id: poolId } });
  if (pool.status === "CLOSING") {
    const entries = await deps.db.poolEntry.findMany({ where: { poolId, status: "JOINED" } });
    const actions: Prisma.PoolActionCreateManyInput[] = [];
    const settleNow: number[] = [];
    for (const entry of entries) {
      if (pool.outcome === "UNLOCKED") {
        const amount = refundDifferenceCents(entry.paidCents, entry.fullUnitPriceCents, entry.quantity, pool.finalDiscountBps!);
        if (amount === 0) settleNow.push(entry.id);
        else actions.push(planned(pool.id, entry, "REFUND_DIFFERENCE", amount));
      } else if (pool.failureMode === "CANCEL_AND_REFUND") {
        actions.push(planned(pool.id, entry, "CANCEL_AND_REFUND", entry.paidCents));
      } else {
        settleNow.push(entry.id); // keep at full price: already paid, nothing to move
      }
    }
    if (actions.length) await deps.db.poolAction.createMany({ data: actions, skipDuplicates: true });
    if (settleNow.length)
      await deps.db.poolEntry.updateMany({ where: { id: { in: settleNow }, status: "JOINED" }, data: { status: "SETTLED" } });
  }

  // 3. Move the money.
  const result = await settleActions(deps, poolId);

  // 4. Closed once nothing is waiting. Flagged actions don't hold the pool open; needsAttention shows them.
  if (pool.status === "CLOSING") {
    const waiting = await deps.db.poolAction.count({
      where: { poolId, status: { in: ["PENDING", "IN_FLIGHT", "FAILED"] } },
    });
    // Joined orders with no action yet. (A flagged order still has its action, so it doesn't hold the pool open.)
    const unplanned = await deps.db.poolEntry.count({ where: { poolId, status: "JOINED", actions: { none: {} } } });
    if (waiting === 0 && unplanned === 0)
      await deps.db.pool.updateMany({ where: { id: poolId, status: "CLOSING" }, data: { status: "CLOSED" } });
  }

  const final = await deps.db.pool.findUniqueOrThrow({ where: { id: poolId } });
  return { poolId, outcome: final.outcome, status: final.status, ...result };
}

function planned(
  poolId: number,
  entry: { id: number; currency: string },
  kind: ActionKind,
  amountCents: number,
): Prisma.PoolActionCreateManyInput {
  return { poolId, entryId: entry.id, kind, amountCents, currency: entry.currency, idempotencyKey: idempotencyKey(poolId, entry.id, kind) };
}

/** Runs every unfinished payment action for a pool. Each is claimed first, so overlapping runs can't both act. */
export async function settleActions(deps: EngineDeps, poolId: number) {
  const now = nowOf(deps);
  const tally = { succeeded: 0, failed: 0, needsAttention: 0 };
  const candidates = await deps.db.poolAction.findMany({
    where: {
      poolId,
      OR: [{ status: { in: ["PENDING", "FAILED"] } }, { status: "IN_FLIGHT", lockedUntil: { lt: now } }],
    },
    orderBy: { id: "asc" },
  });

  for (const action of candidates) {
    const claimed = await deps.db.poolAction.updateMany({
      where: {
        id: action.id,
        OR: [{ status: { in: ["PENDING", "FAILED"] } }, { status: "IN_FLIGHT", lockedUntil: { lt: now } }],
      },
      data: { status: "IN_FLIGHT", lockedUntil: new Date(now.getTime() + LOCK_MS), attempts: { increment: 1 } },
    });
    if (claimed.count === 0) continue; // another run has it

    const outcome = await runAction(deps, action);
    const attempts = action.attempts + 1;

    if (outcome.ok) {
      tally.succeeded++;
      await deps.db.$transaction([
        deps.db.poolAction.update({
          where: { id: action.id },
          data: { status: "SUCCEEDED", reference: outcome.reference, lockedUntil: null, lastError: null },
        }),
        deps.db.poolEntry.updateMany({
          where: { id: action.entryId, status: "JOINED" },
          data: { status: action.kind === "CANCEL_AND_REFUND" ? "CANCELLED" : "SETTLED" },
        }),
      ]);
    } else if (!outcome.retryable || attempts >= MAX_ATTEMPTS) {
      tally.needsAttention++;
      await deps.db.$transaction([
        deps.db.poolAction.update({
          where: { id: action.id },
          data: { status: "NEEDS_ATTENTION", lastError: outcome.error, lockedUntil: null },
        }),
        deps.db.pool.update({ where: { id: poolId }, data: { needsAttention: true } }),
      ]);
    } else {
      tally.failed++;
      await deps.db.poolAction.update({
        where: { id: action.id },
        data: { status: "FAILED", lastError: outcome.error, lockedUntil: null },
      });
    }
  }
  return tally;
}

async function runAction(deps: EngineDeps, action: PoolAction): Promise<GatewayResult> {
  const entry = await deps.db.poolEntry.findUniqueOrThrow({ where: { id: action.entryId } });
  const pool = await deps.db.pool.findUniqueOrThrow({ where: { id: action.poolId } });
  const pct = pool.finalDiscountBps != null ? `${pool.finalDiscountBps / 100}%` : "";
  try {
    switch (action.kind) {
      case "REFUND_DIFFERENCE":
        return await deps.gateway.refundDifference({
          shop: entry.shop,
          orderId: entry.orderId,
          lineItemId: entry.lineItemId,
          quantity: entry.quantity,
          amountCents: action.amountCents,
          currency: action.currency,
          idempotencyKey: action.idempotencyKey,
          note: `Private Pool #${pool.id} unlocked at ${pct} off (${pool.finalJoinedCount} joined). Refund of the difference.`,
        });
      case "CANCEL_AND_REFUND":
        return await deps.gateway.cancelAndRefund({
          shop: entry.shop,
          orderId: entry.orderId,
          amountCents: action.amountCents,
          currency: action.currency,
          idempotencyKey: action.idempotencyKey,
          note: `Private Pool #${pool.id} didn't fill (${pool.finalJoinedCount} joined). Cancelled and refunded in full, as agreed.`,
        });
      case "LEAVE_REFUND":
        return await deps.gateway.cancelAndRefund({
          shop: entry.shop,
          orderId: entry.orderId,
          amountCents: action.amountCents,
          currency: action.currency,
          idempotencyKey: action.idempotencyKey,
          note: `Shopper left Private Pool #${pool.id} before it closed. Cancelled and refunded in full.`,
        });
    }
  } catch (e) {
    // Network error, timeout, etc. We don't know if Shopify acted, so retry with the same key.
    return { ok: false, retryable: true, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * The scheduled job. Opens due pools, closes pools whose time is up, and retries anything that failed.
 * Running it twice, or twice at once, is harmless.
 */
export async function runScheduledJob(deps: EngineDeps) {
  const now = nowOf(deps);
  const opened = await openDuePools(deps);
  const due = await deps.db.pool.findMany({
    where: { OR: [{ status: "LIVE", endsAt: { lte: now } }, { status: "CLOSING" }] },
    select: { id: true },
  });
  const closed: CloseSummary[] = [];
  for (const { id } of due) closed.push(await closePool(deps, id));

  // Leave refunds that failed while their pool is still open.
  const retryLive = await deps.db.poolAction.findMany({
    where: { status: { in: ["PENDING", "FAILED"] }, pool: { status: "LIVE" } },
    distinct: ["poolId"],
    select: { poolId: true },
  });
  for (const { poolId } of retryLive) await settleActions(deps, poolId);

  return { opened, closed };
}
