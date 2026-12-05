-- CreateEnum
CREATE TYPE "WorkMode" AS ENUM ('ON_SITE', 'HYBRID', 'REMOTE');

-- CreateEnum
CREATE TYPE "LeaseStatus" AS ENUM ('ACTIVE', 'EXPIRED', 'RELEASED');

-- CreateEnum
CREATE TYPE "BudgetWindow" AS ENUM ('DAILY', 'WEEKLY', 'MONTHLY');

-- CreateEnum
CREATE TYPE "ValidationCategory" AS ENUM ('LOCATION', 'WORK_MODE', 'SALARY', 'EXPERIENCE', 'BUDGET', 'DUPLICATE', 'COMPANY_BLACKLIST', 'COMPANY_LIMIT', 'JOB_EXPIRY', 'PROFILE_COMPLETENESS', 'EMERGENCY_KILL_SWITCH', 'PROFILE_NOT_FOUND');

-- CreateEnum
CREATE TYPE "CircuitState" AS ENUM ('CLOSED', 'OPEN', 'HALF_OPEN');

-- CreateEnum
CREATE TYPE "RateLimitType" AS ENUM ('REQUESTS_PER_MINUTE', 'REQUESTS_PER_HOUR', 'REQUESTS_PER_DAY');

-- AlterTable
ALTER TABLE "applications" ADD COLUMN     "dryRun" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "jobs" ADD COLUMN     "experienceMax" DOUBLE PRECISION,
ADD COLUMN     "experienceMin" DOUBLE PRECISION,
ADD COLUMN     "salaryMax" INTEGER,
ADD COLUMN     "salaryMin" INTEGER,
ADD COLUMN     "workMode" "WorkMode";

-- AlterTable
ALTER TABLE "outbox_events" ADD COLUMN     "deadLetterReason" TEXT,
ADD COLUMN     "deadLettered" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "nextRetryAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "profiles" ADD COLUMN     "extractedEducation" JSONB,
ADD COLUMN     "extractedExperience" JSONB,
ADD COLUMN     "preferredLocation" TEXT,
ADD COLUMN     "preferredWorkMode" "WorkMode",
ADD COLUMN     "willingToRelocate" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "yearsOfExperience" DOUBLE PRECISION;

