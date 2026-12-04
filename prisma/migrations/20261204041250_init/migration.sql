-- CreateEnum
CREATE TYPE "PoolStatus" AS ENUM ('SCHEDULED', 'LIVE', 'CLOSING', 'CLOSED');

-- CreateEnum
CREATE TYPE "PoolOutcome" AS ENUM ('UNLOCKED', 'FAILED');

-- CreateEnum
CREATE TYPE "FailureMode" AS ENUM ('CANCEL_AND_REFUND', 'KEEP_FULL_PRICE');

-- CreateEnum
CREATE TYPE "ReturnsPolicy" AS ENUM ('FINAL_SALE', 'EXCHANGE_ONLY');

-- CreateEnum
CREATE TYPE "CountVisibility" AS ENUM ('FROM_HALFWAY', 'ALWAYS', 'NEVER');

-- CreateEnum
CREATE TYPE "EntryStatus" AS ENUM ('JOINED', 'LEFT', 'SETTLED', 'CANCELLED', 'REJECTED');

-- CreateEnum
CREATE TYPE "ActionKind" AS ENUM ('REFUND_DIFFERENCE', 'CANCEL_AND_REFUND', 'LEAVE_REFUND');

-- CreateEnum
CREATE TYPE "ActionStatus" AS ENUM ('PENDING', 'IN_FLIGHT', 'SUCCEEDED', 'FAILED', 'NEEDS_ATTENTION');

-- CreateTable
CREATE TABLE "Session" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "isOnline" BOOLEAN NOT NULL DEFAULT false,
    "scope" TEXT,
    "expires" TIMESTAMP(3),
    "accessToken" TEXT NOT NULL,
    "userId" BIGINT,
    "firstName" TEXT,
    "lastName" TEXT,
    "email" TEXT,
    "accountOwner" BOOLEAN NOT NULL DEFAULT false,
    "locale" TEXT,
    "collaborator" BOOLEAN DEFAULT false,
    "emailVerified" BOOLEAN DEFAULT false,
    "refreshToken" TEXT,
    "refreshTokenExpires" TIMESTAMP(3),

    CONSTRAINT "Session_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Pool" (
    "id" SERIAL NOT NULL,
    "shop" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "status" "PoolStatus" NOT NULL DEFAULT 'SCHEDULED',
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "failureMode" "FailureMode" NOT NULL,
    "returnsPolicy" "ReturnsPolicy" NOT NULL,
    "countVisibility" "CountVisibility" NOT NULL DEFAULT 'FROM_HALFWAY',
    "reminderEnabled" BOOLEAN NOT NULL DEFAULT true,
    "reminderSentAt" TIMESTAMP(3),
    "outcome" "PoolOutcome",
    "finalJoinedCount" INTEGER,
    "finalDiscountBps" INTEGER,
    "closedAt" TIMESTAMP(3),
    "needsAttention" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Pool_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PoolTier" (
    "id" SERIAL NOT NULL,
    "poolId" INTEGER NOT NULL,
    "minJoiners" INTEGER NOT NULL,
    "discountBps" INTEGER NOT NULL,

    CONSTRAINT "PoolTier_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PoolVariant" (
    "id" SERIAL NOT NULL,
    "poolId" INTEGER NOT NULL,
    "productId" TEXT NOT NULL,
    "variantId" TEXT NOT NULL,

    CONSTRAINT "PoolVariant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PoolEntry" (
    "id" SERIAL NOT NULL,
    "poolId" INTEGER NOT NULL,
    "shop" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "orderName" TEXT NOT NULL,
    "lineItemId" TEXT NOT NULL,
    "variantId" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "fullUnitPriceCents" INTEGER NOT NULL,
    "paidCents" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "customerEmail" TEXT,
    "orderCreatedAt" TIMESTAMP(3) NOT NULL,
    "status" "EntryStatus" NOT NULL DEFAULT 'JOINED',
    "rejectReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PoolEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PoolAction" (
    "id" SERIAL NOT NULL,
    "poolId" INTEGER NOT NULL,
    "entryId" INTEGER NOT NULL,
    "kind" "ActionKind" NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "status" "ActionStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" TIMESTAMP(3),
    "lastError" TEXT,
    "reference" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PoolAction_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Pool_shop_status_idx" ON "Pool"("shop", "status");

-- CreateIndex
CREATE INDEX "Pool_status_endsAt_idx" ON "Pool"("status", "endsAt");

-- CreateIndex
CREATE UNIQUE INDEX "PoolTier_poolId_minJoiners_key" ON "PoolTier"("poolId", "minJoiners");

-- CreateIndex
CREATE INDEX "PoolVariant_variantId_idx" ON "PoolVariant"("variantId");

-- CreateIndex
CREATE UNIQUE INDEX "PoolVariant_poolId_variantId_key" ON "PoolVariant"("poolId", "variantId");

-- CreateIndex
CREATE INDEX "PoolEntry_poolId_status_idx" ON "PoolEntry"("poolId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "PoolEntry_orderId_lineItemId_key" ON "PoolEntry"("orderId", "lineItemId");

-- CreateIndex
CREATE UNIQUE INDEX "PoolAction_idempotencyKey_key" ON "PoolAction"("idempotencyKey");

-- CreateIndex
CREATE INDEX "PoolAction_poolId_status_idx" ON "PoolAction"("poolId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "PoolAction_entryId_kind_key" ON "PoolAction"("entryId", "kind");

-- AddForeignKey
ALTER TABLE "PoolTier" ADD CONSTRAINT "PoolTier_poolId_fkey" FOREIGN KEY ("poolId") REFERENCES "Pool"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PoolVariant" ADD CONSTRAINT "PoolVariant_poolId_fkey" FOREIGN KEY ("poolId") REFERENCES "Pool"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PoolEntry" ADD CONSTRAINT "PoolEntry_poolId_fkey" FOREIGN KEY ("poolId") REFERENCES "Pool"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PoolAction" ADD CONSTRAINT "PoolAction_poolId_fkey" FOREIGN KEY ("poolId") REFERENCES "Pool"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PoolAction" ADD CONSTRAINT "PoolAction_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "PoolEntry"("id") ON DELETE CASCADE ON UPDATE CASCADE;
