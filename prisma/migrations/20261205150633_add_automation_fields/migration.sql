-- AlterTable
ALTER TABLE "applications" ADD COLUMN     "automationRunId" TEXT,
ADD COLUMN     "browserSessionId" TEXT,
ADD COLUMN     "executionOwner" TEXT,
ADD COLUMN     "executionRequested" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "tailorRequested" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "AutomationSchedule" (
    "profileId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "allowSubmit" BOOLEAN NOT NULL DEFAULT false,
    "cadenceMinutes" INTEGER NOT NULL DEFAULT 720,
    "timezone" TEXT NOT NULL DEFAULT 'UTC',
    "minScore" DOUBLE PRECISION NOT NULL DEFAULT 70,
    "maxPerRun" INTEGER NOT NULL DEFAULT 5,
    "dailyLimit" INTEGER NOT NULL DEFAULT 20,
    "version" INTEGER NOT NULL DEFAULT 0,
    "nextRunAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AutomationSchedule_pkey" PRIMARY KEY ("profileId")
);

-- CreateTable
CREATE TABLE "AutomationRun" (
    "id" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "idempotencyKey" TEXT NOT NULL,
    "activeKey" TEXT,
    "policyVersion" INTEGER NOT NULL,
    "scheduledFor" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "error" TEXT,
    "queuedCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AutomationRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApplicationCommand" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "result" JSONB,
    "error" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ApplicationCommand_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AutomationSchedule_enabled_nextRunAt_idx" ON "AutomationSchedule"("enabled", "nextRunAt");

-- CreateIndex
CREATE UNIQUE INDEX "AutomationRun_idempotencyKey_key" ON "AutomationRun"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "AutomationRun_activeKey_key" ON "AutomationRun"("activeKey");

-- CreateIndex
CREATE INDEX "AutomationRun_status_createdAt_idx" ON "AutomationRun"("status", "createdAt");

-- CreateIndex
CREATE INDEX "AutomationRun_profileId_createdAt_idx" ON "AutomationRun"("profileId", "createdAt");

-- CreateIndex
CREATE INDEX "ApplicationCommand_status_createdAt_idx" ON "ApplicationCommand"("status", "createdAt");

-- AddForeignKey
ALTER TABLE "applications" ADD CONSTRAINT "applications_automationRunId_fkey" FOREIGN KEY ("automationRunId") REFERENCES "AutomationRun"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AutomationSchedule" ADD CONSTRAINT "AutomationSchedule_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AutomationRun" ADD CONSTRAINT "AutomationRun_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApplicationCommand" ADD CONSTRAINT "ApplicationCommand_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "applications"("id") ON DELETE CASCADE ON UPDATE CASCADE;
