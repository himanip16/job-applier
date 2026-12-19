-- DropForeignKey
ALTER TABLE "tailored_resumes" DROP CONSTRAINT "tailored_resumes_baseResumeId_fkey";

-- AlterTable
ALTER TABLE "resume_files" ADD COLUMN     "sha256" TEXT;

-- AlterTable
ALTER TABLE "tailored_resumes" ALTER COLUMN "baseResumeId" DROP NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "resume_files_path_key" ON "resume_files"("path");

-- CreateIndex
CREATE INDEX "resume_files_profileId_idx" ON "resume_files"("profileId");

-- CreateIndex
CREATE UNIQUE INDEX "resume_files_profileId_sha256_key" ON "resume_files"("profileId", "sha256");

-- AddForeignKey
ALTER TABLE "applications" ADD CONSTRAINT "applications_resumeFileId_fkey" FOREIGN KEY ("resumeFileId") REFERENCES "resume_files"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tailored_resumes" ADD CONSTRAINT "tailored_resumes_baseResumeId_fkey" FOREIGN KEY ("baseResumeId") REFERENCES "resume_files"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- At most one default resume per profile. Prisma cannot express a partial
-- unique index, so it lives here. The upload and set-default transactions also
-- serialize on the profile row; this index is the database-level backstop for
-- anything that writes resume_files outside those paths.
CREATE UNIQUE INDEX "resume_files_one_default_per_profile"
  ON "resume_files" ("profileId")
  WHERE "isDefault";
