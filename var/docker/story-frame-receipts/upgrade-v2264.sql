-- Postiz v2.26.4 upgrade (one transaction; apply-upgrade.cjs).
-- Generated with prisma migrate diff from the v2.26.1 port's schema.prisma to
-- the v2.26.4 port's. Additive only: nullable or defaulted columns, no index,
-- no data moves. ADD COLUMN with a constant default is catalog-only on PG 17.

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "reviewAskCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "reviewAskedAt" TIMESTAMP(3),
ADD COLUMN     "reviewBannerClosedAt" TIMESTAMP(3),
ADD COLUMN     "reviewClickedAt" TIMESTAMP(3),
ADD COLUMN     "reviewOptOutAt" TIMESTAMP(3),
ADD COLUMN     "sendInfoEmails" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "sessionsValidAfter" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Credits" ADD COLUMN     "mediaId" TEXT,
ADD COLUMN     "source" TEXT;

-- AlterTable
ALTER TABLE "Post" ADD COLUMN     "publishedAt" TIMESTAMP(3);
