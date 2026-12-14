-- Postiz v2.26.1 upgrade, part 1 of 2 (one transaction; apply-upgrade.cjs).
-- Generated with prisma@6.5.0 migrate diff from the fork/main schema.prisma
-- (= v2.25 plan target + StoryFrameReceipt + Integration.customName) to the
-- v2.26.1 port's schema.prisma. No table or column is dropped, no data moves.

-- CreateEnum
CREATE TYPE "AutomationRunStatus" AS ENUM ('QUEUED', 'SENT', 'SKIPPED', 'FAILED');

-- DropIndex
DROP INDEX "Media_name_idx";

-- DropIndex
DROP INDEX "Media_organizationId_idx";

-- DropIndex
DROP INDEX "Media_type_idx";

-- DropIndex
DROP INDEX "Post_deletedAt_idx";

-- DropIndex
DROP INDEX "Post_approvedSubmitForOrder_idx";

-- DropIndex
DROP INDEX "Post_creationMethod_idx";

-- DropIndex
DROP INDEX "Post_updatedAt_idx";

-- DropIndex
DROP INDEX "Post_releaseURL_idx";

-- DropIndex
DROP INDEX "Notifications_deletedAt_idx";

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "timezoneName" TEXT;

-- AlterTable
ALTER TABLE "Integration" ADD COLUMN     "scopes" TEXT;

-- AlterTable
ALTER TABLE "Post" ADD COLUMN     "automationId" TEXT,
ADD COLUMN     "batchId" TEXT;

-- CreateTable
CREATE TABLE "Automation" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "data" TEXT NOT NULL,
    "channels" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "activated" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "Automation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AutomationRun" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "automationId" TEXT NOT NULL,
    "integrationId" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "postId" TEXT,
    "releaseId" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "senderId" TEXT NOT NULL,
    "senderName" TEXT,
    "text" TEXT NOT NULL,
    "status" "AutomationRunStatus" NOT NULL DEFAULT 'QUEUED',
    "reason" TEXT,
    "replyId" TEXT,
    "messageId" TEXT,
    "recipientId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AutomationRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AutomationOptOut" (
    "id" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "senderId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AutomationOptOut_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Automation_organizationId_idx" ON "Automation"("organizationId");

-- CreateIndex
CREATE INDEX "Automation_deletedAt_idx" ON "Automation"("deletedAt");

-- CreateIndex
CREATE INDEX "AutomationRun_organizationId_status_createdAt_idx" ON "AutomationRun"("organizationId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "AutomationRun_organizationId_senderId_createdAt_idx" ON "AutomationRun"("organizationId", "senderId", "createdAt");

-- CreateIndex
CREATE INDEX "AutomationRun_integrationId_status_createdAt_idx" ON "AutomationRun"("integrationId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "AutomationRun_automationId_senderId_createdAt_idx" ON "AutomationRun"("automationId", "senderId", "createdAt");

-- CreateIndex
CREATE INDEX "AutomationRun_platform_accountId_senderId_idx" ON "AutomationRun"("platform", "accountId", "senderId");

-- CreateIndex
CREATE INDEX "AutomationRun_platform_accountId_recipientId_idx" ON "AutomationRun"("platform", "accountId", "recipientId");

-- CreateIndex
CREATE INDEX "AutomationRun_postId_idx" ON "AutomationRun"("postId");

-- CreateIndex
CREATE INDEX "AutomationRun_createdAt_idx" ON "AutomationRun"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "AutomationRun_integrationId_eventId_key" ON "AutomationRun"("integrationId", "eventId");

-- CreateIndex
CREATE UNIQUE INDEX "AutomationRun_automationId_releaseId_senderId_key" ON "AutomationRun"("automationId", "releaseId", "senderId");

-- CreateIndex
CREATE UNIQUE INDEX "AutomationOptOut_platform_accountId_senderId_key" ON "AutomationOptOut"("platform", "accountId", "senderId");

-- AddForeignKey
ALTER TABLE "Automation" ADD CONSTRAINT "Automation_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AutomationRun" ADD CONSTRAINT "AutomationRun_automationId_fkey" FOREIGN KEY ("automationId") REFERENCES "Automation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AutomationRun" ADD CONSTRAINT "AutomationRun_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
