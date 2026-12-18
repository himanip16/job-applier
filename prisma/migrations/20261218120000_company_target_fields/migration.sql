-- Target-list facts move onto Company so search reads the database, not
-- companies_50lpa.json.
ALTER TABLE "companies" ADD COLUMN "tier" TEXT;
ALTER TABLE "companies" ADD COLUMN "sde2CtcLpa" TEXT;
ALTER TABLE "companies" ADD COLUMN "needsAdapter" BOOLEAN NOT NULL DEFAULT false;
