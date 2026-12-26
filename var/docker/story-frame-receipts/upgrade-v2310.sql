-- Postiz v2.31.0 upgrade (one transaction; apply-upgrade.cjs).
-- Generated with prisma migrate diff from the v2.26.4 port's schema.prisma to
-- the v2.31.0 port's. Additive only: nullable or defaulted columns, no index,
-- no data moves. ADD COLUMN with a constant default is catalog-only on PG 17.

-- AlterTable
ALTER TABLE "Organization" ADD COLUMN     "autoLinkPreview" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Post" ADD COLUMN     "note" TEXT;