-- CreateTable
CREATE TABLE "company_application_limits" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "maxApplications" INTEGER,
    "windowDays" INTEGER NOT NULL DEFAULT 180,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "company_application_limits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "interview_prep_banks" (
    "id" TEXT NOT NULL,
    "profileId" TEXT,
    "companyKey" TEXT NOT NULL,
    "companyName" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "roundType" TEXT NOT NULL,
    "description" TEXT,
    "resources" JSONB,
    "isPublic" BOOLEAN NOT NULL DEFAULT false,
    "timesUsed" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "interview_prep_banks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "prep_questions" (
    "id" TEXT NOT NULL,
    "bankId" TEXT NOT NULL,
    "question" TEXT NOT NULL,
    "category" TEXT,
    "difficulty" TEXT,
    "practiceUrl" TEXT,
    "notes" TEXT,
    "mastered" BOOLEAN NOT NULL DEFAULT false,
    "sequence" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "prep_questions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "interview_round_preps" (
    "id" TEXT NOT NULL,
    "roundId" TEXT NOT NULL,
    "bankId" TEXT NOT NULL,
    "isOverride" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "interview_round_preps_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "prep_todos" (
    "id" TEXT NOT NULL,
    "roundId" TEXT NOT NULL,
    "task" TEXT NOT NULL,
    "priority" TEXT NOT NULL DEFAULT 'medium',
    "dueAt" TIMESTAMP(3),
    "completed" BOOLEAN NOT NULL DEFAULT false,
    "sequence" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "prep_todos_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scheduler_leases" (
    "id" TEXT NOT NULL,
    "leaseKey" TEXT NOT NULL,
    "instanceId" TEXT NOT NULL,
    "acquiredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "heartbeatAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" "LeaseStatus" NOT NULL DEFAULT 'ACTIVE',

    CONSTRAINT "scheduler_leases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dead_letter_records" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "failedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "errorType" TEXT NOT NULL,
    "errorMessage" TEXT NOT NULL,
    "stackTrace" TEXT,
    "statusAtFailure" "AppStatus" NOT NULL,
    "failureContext" JSONB,
    "retried" BOOLEAN NOT NULL DEFAULT false,
    "retriedAt" TIMESTAMP(3),
    "retryResult" TEXT,
    "retryError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "dead_letter_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "application_budgets" (
    "id" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "window" "BudgetWindow" NOT NULL,
    "windowStart" TIMESTAMP(3) NOT NULL,
    "windowEnd" TIMESTAMP(3) NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "limit" INTEGER,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "application_budgets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "validation_results" (
    "id" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "jobId" TEXT,
    "leadId" TEXT,
    "applicationId" TEXT,
    "category" "ValidationCategory" NOT NULL,
    "passed" BOOLEAN NOT NULL,
    "reason" TEXT NOT NULL,
    "context" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "validation_results_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auto_apply_decisions" (
    "id" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "leadId" TEXT,
    "jobId" TEXT,
    "applicationId" TEXT,
    "approved" BOOLEAN NOT NULL,
    "score" DOUBLE PRECISION,
    "reason" TEXT NOT NULL,
    "failures" JSONB,
    "source" TEXT NOT NULL DEFAULT 'SCHEDULER',
    "dryRun" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "auto_apply_decisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "llm_usage" (
    "id" TEXT NOT NULL,
    "profileId" TEXT,
    "provider" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "operation" TEXT NOT NULL,
    "applicationId" TEXT,
    "jobId" TEXT,
    "leadId" TEXT,
    "inputTokens" INTEGER NOT NULL,
    "outputTokens" INTEGER NOT NULL,
    "totalTokens" INTEGER NOT NULL,
    "estimatedCost" DOUBLE PRECISION NOT NULL,
    "requestId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "llm_usage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "emergency_kill_switch" (
    "id" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "enabledBy" TEXT,
    "enabledAt" TIMESTAMP(3),
    "reason" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "emergency_kill_switch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "source_health" (
    "id" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "circuitState" "CircuitState" NOT NULL DEFAULT 'CLOSED',
    "openedAt" TIMESTAMP(3),
    "nextAttemptAt" TIMESTAMP(3),
    "failureCount" INTEGER NOT NULL DEFAULT 0,
    "failureThreshold" INTEGER NOT NULL DEFAULT 5,
    "successCount" INTEGER NOT NULL DEFAULT 0,
    "successThreshold" INTEGER NOT NULL DEFAULT 3,
    "totalRequests" INTEGER NOT NULL DEFAULT 0,
    "successfulRequests" INTEGER NOT NULL DEFAULT 0,
    "failedRequests" INTEGER NOT NULL DEFAULT 0,
    "rateLimitedRequests" INTEGER NOT NULL DEFAULT 0,
    "avgResponseTime" DOUBLE PRECISION,
    "responseTimeSamples" INTEGER NOT NULL DEFAULT 0,
    "lastSuccessAt" TIMESTAMP(3),
    "lastFailureAt" TIMESTAMP(3),
    "lastError" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "source_health_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rate_limit_buckets" (
    "id" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "limitType" "RateLimitType" NOT NULL,
    "maxTokens" INTEGER NOT NULL,
    "tokens" INTEGER NOT NULL DEFAULT 0,
    "lastRefillAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "refillIntervalMs" INTEGER NOT NULL,
    "lastRequestAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "rate_limit_buckets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "job_fingerprints" (
    "id" TEXT NOT NULL,
    "jobKey" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastChangedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "changeCount" INTEGER NOT NULL DEFAULT 0,
    "previousHash" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "job_fingerprints_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "company_application_limits_companyId_idx" ON "company_application_limits"("companyId");

-- CreateIndex
CREATE UNIQUE INDEX "company_application_limits_companyId_key" ON "company_application_limits"("companyId");

-- CreateIndex
CREATE INDEX "interview_prep_banks_companyKey_role_roundType_idx" ON "interview_prep_banks"("companyKey", "role", "roundType");

-- CreateIndex
CREATE INDEX "interview_prep_banks_isPublic_idx" ON "interview_prep_banks"("isPublic");

-- CreateIndex
CREATE UNIQUE INDEX "interview_prep_banks_profileId_companyKey_role_roundType_key" ON "interview_prep_banks"("profileId", "companyKey", "role", "roundType");

-- CreateIndex
CREATE INDEX "prep_questions_bankId_idx" ON "prep_questions"("bankId");

-- CreateIndex
CREATE INDEX "interview_round_preps_roundId_idx" ON "interview_round_preps"("roundId");

-- CreateIndex
CREATE UNIQUE INDEX "interview_round_preps_roundId_bankId_key" ON "interview_round_preps"("roundId", "bankId");

-- CreateIndex
CREATE INDEX "prep_todos_roundId_idx" ON "prep_todos"("roundId");

-- CreateIndex
CREATE UNIQUE INDEX "scheduler_leases_leaseKey_key" ON "scheduler_leases"("leaseKey");

-- CreateIndex
CREATE INDEX "scheduler_leases_leaseKey_status_idx" ON "scheduler_leases"("leaseKey", "status");

-- CreateIndex
CREATE INDEX "scheduler_leases_expiresAt_idx" ON "scheduler_leases"("expiresAt");

-- CreateIndex
CREATE INDEX "dead_letter_records_applicationId_failedAt_idx" ON "dead_letter_records"("applicationId", "failedAt");

-- CreateIndex
CREATE INDEX "dead_letter_records_errorType_idx" ON "dead_letter_records"("errorType");

-- CreateIndex
CREATE INDEX "dead_letter_records_retried_idx" ON "dead_letter_records"("retried");

-- CreateIndex
CREATE INDEX "application_budgets_profileId_window_windowStart_idx" ON "application_budgets"("profileId", "window", "windowStart");

-- CreateIndex
CREATE INDEX "application_budgets_profileId_window_windowEnd_idx" ON "application_budgets"("profileId", "window", "windowEnd");

-- CreateIndex
CREATE UNIQUE INDEX "application_budgets_profileId_window_windowStart_key" ON "application_budgets"("profileId", "window", "windowStart");

-- CreateIndex
CREATE INDEX "validation_results_profileId_createdAt_idx" ON "validation_results"("profileId", "createdAt");

-- CreateIndex
CREATE INDEX "validation_results_applicationId_category_idx" ON "validation_results"("applicationId", "category");

-- CreateIndex
CREATE INDEX "validation_results_leadId_category_idx" ON "validation_results"("leadId", "category");

-- CreateIndex
CREATE INDEX "validation_results_createdAt_idx" ON "validation_results"("createdAt");

-- CreateIndex
CREATE INDEX "auto_apply_decisions_profileId_createdAt_idx" ON "auto_apply_decisions"("profileId", "createdAt");

-- CreateIndex
CREATE INDEX "auto_apply_decisions_leadId_idx" ON "auto_apply_decisions"("leadId");

-- CreateIndex
CREATE INDEX "auto_apply_decisions_applicationId_idx" ON "auto_apply_decisions"("applicationId");

-- CreateIndex
CREATE INDEX "auto_apply_decisions_approved_createdAt_idx" ON "auto_apply_decisions"("approved", "createdAt");

-- CreateIndex
CREATE INDEX "llm_usage_profileId_createdAt_idx" ON "llm_usage"("profileId", "createdAt");

-- CreateIndex
CREATE INDEX "llm_usage_applicationId_idx" ON "llm_usage"("applicationId");

-- CreateIndex
CREATE INDEX "llm_usage_provider_model_idx" ON "llm_usage"("provider", "model");

-- CreateIndex
CREATE INDEX "llm_usage_createdAt_idx" ON "llm_usage"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "source_health_sourceId_key" ON "source_health"("sourceId");

-- CreateIndex
CREATE INDEX "source_health_circuitState_idx" ON "source_health"("circuitState");

-- CreateIndex
CREATE INDEX "source_health_nextAttemptAt_idx" ON "source_health"("nextAttemptAt");

-- CreateIndex
CREATE INDEX "rate_limit_buckets_sourceId_idx" ON "rate_limit_buckets"("sourceId");

-- CreateIndex
CREATE UNIQUE INDEX "rate_limit_buckets_sourceId_limitType_key" ON "rate_limit_buckets"("sourceId", "limitType");

-- CreateIndex
CREATE UNIQUE INDEX "job_fingerprints_jobKey_key" ON "job_fingerprints"("jobKey");

-- CreateIndex
CREATE INDEX "job_fingerprints_contentHash_idx" ON "job_fingerprints"("contentHash");

-- CreateIndex
CREATE INDEX "job_fingerprints_lastChangedAt_idx" ON "job_fingerprints"("lastChangedAt");

-- CreateIndex
CREATE INDEX "outbox_events_nextRetryAt_idx" ON "outbox_events"("nextRetryAt");

-- CreateIndex
CREATE INDEX "outbox_events_deadLettered_idx" ON "outbox_events"("deadLettered");

-- AddForeignKey
ALTER TABLE "company_application_limits" ADD CONSTRAINT "company_application_limits_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "interview_prep_banks" ADD CONSTRAINT "interview_prep_banks_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "prep_questions" ADD CONSTRAINT "prep_questions_bankId_fkey" FOREIGN KEY ("bankId") REFERENCES "interview_prep_banks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "interview_round_preps" ADD CONSTRAINT "interview_round_preps_roundId_fkey" FOREIGN KEY ("roundId") REFERENCES "interview_rounds"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "interview_round_preps" ADD CONSTRAINT "interview_round_preps_bankId_fkey" FOREIGN KEY ("bankId") REFERENCES "interview_prep_banks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "prep_todos" ADD CONSTRAINT "prep_todos_roundId_fkey" FOREIGN KEY ("roundId") REFERENCES "interview_rounds"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dead_letter_records" ADD CONSTRAINT "dead_letter_records_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "applications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "application_budgets" ADD CONSTRAINT "application_budgets_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "validation_results" ADD CONSTRAINT "validation_results_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "validation_results" ADD CONSTRAINT "validation_results_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "jobs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "validation_results" ADD CONSTRAINT "validation_results_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "applications"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auto_apply_decisions" ADD CONSTRAINT "auto_apply_decisions_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auto_apply_decisions" ADD CONSTRAINT "auto_apply_decisions_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "jobs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auto_apply_decisions" ADD CONSTRAINT "auto_apply_decisions_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "applications"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "llm_usage" ADD CONSTRAINT "llm_usage_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "applications"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "llm_usage" ADD CONSTRAINT "llm_usage_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "jobs"("id") ON DELETE SET NULL ON UPDATE CASCADE;
