-- AlterTable
ALTER TABLE "profiles" ADD COLUMN     "discoveryCountry" TEXT,
ADD COLUMN     "discoveryOpenToIndia" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "companies" ADD COLUMN     "careersUrl" TEXT,
ADD COLUMN     "countries" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "discoveryMethod" TEXT,
ADD COLUMN     "discoveryNote" TEXT,
ADD COLUMN     "discoveryUrl" TEXT,
ADD COLUMN     "evidence" JSONB,
ADD COLUMN     "lastDiscoveryAt" TIMESTAMP(3),
ADD COLUMN     "legalEntities" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "officialDomain" TEXT,
ADD COLUMN     "verificationUrl" TEXT,
ADD COLUMN     "verifiedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "job_leads" ADD COLUMN     "postingId" TEXT;

-- CreateTable
CREATE TABLE "catalog_postings" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "sourcePostingId" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "applyUrl" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "location" TEXT,
    "workMode" TEXT NOT NULL,
    "descriptionText" TEXT NOT NULL,
    "postedAt" TIMESTAMP(3),
    "sourceUpdatedAt" TIMESTAMP(3),
    "lastPublishedAt" TIMESTAMP(3),
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL,
    "lastVerifiedOpenAt" TIMESTAMP(3),
    "availability" TEXT NOT NULL DEFAULT 'unknown',
    "closedAt" TIMESTAMP(3),
    "needsVerification" BOOLEAN NOT NULL DEFAULT false,
    "contentHash" TEXT NOT NULL,
    "evidence" JSONB NOT NULL,
    "compensation" JSONB,

    CONSTRAINT "catalog_postings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "source_snapshots" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "scopeKey" TEXT NOT NULL,
    "scope" JSONB NOT NULL,
    "postingIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "fetchedCount" INTEGER NOT NULL DEFAULT 0,
    "keptCount" INTEGER NOT NULL DEFAULT 0,
    "complete" BOOLEAN NOT NULL DEFAULT false,
    "fetchedAt" TIMESTAMP(3),
    "attemptedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "warnings" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "leaseToken" TEXT,
    "leaseUntil" TIMESTAMP(3),

    CONSTRAINT "source_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "posting_exposures" (
    "id" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "postingId" TEXT NOT NULL,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "posting_exposures_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "match_digests" (
    "id" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "checked" INTEGER NOT NULL DEFAULT 0,
    "open" INTEGER NOT NULL DEFAULT 0,
    "closed" INTEGER NOT NULL DEFAULT 0,
    "unknown" INTEGER NOT NULL DEFAULT 0,
    "repeatsSuppressed" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "match_digests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "digest_items" (
    "id" TEXT NOT NULL,
    "digestId" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "postingId" TEXT NOT NULL,
    "leadId" TEXT,
    "reason" TEXT NOT NULL,
    "verifiedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "digest_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "catalog_postings_availability_lastSeenAt_idx" ON "catalog_postings"("availability", "lastSeenAt");

-- CreateIndex
CREATE UNIQUE INDEX "catalog_postings_companyId_sourcePostingId_key" ON "catalog_postings"("companyId", "sourcePostingId");

-- CreateIndex
CREATE UNIQUE INDEX "source_snapshots_companyId_scopeKey_key" ON "source_snapshots"("companyId", "scopeKey");

-- CreateIndex
CREATE UNIQUE INDEX "posting_exposures_profileId_postingId_key" ON "posting_exposures"("profileId", "postingId");

-- CreateIndex
CREATE UNIQUE INDEX "match_digests_profileId_day_key" ON "match_digests"("profileId", "day");

-- CreateIndex
CREATE UNIQUE INDEX "digest_items_profileId_postingId_key" ON "digest_items"("profileId", "postingId");

-- CreateIndex
CREATE UNIQUE INDEX "job_leads_profileId_postingId_key" ON "job_leads"("profileId", "postingId");

-- AddForeignKey
ALTER TABLE "job_leads" ADD CONSTRAINT "job_leads_postingId_fkey" FOREIGN KEY ("postingId") REFERENCES "catalog_postings"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "catalog_postings" ADD CONSTRAINT "catalog_postings_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "source_snapshots" ADD CONSTRAINT "source_snapshots_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "posting_exposures" ADD CONSTRAINT "posting_exposures_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "posting_exposures" ADD CONSTRAINT "posting_exposures_postingId_fkey" FOREIGN KEY ("postingId") REFERENCES "catalog_postings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_digests" ADD CONSTRAINT "match_digests_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "digest_items" ADD CONSTRAINT "digest_items_digestId_fkey" FOREIGN KEY ("digestId") REFERENCES "match_digests"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "digest_items" ADD CONSTRAINT "digest_items_postingId_fkey" FOREIGN KEY ("postingId") REFERENCES "catalog_postings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "digest_items" ADD CONSTRAINT "digest_items_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "job_leads"("id") ON DELETE SET NULL ON UPDATE CASCADE;

