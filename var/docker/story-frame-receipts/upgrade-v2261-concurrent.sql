-- Postiz v2.26.1 upgrade, part 2 of 2: indexes on existing tables.
-- CREATE INDEX CONCURRENTLY cannot run in a transaction: apply-upgrade.cjs
-- sends each statement on its own after part 1 has committed. IF NOT EXISTS
-- lets an interrupted run resume; an INVALID leftover stops the runner.

-- CreateIndex
CREATE INDEX CONCURRENTLY IF NOT EXISTS "User_providerId_providerName_idx" ON "User"("providerId", "providerName");

-- CreateIndex
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Media_organizationId_createdAt_deletedAt_status_idx" ON "Media"("organizationId", "createdAt", "deletedAt", "status");

-- CreateIndex
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Integration_internalId_idx" ON "Integration"("internalId");

-- CreateIndex
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Post_batchId_idx" ON "Post"("batchId");

-- CreateIndex
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Post_publishDate_state_deletedAt_parentPostId_integrationId_idx" ON "Post"("publishDate", "state", "deletedAt", "parentPostId", "integrationId", "organizationId", "creationMethod");

-- CreateIndex
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Post_organizationId_publishDate_state_deletedAt_idx" ON "Post"("organizationId", "publishDate", "state", "deletedAt");

-- CreateIndex
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Post_organizationId_intervalInDays_idx" ON "Post"("organizationId", "intervalInDays");

-- CreateIndex
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Post_releaseId_idx" ON "Post"("releaseId");

-- CreateIndex
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Notifications_organizationId_createdAt_deletedAt_idx" ON "Notifications"("organizationId", "createdAt", "deletedAt");

-- CreateIndex
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Errors_createdAt_platform_idx" ON "Errors"("createdAt", "platform");
