# Job Applier — Architecture

> A job-search agent that discovers openings, ranks them against one candidate,
> drives real application forms in a real browser, tailors the resume, and
> tracks what happened afterwards.
>
> This document is the map. `prisma/schema.prisma` is the source of truth for
> the data model, `apps/server/src/app/routes.ts` for the API surface, and the
> code comments for the reasoning behind individual decisions.

---

## Contents

1. [System overview](#1-system-overview)
2. [Deployment and runtime view](#2-deployment-and-runtime-view)
3. [Codebase map](#3-codebase-map)
4. [Domain model (UML)](#4-domain-model-uml)
5. [Core workflows](#5-core-workflows)
6. [Subsystem deep dives](#6-subsystem-deep-dives)
7. [API surface](#7-api-surface)
8. [Data and persistence](#8-data-and-persistence)
9. [Security and multi-tenancy](#9-security-and-multi-tenancy)
10. [Reliability and operations](#10-reliability-and-operations)
11. [Configuration](#11-configuration)
12. [Testing](#12-testing)
13. [Design decisions and trade-offs](#13-design-decisions-and-trade-offs)
14. [Deliberate non-goals](#14-deliberate-non-goals)
15. [Glossary](#15-glossary)

---

## 1. System overview

Job Applier is a single-candidate, multi-user web application. Its job is to
compress "look for work" from hours of browsing and form-filling into:

1. **Find** postings at target companies that match the candidate's resume,
   preferences and past decisions.
2. **Rank** them lexically first, then with a model read of the description.
3. **Apply** by walking each employer's application wizard in Playwright,
   answering fields from an evidence ladder, and stopping for a human exactly
   when honesty requires it.
4. **Tailor** the resume per job, adding only keywords the candidate's own
   material can ground.
5. **Track** outcomes, interview rounds, questions and lessons.

The system is deliberately *not* a one-click spammer: it refuses to invent
facts, refuses to guess demographic answers, refuses to solve CAPTCHAs, and
refuses to record a submission it did not see confirmed.

### 1.1 Context diagram

```mermaid
flowchart LR
    subgraph People
        C["Candidate<br/>(human)"]
    end

    subgraph System["Job Applier"]
        W["Web UI<br/>Next.js 15"]
        A["API server<br/>Fastify 5"]
        K["Application worker<br/>queue + browser slots"]
        S["Scheduler<br/>node-cron"]
    end

    subgraph Data
        P[("PostgreSQL<br/>Prisma")]
        FS["Local artifact storage<br/>screenshots, resumes, generated files"]
    end

    subgraph External
        B["Chromium<br/>Playwright persistent profiles"]
        E["Employer sites<br/>ATS boards + careers pages"]
        L["LLM providers<br/>Gemini / Anthropic / SubQ"]
        F["Firecrawl<br/>optional board search"]
        M["Resend<br/>password-reset email"]
        LI["LinkedIn<br/>browser-driven"]
    end

    C --> W
    W -->|"REST /api/*"| A
    W -->|"SSE run events"| A
    A --> P
    A --> FS
    K --> B
    S --> A
    K --> P
    B --> E
    B --> LI
    A --> L
    K --> L
    A --> F
    A --> M
```

### 1.2 Actors and responsibilities

| Actor | Responsibility |
|---|---|
| **Candidate** | Signs in, maintains the profile, triages leads, answers questions, reviews and approves submissions, records outcomes. |
| **Web UI** | Next.js App Router front end. Talks REST to the API, streams run events over SSE, proxies `/api`, `/artifacts`, `/files` in development. |
| **API server** | Fastify HTTP surface, auth, discovery, resume tailoring, tracker, settings, SSE. Also starts the worker and scheduler after listening. |
| **Application worker** | Elected by a database lease. Claims queued applications, drives browser tabs, runs automation schedules, executes and resumes "Find new jobs" discovery runs, delivers outbox events, performs recovery. |
| **Scheduler** | `node-cron` loops for employer discovery, posting refresh, daily digest, and a 5-minute application sweep. |
| **PostgreSQL** | The queue, the lock manager, the audit log and the domain store. There is no separate message broker. |
| **Chromium** | One persistent profile per candidate. All employer interaction happens here. |
| **LLM provider** | Gemini, Anthropic or SubQ, behind one provider interface. Two model slots: strong (submitted text) and cheap (high-volume judgement). |

---

## 2. Deployment and runtime view

### 2.1 Processes

```mermaid
flowchart TB
    subgraph WebTier["Web tier"]
        NEXT["Next.js server<br/>:3001 dev / managed in prod"]
    end

    subgraph ApiTier["API tier :8787"]
        FASTIFY["Fastify app<br/>createApp()"]
        WORKER["startApplicationWorker()<br/>lease-guarded"]
        CRON["startScheduler()<br/>node-cron UTC"]
    end

    subgraph DbTier["Database"]
        PG[("PostgreSQL")]
    end

    subgraph BrowserTier["Browser"]
        CH["Chromium<br/>persistent context per profile"]
    end

    NEXT -->|"rewrites /api/* in dev"| FASTIFY
    FASTIFY --> PG
    WORKER --> PG
    WORKER --> CH
    CRON --> PG
    FASTIFY -->|"also starts after listen"| WORKER
    FASTIFY --> CRON
```

Two entry points share the same worker runtime:

- `apps/server/src/index.ts` — API server. After `prepareRuntime()` it listens,
  then `startBackgroundWork()` starts the worker and scheduler.
- `apps/server/src/worker.ts` — standalone worker for deployments that run the
  API and worker separately.

**Only one process can own browser execution.** `automation/workerLease.ts`
takes a `scheduler_leases` row named `application-worker` with a 60-second TTL,
renewed every 20 seconds. A second process retries acquisition every 5 seconds
and does nothing until the lease frees up. This is why the API can start the same
runtime as the worker without double-driving applications.

### 2.2 Startup sequence

```mermaid
sequenceDiagram
    autonumber
    participant Main as index.ts
    participant App as createApp
    participant Boot as prepareRuntime
    participant DB as PostgreSQL
    participant Srv as Fastify listener
    participant BG as startBackgroundWork

    Main->>App: configure HTTP, error handler, routes
    Main->>Boot: prepareRuntime()
    Boot->>DB: schemaProblem()
    Boot->>DB: loadSettings() from settings table
    Boot->>DB: reconcileLeads() re-sort cards
    Boot->>Boot: initNotificationService()
    Boot->>DB: interruptStaleFindRuns()
    Boot->>Boot: clearStaleSearchLocks()
    Main->>Srv: listen 0.0.0.0:8787
    Main->>BG: startBackgroundWork()
    BG->>BG: startApplicationWorker()
    BG->>BG: startScheduler()
    BG->>DB: rescoreLeadsOnStart()
```

The ordering matters: settings are loaded **before** the first request can ask
an LLM for work, and a `DiscoveryRun` still marked `running` at boot is either
resumed or interrupted: the worker resumes it when its heartbeat is fresh, and
a stale heartbeat means the owning process is dead, so it is interrupted
rather than resumed blindly.

### 2.3 Concurrency model

- **Worker lease**: one browser-owning process per shared database.
- **Browser slots** (`engine/slots.ts`): `RUN_CONCURRENCY` (default 10) tabs may
  be actively filling at once. A run parked on a human gives its slot back, so
  one unanswered question never stalls the queue. Resuming runs are served
  before new jobs so a half-filled form is never starved.
- **Resume preparation** (`engine/queue.ts`): model work, not browser work, so
  it has its own concurrency, `PREP_CONCURRENCY` (default: `LLM_CONCURRENCY`,
  2), independent of `RUN_CONCURRENCY`. A job with `tailorRequested` is
  admitted on a preparation lane without taking a browser slot and runs
  *before* slot acquisition; preparation can therefore start while every
  browser slot is busy, and jobs that need no preparation can execute while
  the preparation lanes are full. When the resume is ready the application
  goes back to `QUEUED` with `tailoredResumeId` attached, releases its
  preparation lane, and takes a browser slot (`acquireSlot`) ahead of new
  admissions; only then does the runner open the page.
- **LLM concurrency** (`llm/client.ts`): a semaphore, `LLM_CONCURRENCY`
  (default 2), with explicit waiter reservation to avoid slot stealing.
- **Per-application run timeout**: 5 minutes in the queue; the wizard also has
  its own iteration and wall-clock budgets.
- **Discovery lock**: PostgreSQL advisory lock plus a `scheduler_leases` row for
  the scheduler's job-discovery runs.

---

## 3. Codebase map

pnpm workspace, three packages:

```
job-applier/
├── apps/
│   ├── server/        @ja/server   Fastify API + worker + engine
│   └── web/           @ja/web      Next.js 15 UI
├── packages/
│   └── shared/        @ja/shared   Zod schemas, canonical rules, countries
├── prisma/schema.prisma            The domain model
├── fixtures/                      Offline Greenhouse/Lever DOM replicas
└── docs/                          This document + FEASIBILITY.md
```

### 3.1 Server module map

| Directory | Responsibility | Notable modules |
|---|---|---|
| `app/` | Composition root | `createApp`, `http` (CORS, multipart, auth hooks), `routes`, `startup`, `errorHandler` |
| `ats/` | Employer-specific form knowledge | `types.ts` (adapter contract), `registry.ts`, `resolve.ts`, `embedded.ts`, `adapters/*` |
| `auth/` | Credentials, sessions, authorization | `passwords`, `sessions`, `requireProfile`, `ownership`, `password-reset` |
| `automation/` | Scheduled runs and worker runtime | `workerLease`, `workerRuntime`, `service`, `policy`, `submissionGuard` |
| `browser/` | Playwright layer | `session`, `openForm`, `extract`, `fill/*`, `blockers`, `steps`, `formDetector`, auth-wall helpers |
| `discovery/` | Finding, screening and ranking jobs | `findJobs`, `findRun`, `catalog`, `leadIntake`, `screening`, `scoring`, `deepScore`, `sources/*`, `rescoring/*` |
| `engine/` | The application run | `runner`, `wizard`, `resolver`, `queue`, `submission`, `humanGate`, `questionManager`, `validation/*` |
| `lib/` | Cross-cutting infrastructure | `db`, `config`, `secrets`, `events`, `scheduler`, `distributedLock`, `errorHandler`, `logger` |
| `linkedin/` | Browser-driven LinkedIn integration | `session`, `people`, `connectionReader`, `messageReader`, `send`, `sync`, `limits`, `jobs` |
| `llm/` | Model access | `provider`, `client`, `anthropicProvider`, `geminiProvider`, `inferAnswer`, `coverLetter`, `usageTracker`, `models` |
| `research/` | Company research and cover notes | `service`, `github`, `blog`, `analyzer`, `coverNote` |
| `resume/` | Resume extraction and tailoring | `extractInfo`, `tailor`, `render`, `skills`, `contactDetails` |
| `routes/` | HTTP endpoints | `auth`, `profile`, `discovery`, `leads/*`, `applications`, `settings`, `stream`, `tracker`, `interviewPrep` |
| `services/` | Route-facing domain services | `resumeService` |
| `scripts/` | CLI, seed and analysis utilities | `seed`, `apply`, `runManualDiscovery`, `runRescore` |

### 3.2 Web module map

| Path | Purpose |
|---|---|
| `app/layout.tsx`, `layout-content.tsx` | Shell, providers, navigation |
| `app/discover/` | Search, triage queue, filters, company manager, auto-apply dialogs |
| `app/jobs/[id]/` | The join: one job, its score, application, interviews, outcome |
| `app/runs/` | Live run view: log, screenshots, questions, review gate |
| `app/settings/` | API keys (tested against the real API), sign-in, LinkedIn |
| `app/resume/` | Tailoring and grounded/unsupported split |
| `app/tracker/`, `app/retro/` | Outcomes, rounds, questions, recurring lessons |
| `app/profile/`, `app/answers/`, `app/questions/` | Dossier, answer bank, pending questions |
| `app/watchlist/`, `app/applications/[id]/` | Saved companies, application detail |
| `app/signin/`, `app/reset-*` | Authentication |
| `components/`, `contexts/`, `lib/` | Shared UI, error context, API client |

`next.config.mjs` rewrites `/api/*`, `/artifacts/*` and `/files/*` to
`localhost:8787` in development, with a 10-minute proxy timeout because a
discovery run legitimately takes minutes.

---

## 4. Domain model (UML)

Prisma defines **53 models and 23 enums**. The class diagrams below cover every
model, grouped by concern, with key attributes and every relation. Columns not
shown here (timestamps, indexes, JSON payload fields) are in
`prisma/schema.prisma` and are not repeated.

### 4.1 Identity, profile and answers

```mermaid
classDiagram
    direction LR

    class User {
        <<entity>>
        +String id
        +String email
        +String passwordHash
        +DateTime createdAt
        +DateTime lastLoginAt
    }
    class Session {
        <<entity>>
        +String id
        +String token
        +DateTime expiresAt
        +String userAgent
    }
    class PasswordReset {
        <<entity>>
        +String id
        +String tokenHash
        +DateTime expiresAt
        +DateTime usedAt
    }
    class Profile {
        <<entity>>
        +String id
        +String email
        +String fullName
        +String firstName
        +String lastName
        +String phone
        +String country
        +String resumeText
        +String discoveryCountry
        +Float yearsOfExperience
        +WorkMode preferredWorkMode
        +LinkedInConnectionStatus linkedinConnectionStatus
    }
    class ProfileFact {
        <<entity>>
        +String key
        +String label
        +String value
        +FactKind kind
        +SensitivePolicy policy
    }
    class ResumeFile {
        <<entity>>
        +String label
        +String filename
        +String mimeType
        +String path
        +Int bytes
        +Boolean isDefault
        +String text
    }
    class Answer {
        <<entity>>
        +String canonicalKey
        +String normalizedLabel
        +String rawLabel
        +Json vector
        +Json value
        +String displayValue
        +FieldKind fieldKind
        +AnswerSource source
        +Float confidence
        +AnswerScope scope
        +Int timesUsed
    }

    User "1" --> "0..1" Profile : owns dossier
    User "1" --> "*" Session : signs in
    User "1" --> "*" PasswordReset : requests
    Profile "1" --> "*" ProfileFact : facts
    Profile "1" --> "*" ResumeFile : resumes
    Profile "1" --> "*" Answer : answer bank
```

`User` is only credentials and the session anchor. `Profile` is the candidate
dossier every run, lead and application hangs off. That split is deliberate: a
future "two resumes, one login" needs no rework of the tables that matter.

### 4.2 Jobs, leads and discovery

```mermaid
classDiagram
    direction LR

    class Company {
        <<entity>>
        +String id
        +String name
        +String source
        +String handle
        +Boolean enabled
        +String countries
        +String officialDomain
        +DateTime lastSuccessAt
        +Int failureCount
    }
    class CompanyApplicationLimit {
        <<entity>>
        +Int maxApplications
        +Int windowDays
    }
    class CompanyResearch {
        <<entity>>
        +String companyKey
        +String companyName
        +String domain
        +String githubOrg
        +ResearchStatus status
        +Json rawData
        +Json insights
        +DateTime expiresAt
    }
    class CatalogPosting {
        <<entity>>
        +String sourcePostingId
        +String url
        +String applyUrl
        +String title
        +String location
        +String workMode
        +String descriptionText
        +String availability
        +String contentHash
        +Json evidence
        +Json compensation
    }
    class SourceSnapshot {
        <<entity>>
        +String scopeKey
        +Json scope
        +String postingIds
        +Int fetchedCount
        +Int keptCount
        +Boolean complete
        +String leaseToken
        +DateTime leaseUntil
    }
    class JobLead {
        <<entity>>
        +String url
        +String ats
        +String title
        +String companyName
        +String location
        +Boolean remote
        +Float score
        +Json scoreReasons
        +Boolean deepScored
        +LeadStatus status
        +String rejectReason
        +String rejectCategory
        +String applicationId
        +Int version
    }
    class PostingExposure {
        <<entity>>
        +DateTime firstSeenAt
    }
    class MatchDigest {
        <<entity>>
        +String day
        +Int checked
        +Int open
        +Int closed
        +Int repeatsSuppressed
    }
    class DigestItem {
        <<entity>>
        +String reason
        +DateTime verifiedAt
    }
    class PreferenceSignal {
        <<entity>>
        +String term
        +Float weight
        +String origin
        +Int evidence
    }
    class CompanyExclusion {
        <<entity>>
        +String companyKey
        +String companyName
        +String reason
    }
    class DiscoveryRun {
        <<entity>>
        +String kind
        +String status
        +Json params
        +Json progress
        +Json report
        +String error
        +String resumeOf
        +DateTime finishedAt
    }
    class Job {
        <<entity>>
        +String url
        +String ats
        +String company
        +String title
        +String location
        +String descriptionText
        +Int salaryMin
        +Int salaryMax
        +WorkMode workMode
        +ResearchStatus researchStatus
        +String coverNote
        +CoverNoteSource coverNoteSource
    }
    class JobFingerprint {
        <<entity>>
        +String jobKey
        +String contentHash
        +Int changeCount
        +String previousHash
    }
    class SourceHealth {
        <<entity>>
        +String sourceId
        +CircuitState circuitState
        +Int failureCount
        +Int successCount
        +Float avgResponseTime
    }
    class RateLimitBucket {
        <<entity>>
        +String sourceId
        +RateLimitType limitType
        +Int maxTokens
        +Int tokens
        +Int refillIntervalMs
    }

    Company "1" --> "0..1" CompanyApplicationLimit : limits
    Company "1" --> "*" CatalogPosting : publishes
    Company "1" --> "*" SourceSnapshot : crawl scopes
    Company "1" --> "*" JobLead : sources
    CatalogPosting "1" --> "*" JobLead : becomes
    CatalogPosting "1" --> "*" PostingExposure : shown as
    CatalogPosting "1" --> "*" DigestItem : digested as
    JobLead "1" --> "*" DigestItem : delivered as
    MatchDigest "1" --> "*" DigestItem : contains
    Profile "1" --> "*" PostingExposure : has seen
    Profile "1" --> "*" MatchDigest : receives
    Profile "1" --> "*" DiscoveryRun : starts
    Profile "1" --> "*" CompanyExclusion : excludes
    Job "1" --> "*" TailoredResume : tailored for
```

`CatalogPosting` is shared employer data; candidate decisions live on
`JobLead`, never on the catalog. `JobLead` has two unique keys per profile:
`(profileId, url)` and `(profileId, postingId)`, which is what stops the same
opening reappearing under a tracking URL.

### 4.3 Applications and run state

```mermaid
classDiagram
    direction LR

    class Application {
        <<entity>>
        +String id
        +AppStatus status
        +String blockedReason
        +Json fieldPlan
        +String coverLetter
        +Boolean requiresReview
        +DateTime submittedAt
        +String confirmation
        +Int attempts
        +Outcome outcome
        +DateTime outcomeAt
        +Boolean writeCoverLetter
        +Boolean deadLettered
        +String deadLetterReason
        +Int retryCount
        +DateTime nextRetryAt
        +Boolean dryRun
        +Boolean reconciliationRequired
        +String executionOwner
        +Boolean executionRequested
        +Boolean tailorRequested
        +Boolean prioritized
        +String workerId
        +DateTime leaseExpiresAt
    }
    class PendingQuestion {
        <<entity>>
        +String fieldId
        +String fieldSelector
        +String rawLabel
        +FieldKind fieldKind
        +Json options
        +Boolean required
        +String reason
        +Json suggestion
        +String suggestionRationale
        +DateTime answeredAt
        +Json answerValue
        +Boolean remember
    }
    class ApplicationEvent {
        <<entity>>
        +String type
        +String message
        +Json data
        +DateTime createdAt
    }
    class Artifact {
        <<entity>>
        +String kind
        +String label
        +String path
    }
    class ApplicationCommand {
        <<entity>>
        +String sessionId
        +String kind
        +Json payload
        +Json result
        +String error
        +String status
        +DateTime expiresAt
    }
    class DeadLetterRecord {
        <<entity>>
        +DateTime failedAt
        +String errorType
        +String errorMessage
        +String stackTrace
        +AppStatus statusAtFailure
        +Json failureContext
        +Boolean retried
        +String retryResult
    }
    class ApplicationBudget {
        <<entity>>
        +BudgetWindow window
        +DateTime windowStart
        +DateTime windowEnd
        +Int count
        +Int limit
    }
    class ValidationResult {
        <<entity>>
        +ValidationCategory category
        +Boolean passed
        +String reason
        +Json context
    }
    class AutoApplyDecision {
        <<entity>>
        +Boolean approved
        +Float score
        +String reason
        +Json failures
        +String source
        +Boolean dryRun
    }
    class LLMUsage {
        <<entity>>
        +String provider
        +String model
        +String operation
        +Int inputTokens
        +Int outputTokens
        +Int totalTokens
        +Float estimatedCost
        +String requestId
    }
    class AutomationRun {
        <<entity>>
        +String source
        +String status
        +String idempotencyKey
        +String activeKey
        +Int policyVersion
        +DateTime scheduledFor
        +DateTime startedAt
        +DateTime finishedAt
        +String error
        +Int queuedCount
    }
    class TailoredResume {
        <<entity>>
        +String label
        +String text
        +String txtPath
        +String docxPath
        +Json insertions
        +Json unsupported
        +Json covered
        +Float coverage
    }

    Application "*" --> "1" Profile : belongs to
    Application "*" --> "1" Job : applies to
    Application "*" --> "0..1" AutomationRun : dispatched by
    Application "*" --> "0..1" TailoredResume : sends
    Application "1" --> "*" PendingQuestion : waits on
    Application "1" --> "*" ApplicationEvent : logs
    Application "1" --> "*" Artifact : captures
    Application "1" --> "*" ApplicationCommand : receives
    Application "1" --> "*" DeadLetterRecord : fails into
    Application "1" --> "*" ValidationResult : audited by
    Application "1" --> "*" AutoApplyDecision : decided by
    Application "1" --> "*" LLMUsage : costs
    Profile "1" --> "*" ApplicationBudget : budgets
    AutomationRun "1" --> "*" Application : queues
    TailoredResume "*" --> "1" ResumeFile : rewrites
    TailoredResume "*" --> "0..1" Job : targets
    LLMUsage "*" --> "0..1" Job : attributed to
    AutoApplyDecision "*" --> "0..1" Job : about
```

`Application` has one row per `(profileId, jobId)`. `status` says how far the
automation got; `outcome` says where the candidate stands with the employer.
They are different facts and are kept separately.

### 4.4 Interview preparation and tracking

```mermaid
classDiagram
    direction LR

    class InterviewRound {
        <<entity>>
        +String name
        +Int sequence
        +DateTime scheduledAt
        +DateTime completedAt
        +String status
        +String interviewers
        +String format
        +String notes
    }
    class InterviewQuestion {
        <<entity>>
        +String question
        +String myAnswer
        +String selfRating
        +String category
    }
    class Lesson {
        <<entity>>
        +String text
        +String category
    }
    class InterviewPrepBank {
        <<entity>>
        +String companyKey
        +String companyName
        +String role
        +String roundType
        +String description
        +Json resources
        +Boolean isPublic
        +Int timesUsed
    }
    class PrepQuestion {
        <<entity>>
        +String question
        +String category
        +String difficulty
        +String practiceUrl
        +String notes
        +Boolean mastered
        +Int sequence
    }
    class InterviewRoundPrep {
        <<entity>>
        +Boolean isOverride
    }
    class PrepToDo {
        <<entity>>
        +String task
        +String priority
        +DateTime dueAt
        +Boolean completed
        +Int sequence
    }

    Application "1" --> "*" InterviewRound : has
    InterviewRound "1" --> "*" InterviewQuestion : asked
    InterviewRound "1" --> "*" PrepToDo : prepares
    InterviewRound "1" --> "*" InterviewRoundPrep : links
    InterviewRound "1" --> "*" Lesson : teaches
    Lesson "*" --> "0..1" InterviewRound : arises from
    InterviewPrepBank "1" --> "*" PrepQuestion : contains
    InterviewPrepBank "1" --> "*" InterviewRoundPrep : attached
    InterviewRoundPrep "*" --> "1" InterviewRound : customizes
    Profile "1" --> "*" InterviewPrepBank : owns
```

### 4.5 Outreach and LinkedIn

```mermaid
classDiagram
    direction LR

    class Contact {
        <<entity>>
        +String fullName
        +String headline
        +String companyName
        +String companyKey
        +String location
        +String profileUrl
        +ContactRole role
        +String roleReason
        +String degree
        +Boolean isConnection
        +DateTime conversationClosedAt
    }
    class OutreachMessage {
        <<entity>>
        +String jobTitle
        +String jobUrl
        +String companyName
        +OutreachChannel channel
        +String draftBody
        +String finalBody
        +Int charLimit
        +OutreachStatus status
        +String statusReason
        +Boolean alsoApply
        +String applicationId
        +DateTime approvedAt
        +DateTime sentAt
    }
    class LinkedInSync {
        <<entity>>
        +SyncType syncType
        +DateTime lastSyncAt
        +SyncStatus status
        +String error
        +DateTime heartbeatAt
    }
    class LinkedInConversation {
        <<entity>>
        +String linkedinConversationId
        +String linkedinProfileUrl
        +DateTime lastMessageAt
    }
    class LinkedInMessage {
        <<entity>>
        +String linkedinMessageId
        +String senderProfileUrl
        +Boolean isFromMe
        +String body
        +DateTime sentAt
    }
    class OutreachItem {
        <<entity>>
        +OutreachType type
        +String jobTitle
        +String jobUrl
        +String companyName
        +OutreachChannel channel
        +String draftBody
        +String finalBody
        +Int charLimit
        +OutreachStatus status
        +String statusReason
        +Json lastMessages
        +DateTime approvedAt
        +DateTime sentAt
    }

    Contact "1" --> "*" OutreachMessage : drafts
    Contact "1" --> "*" LinkedInConversation : chats in
    Contact "1" --> "*" OutreachItem : targets
    LinkedInConversation "1" --> "*" LinkedInMessage : contains
    LinkedInConversation "1" --> "*" OutreachItem : follows up in
    LinkedInConversation "*" --> "1" Profile : scoped to
    OutreachItem "*" --> "1" Profile : scoped to
    LinkedInSync "*" --> "1" Profile : per type
```

Nothing in outreach is ever sent by a background job: `status` leaves `DRAFT`
only inside a human-initiated request, and `draftBody` and `finalBody` are kept
separately as the audit trail.

### 4.6 Operations and automation

```mermaid
classDiagram
    direction LR

    class Setting {
        <<entity>>
        +String key
        +String value
    }
    class OutboxEvent {
        <<entity>>
        +String eventType
        +Json payload
        +String entityId
        +String entityType
        +DateTime deliveredAt
        +Int attempts
        +String lastError
        +Boolean deadLettered
        +DateTime nextRetryAt
        +DateTime lockedUntil
    }
    class SchedulerLease {
        <<entity>>
        +String leaseKey
        +String instanceId
        +DateTime acquiredAt
        +DateTime expiresAt
        +DateTime heartbeatAt
        +LeaseStatus status
    }
    class EmergencyKillSwitch {
        <<entity>>
        +Boolean enabled
        +String enabledBy
        +DateTime enabledAt
        +String reason
    }
    class AutomationSchedule {
        <<entity>>
        +Boolean enabled
        +Boolean allowSubmit
        +Int cadenceMinutes
        +String timezone
        +Float minScore
        +Int maxPerRun
        +Int dailyLimit
        +Boolean requireResearch
        +Int version
        +DateTime nextRunAt
    }
    class AutomationRun {
        <<entity>>
        +String source
        +String status
        +String idempotencyKey
        +String activeKey
    }

    AutomationSchedule "1" --> "1" Profile : policy for
    AutomationRun "*" --> "1" Profile : runs for
    AutomationRun "1" --> "*" Application : dispatches
```

### 4.7 Enumerations

```mermaid
classDiagram
    direction LR

    class AppStatus {
        <<enumeration>>
        QUEUED
        PREPARING
        FILLING
        NEEDS_INPUT
        NEEDS_HUMAN
        REVIEW
        SUBMITTING
        SUBMITTED
        FAILED
        CANCELLED
    }
    class LeadStatus {
        <<enumeration>>
        NEW
        SHORTLISTED
        REJECTED
        APPLIED
        EXPIRED
    }
    class Outcome {
        <<enumeration>>
        IN_PROGRESS
        REJECTED
        GHOSTED
        WITHDRAWN
        OFFER
        ACCEPTED
        DECLINED
    }
    class FieldKind {
        <<enumeration>>
        TEXT
        TEXTAREA
        EMAIL
        PHONE
        URL
        NUMBER
        DATE
        SELECT
        MULTISELECT
        RADIO
        CHECKBOX
        CHECKBOX_GROUP
        FILE
        UNKNOWN
    }
    class AnswerSource {
        <<enumeration>>
        USER
        PROFILE
        INFERRED
    }
    class AnswerScope {
        <<enumeration>>
        GLOBAL
        PER_COMPANY
    }
    class FactKind {
        <<enumeration>>
        TEXT
        BOOLEAN
        NUMBER
        DATE
        ENUM
        LIST
    }
    class SensitivePolicy {
        <<enumeration>>
        USE_STORED
        DECLINE
        ASK_EACH_TIME
    }
    class WorkMode {
        <<enumeration>>
        ON_SITE
        HYBRID
        REMOTE
    }
```

```mermaid
classDiagram
    direction LR

    class ContactRole {
        <<enumeration>>
        TALENT
        ENGINEERING
        OTHER
    }
    class OutreachChannel {
        <<enumeration>>
        CONNECTION_NOTE
        DIRECT_MESSAGE
        INMAIL
    }
    class OutreachStatus {
        <<enumeration>>
        DRAFT
        APPROVED
        SENDING
        SENT
        FAILED
        SKIPPED
    }
    class OutreachType {
        <<enumeration>>
        COLD
        REPLY
        FOLLOW_UP
    }
    class SyncType {
        <<enumeration>>
        CONNECTIONS
        MESSAGES
    }
    class SyncStatus {
        <<enumeration>>
        PENDING
        RUNNING
        COMPLETED
        FAILED
        TIMEOUT
    }
    class LinkedInConnectionStatus {
        <<enumeration>>
        NOT_CONNECTED
        WAITING_FOR_SIGN_IN
        CONNECTED
        CHALLENGE_REQUIRED
        REAUTH_REQUIRED
    }
    class LeaseStatus {
        <<enumeration>>
        ACTIVE
        EXPIRED
        RELEASED
    }
    class BudgetWindow {
        <<enumeration>>
        DAILY
        WEEKLY
        MONTHLY
    }
    class ValidationCategory {
        <<enumeration>>
        LOCATION
        WORK_MODE
        SALARY
        EXPERIENCE
        BUDGET
        DUPLICATE
        COMPANY_BLACKLIST
        COMPANY_LIMIT
        JOB_EXPIRY
        PROFILE_COMPLETENESS
        EMERGENCY_KILL_SWITCH
        PROFILE_NOT_FOUND
    }
    class CircuitState {
        <<enumeration>>
        CLOSED
        OPEN
        HALF_OPEN
    }
    class RateLimitType {
        <<enumeration>>
        REQUESTS_PER_MINUTE
        REQUESTS_PER_HOUR
        REQUESTS_PER_DAY
    }
    class ResearchStatus {
        <<enumeration>>
        PENDING
        IN_PROGRESS
        COMPLETED
        FAILED
        SKIPPED
    }
    class CoverNoteSource {
        <<enumeration>>
        RESEARCH
        GENERIC
        USER
    }
```

### 4.8 Persistence invariants

- Every candidate-owned row is reachable from `Profile`; API routes re-check
  ownership rather than trusting an id from the URL.
- `Application` is unique on `(profileId, jobId)`: one application per job per
  candidate, enforced by the database.
- `JobLead` is unique on `(profileId, url)` and `(profileId, postingId)`.
- Lead decisions never mutate `CatalogPosting`; shared employer data and
  personal decisions are separate tables.
- `Application.reconciliationRequired` is the "may have submitted" flag. While
  set, retries are blocked until a human reconciles the outcome.
- JSON columns (`fieldPlan`, `progress`, `report`, `evidence`, `vector`,
  `insertions`, …) are typed by the server code that writes them, not by
  Postgres.

---

## 5. Core workflows

### 5.1 Discovery pipeline

`findJobs` is shaped as **plan → read → filter → score**:

1. Build a search plan from the profile: role titles, country, seniority.
2. Read every target company through the crawler that fits its site.
3. Screen postings into leads through one intake funnel.
4. Score lexically, then deep-score the top unread leads with the model.

```mermaid
flowchart TD
    Start(["Find jobs for me"]) --> Plan["buildSearchPlan<br/>role titles, country, seniority"]
    Plan --> Companies["topCompanies<br/>ranked by compensation ceiling"]
    Companies --> Loop{"For each company<br/>within cooldown?"}

    Loop -->|recently crawled| Skip["Record as recently crawled"]
    Loop -->|due| Source["source.fetchJobs(handle, hints)"]

    Source --> Kind{"Source type"}
    Kind -->|board API| Board["Greenhouse / Lever / Ashby / Workable"]
    Kind -->|careers backend| Career["Workday, Eightfold, Google, Apple,<br/>Amazon, SmartRecruiters, SuccessFactors, …"]
    Kind -->|nothing better| Crawl["Headless careers-page crawl"]

    Board --> Postings["DiscoveredJob[]"]
    Career --> Postings
    Crawl --> Postings

    Postings --> Catalog["CatalogPosting upsert<br/>content hash, availability, evidence"]
    Catalog --> Intake["leadIntake.admit()"]
    Intake --> Screen["screening rules<br/>age, country, seniority, domain, plan, duplicates"]
    Screen -->|rejected| Tally["Tally rejection + example titles"]
    Screen -->|kept| Lex["lexical score<br/>+ score reasons"]
    Lex --> Lead["JobLead NEW"]

    Lead --> Deep{"Top N unread leads<br/>deepScoreTop"}
    Deep -->|yes| Model["Model read of description<br/>+ profile + preference summary"]
    Model --> Blend["Blend lexical and model scores"]
    Deep -->|no| Keep["Lexical score only"]
    Blend --> Done
    Keep --> Done

    Tally --> Report["JobSearchReport"]
    Skip --> Report
    Done --> Report
    Report --> Persist[("DiscoveryRun<br/>progress + report")]
    Persist --> UI(["Queue + source coverage in UI"])
```

Key properties:

- **One intake door.** "Find jobs" and "re-check boards" both call
  `leadIntake.admit`, so a rule added once applies everywhere.
- **Catalog first.** Postings are stored once per company; a candidate's lead
  points at the catalog row.
- **Resumable runs.** `DiscoveryRun.progress.boards` records per-company
  outcomes, so a restarted run reuses finished boards and re-reads only what is
  left.
- **Coverage is reported honestly.** Fetched before filtering, kept, duplicates,
  rejection reasons with example titles, and per-company errors all land in the
  report. Missing descriptions and query/detail limits are visible under
  *Source coverage*.
- **Stale locks self-heal.** The per-profile in-memory search lock has a
  30-minute TTL and is cleared at startup.

### 5.2 Discovery sequence

```mermaid
sequenceDiagram
    autonumber
    actor U as Candidate
    participant W as Web UI
    participant A as API
    participant F as findJobs
    participant S as Source crawler
    participant I as leadIntake
    participant Sc as Scoring
    participant L as LLM provider
    participant D as PostgreSQL

    U->>W: Find jobs for me (country)
    W->>A: POST /api/discovery/find
    A->>F: findJobs(profileId, options)
    F->>D: DiscoveryRun status=running
    loop each target company
        F->>S: fetchJobs(handle, hints)
        S-->>F: DiscoveredJob[]
        F->>I: admit(postings)
        I->>Sc: screen + lexical score
        Sc-->>I: keep or reject, with reasons
        I->>D: CatalogPosting upsert, JobLead createMany
    end
    F->>L: deep-score top unread leads
    L-->>F: assessment + reasons
    F->>D: update scores, DiscoveryRun report
    A-->>W: JobSearchReport
    W-->>U: Coverage report + triage queue
```

### 5.3 Application execution

`runApplication` has four readable stages: **reach the form → read the posting
→ walk the application → review and submit**.

```mermaid
sequenceDiagram
    autonumber
    actor U as Candidate
    participant W as Web UI
    participant A as API
    participant Q as Queue
    participant R as Runner
    participant Ad as ATS adapter
    participant B as Chromium
    participant Res as Resolver
    participant Bank as Answer bank
    participant L as LLM
    participant D as PostgreSQL

    U->>W: Apply (lead or pasted URL)
    W->>A: POST /api/applications
    A->>D: Application QUEUED, executionRequested
    A->>Q: wake worker
    Q->>D: claim executionOwner, clear retry
    Q->>R: runApplication(id)
    R->>D: status PREPARING
    R->>B: newPage(profileId)
    R->>Ad: openApplicationForm(page, url)
    Ad-->>R: form ready or NeedsHumanError
    R->>Ad: readJobMeta(page)
    R->>D: update Job company/title/location/ats

    loop wizard steps until final control
        R->>Ad: settle + extractForm
        Ad-->>R: FormField[]
        R->>Res: resolveFields(fields)
        Res->>Bank: exact / canonical / fuzzy lookup
        alt answered from profile, rule or bank
            Bank-->>Res: ResolvedAnswer
        else model needed
            Res->>L: inferAnswers / generateEssay
            L-->>Res: answer, refusal, or low confidence
        end
        Res-->>R: answers + gaps
        alt gap
            R->>D: PendingQuestion + NEEDS_INPUT
            R->>W: SSE event
            W->>U: question popup
            U->>W: answer (+ remember)
            W->>A: POST /api/applications/:id/answers
            A->>R: release parked promise
            R->>D: persist answer, status FILLING
        end
        R->>B: fill fields
        R->>Ad: beforeAdvance if needed
        R->>B: press Next / Continue / Submit
    end

    R->>D: status REVIEW (unless autopilot)
    R->>W: SSE review event
    U->>W: approve
    W->>A: POST /api/applications/:id/review
    A->>R: release review promise
    R->>Ad: submit(page)
    Ad-->>R: CONFIRMED / REJECTED / UNKNOWN
    alt confirmed
        R->>D: SUBMITTED + confirmation
    else unknown or may-have-submitted
        R->>D: NEEDS_HUMAN + reconciliationRequired
    end
    R-->>W: SSE events throughout
```

Failure handling in the runner:

| Situation | Result |
|---|---|
| Human declines a wall | `SetAsideError`; status already recorded; not a failure |
| Submit may have gone through | `NEEDS_HUMAN`, `reconciliationRequired = true`, no retry |
| Posting is gone | Application and dead posting removed |
| Ordinary error | `FAILED` + `blockedReason` + attempt count; retryable messages are scheduled with backoff |
| Browser died | Explained as a page/context/browser closure with a recovery hint |

### 5.4 Wizard step loop

`walkApplication` is the only part that knows about steps. Each iteration is:
clear walls and prompts, read the screen, resolve, fill, advance, verify.

```mermaid
flowchart TD
    Loop(["Next iteration"]) --> Bounds{"Iteration and time<br/>budgets OK?"}
    Bounds -->|no| GiveUp["Throw: going in circles or over budget"]
    Bounds -->|yes| Settle["settle(page)<br/>redirect chains finish"]
    Settle --> Wall{"Login, account, email<br/>or on-screen CAPTCHA?"}
    Wall -->|yes| Pause["pauseForHuman()<br/>park, announce, wait"]
    Pause -->|human cleared| AfterWall["adapter.afterWall()<br/>clear handled prompts"]
    AfterWall --> Loop
    Pause -->|declined| Abandoned(["ABANDONED"])

    Wall -->|no| Inline{"Inline account creation?"}
    Inline -->|yes| AskPassword["Ask for password<br/>fill saved email/password"]
    AskPassword --> Loop
    Inline -->|no| Autofill{"Autofill prompt?"}
    Autofill -->|yes| Handle["handleAutofillPrompt()<br/>take employer parser offer"]
    Handle --> Loop

    Autofill -->|no| Read["readStepFields()<br/>extract controls"]
    Read --> Files{"Resume / cover<br/>file inputs?"}
    Files -->|yes| Attach["Attach files, wait for parse"]
    Attach --> Reread1["REREAD same step"]
    Reread1 --> Loop

    Files -->|no| Resolve["resolveStepAnswers()<br/>ladder per field"]
    Resolve --> Fill["Fill everything answerable"]
    Fill --> Cascade{"Dependent dropdown<br/>needs a reread?"}
    Cascade -->|yes| Reread2["REREAD same step"]
    Reread2 --> Loop

    Cascade -->|no| Gaps{"Any unanswered<br/>required fields?"}
    Gaps -->|yes| Ask["askAboutGaps()<br/>popup, park, remember"]
    Ask --> FillAsked["Fill the human's answers"]
    FillAsked --> StillUnfilled{"Still unfilled?"}
    Gaps -->|no| StillUnfilled
    StillUnfilled -->|yes| PauseFields["pauseForRequiredFields()"]
    StillUnfilled -->|no| Advance["advanceStep()<br/>find forward control, press, fingerprint page"]
    Advance -->|changed| Continue(["CONTINUE"])
    Advance -->|no change| Recover["recoverNavigation()<br/>report page's own complaint"]
    Recover --> Loop
    Continue --> Loop
```

Movement is judged on a fingerprint of path + visible heading + field labels,
because a single-page app keeps the same URL for every step. When nothing moves,
the page's own complaint is reported, including native constraint messages that
render no markup.

### 5.5 Answer resolution ladder

Every field walks the same ladder, cheapest and most trustworthy first, and
stops at the first rung that produces an answer.

```mermaid
flowchart TD
    Field(["FormField"]) --> Session{"Answered in this run?"}
    Session -->|yes| UseSession["USER answer"]
    Session -->|no| Auto{"Auto-answer rule?<br/>referral source, age check, …"}
    Auto -->|yes| UseAuto["RULE"]
    Auto -->|no| History{"Saved work or<br/>education history?"}
    History -->|yes| UseHistory["PROFILE"]
    History -->|no| Canon{"Canonical key?"}
    Canon --> Profile{"Structured profile<br/>has the value?"}
    Profile -->|yes| UseProfile["PROFILE"]
    Profile -->|no| Sensitive{"Demographic / EEO?"}
    Sensitive -->|stated| UseStated["PROFILE: you recorded it"]
    Sensitive -->|decline option| Decline["SKIPPED: decline to self-identify"]
    Sensitive -->|optional| Blank["SKIPPED: left blank"]
    Sensitive -->|required, no option| PolicyGap["GAP: POLICY"]

    Canon --> Fact{"Stored fact for<br/>canonical key?"}
    Fact -->|yes| UseFact["RULE"]
    Fact -->|no| WorkAuth{"Work authorization<br/>rule can decide?"}
    WorkAuth -->|yes| UseAuth["RULE"]
    WorkAuth -->|no| Essay{"Company-specific<br/>essay and required?"}
    Essay -->|yes| Generate["Generate fresh essay<br/>or use pre-made cover letter"]
    Generate -->|text| UseGenerated["GENERATED"]
    Generate -->|failed| Bank
    Essay -->|no| Bank{"Answer bank:<br/>exact, canonical or fuzzy?"}

    Bank -->|hit| UseMemory["MEMORY_EXACT / MEMORY_FUZZY"]
    Bank -->|miss| Model["Model: derive, never invent<br/>batched across fields"]
    Model --> Confident{"answerable and<br/>confidence >= threshold?"}
    Confident -->|yes| UseInferred["INFERRED"]
    Confident -->|no| AskHuman["GAP: NO_MATCH / LOW_CONFIDENCE<br/>popup with best guess"]
```

The default threshold is `ANSWER_CONFIDENCE_THRESHOLD=0.82`; answer-bank reuse
requires `MEMORY_REUSE_THRESHOLD=0.86`.

### 5.6 Human-in-the-loop gates

Three gates share one shape: park on a promise, announce what is wanted, keep
the browser page exactly as it is, and let either the person or the page itself
end the wait.

```mermaid
sequenceDiagram
    autonumber
    participant R as Run
    participant G as Human gate
    participant D as PostgreSQL
    participant W as Web UI
    actor U as Candidate
    participant P as Employer page

    R->>G: question / wall / review reached
    G->>D: park promise key
    G->>D: status NEEDS_INPUT, NEEDS_HUMAN or REVIEW
    G->>W: SSE event + notification
    W->>U: popup, banner or review card
    U->>P: optionally fixes the page directly
    P-->>G: clearance watcher sees the wall gone
    U->>W: or answers / approves / cancels
    W->>G: POST answer, continue or review
    G->>D: release promise
    alt approved or cleared
        G-->>R: carry on
    else cancelled
        G-->>R: stop, status CANCELLED
    end
```

While waiting, the run gives back its browser slot (`whileWaitingOnHuman`), so
other applications proceed in other tabs. The page is left open on purpose:
captcha tokens are bound to the page instance, and re-driving forty dropdowns
to get back would be slow and fragile.

### 5.7 Submission safety

The last few feet are irreversible, so the rules are strict:

```mermaid
stateDiagram-v2
    [*] --> Filled : wizard reached the end
    Filled --> ReviewGate : requiresReview = true
    Filled --> Preflight : autopilot

    ReviewGate --> Preflight : approved
    ReviewGate --> Cancelled : declined
    ReviewGate --> Manual : candidate submits in the browser

    Preflight --> Blocked : CAPTCHA, unmapped end, or required errors
    Preflight --> Submitting : budget and lock OK
    Submitting --> Confirmed : adapter reports CONFIRMED
    Submitting --> NeedsHuman : REJECTED or UNKNOWN
    Submitting --> NeedsHuman : exception after click

    Manual --> Confirmed : confirmation detected
    Confirmed --> [*]
    NeedsHuman --> [*] : reconciliationRequired
    Blocked --> [*]
    Cancelled --> [*]
```

Hard guarantees:

- `withSubmitLock` serializes submissions; `enforceSubmitBudget` enforces
  `MAX_SUBMITS_PER_HOUR`.
- Setting `SUBMITTING` also sets `reconciliationRequired` in the same guarded
  update. A crash after the click therefore surfaces as `NEEDS_HUMAN`, never
  as a silent retry.
- `SUBMITTED` is written only with positive confirmation on the page
  (`markSubmitted`). `UNKNOWN` becomes `NEEDS_HUMAN`.
- The database transition guard (`lib/applicationTransitions.ts`) applies the
  allowed-source-state matrix to every `update`, `updateMany` and `upsert` on
  `Application`, atomically in SQL.

### 5.8 Application state machine

The authoritative transition matrix is `lib/applicationTransitions.ts`. It is
expressed here for people; the code is expressed for Postgres.

```mermaid
stateDiagram-v2
    [*] --> QUEUED : created from a lead or pasted URL
    QUEUED --> PREPARING : worker claims
    QUEUED --> FAILED : kill switch or budget blocks
    QUEUED --> CANCELLED : withdrawn before start
    PREPARING --> FILLING : first step read
    PREPARING --> QUEUED : released
    FILLING --> FILLING : step advanced
    FILLING --> NEEDS_INPUT : question refused
    NEEDS_INPUT --> FILLING : answers submitted
    FILLING --> REVIEW : end reached, review required
    FILLING --> NEEDS_HUMAN : wall or unconfirmed handoff
    NEEDS_HUMAN --> QUEUED : candidate resumes
    NEEDS_HUMAN --> REVIEW : candidate approves
    REVIEW --> SUBMITTING : approved
    REVIEW --> NEEDS_INPUT : more answers needed
    REVIEW --> NEEDS_HUMAN : blocked
    SUBMITTING --> SUBMITTED : confirmation seen
    SUBMITTING --> NEEDS_HUMAN : unconfirmed outcome
    SUBMITTED --> [*]
    FAILED --> QUEUED : retry scheduled
    CANCELLED --> [*]
```

`SUBMITTED`, `FAILED` and `CANCELLED` are terminal for a run, but a retry or a
manual restart can move `FAILED`/`CANCELLED` back to `QUEUED`. Rows with
`reconciliationRequired = true` cannot leave `NEEDS_HUMAN`/`SUBMITTING` until a
human reconciles them.

### 5.9 Automation scheduling

The automation subsystem turns a per-profile policy into queued applications.

```mermaid
flowchart TD
    Cron(["worker tick every 5s"]) --> Due["enqueueDueSchedules()"]
    Due --> Find{"Schedule enabled<br/>and nextRunAt <= now?"}
    Find -->|no| Idle(["nothing to do"])
    Find -->|yes| Tx["Transaction:<br/>advance nextRunAt with version check"]
    Tx --> Active{"An activeKey run<br/>already exists?"}
    Active -->|yes| Coalesce["Skip: missed occurrences coalesce"]
    Active -->|no| Create["AutomationRun QUEUED<br/>idempotency key per occurrence"]
    Create --> Pick["processAutomationRun()<br/>claim QUEUED -> RUNNING"]
    Pick --> Discover["findJobs(catalogOnly)"]
    Discover --> Candidates["NEW leads, score >= minScore,<br/>board has an adapter"]
    Candidates --> Validate["validateApplicationEligibility()<br/>+ no interview at this company"]
    Validate --> Reserve["Row-lock schedule, re-check version,<br/>maxPerRun and daily limit"]
    Reserve --> App["Create Application<br/>requiresReview = !allowSubmit"]
    App --> Decision["AutoApplyDecision audit row"]
    Decision --> Dispatch["AutomationRun DISPATCHED"]
    Dispatch --> Finish["finishDispatchedRuns()<br/>all apps settled -> COMPLETED"]
```

`AutomationRun` lifecycle:

```mermaid
stateDiagram-v2
    [*] --> QUEUED : manual request or due schedule
    QUEUED --> RUNNING : worker claims
    RUNNING --> DISPATCHED : applications queued
    DISPATCHED --> COMPLETED : all applications settled
    RUNNING --> FAILED : policy changed or error
    QUEUED --> FAILED : policy changed or error
```

A unique `activeKey = profileId` serializes manual clicks and scheduled
occurrences per person; a unique `idempotencyKey` makes each occurrence
exactly-once.

### 5.10 Worker election, lease and recovery

```mermaid
sequenceDiagram
    autonumber
    participant A as API process
    participant W1 as Worker A
    participant W2 as Worker B
    participant D as PostgreSQL

    A->>W1: startApplicationWorker()
    W1->>D: try acquire application-worker lease (TTL 60s)
    D-->>W1: acquired
    W2->>D: try acquire same lease
    D-->>W2: held, retry in 5s
    loop every 20s
        W1->>D: renew lease + heartbeat
    end
    W1->>D: move stale SUBMITTING to NEEDS_HUMAN
    W1->>D: recoverInterruptedRuns()
    W1->>W1: ready, start queue/automation/outbox timers

    Note over W1: process crashes
    Note over D: lease expires after up to 60s
    W2->>D: acquire expired lease
    W2->>D: recover abandoned executionOwner rows
    Note over W2: uncertain or blocked rows become NEEDS_HUMAN,<br/>safe rows requeue, commands are failed
```

Recovery is deliberately conservative: a run that might have submitted is
never requeued automatically. It is marked `NEEDS_HUMAN` with a reason saying
so.

### 5.11 Authentication and request authorization

```mermaid
sequenceDiagram
    autonumber
    actor U as Candidate
    participant W as Web UI
    participant H as Fastify hooks
    participant Auth as Auth routes
    participant D as PostgreSQL

    U->>W: sign in
    W->>Auth: POST /api/auth/login
    Auth->>D: find user, verify scrypt hash
    Auth->>D: create Session (opaque 32-byte token)
    Auth-->>W: httpOnly cookie ja_session
    W->>H: request /api/* with cookie
    H->>D: lookup session, expiry, user
    alt public route
        H-->>W: allow
    else signed in
        H-->>W: allow, route calls requireProfile()
    else no session
        H-->>W: 401 AUTH_REQUIRED
    end
```

Public endpoints are exactly `/api/auth/*` (except the authenticated inner
routes), `/api/health`. Everything else is protected by default. Route handlers
that address rows by id also call `owned*` helpers, which return the row or
null; the response is 404, not 403, so an id's existence is not confirmed.

---

## 6. Subsystem deep dives

### 6.1 Browser automation

`browser/session.ts` owns one persistent Chromium context per profile id
(`profile-<id>`), plus a `public` context for unauthenticated discovery. The
profile directory persists cookies, so the candidate signs in once per site, not
once per application.

Notable implementation details:

- Contexts are cached in a map with launch de-duplication; a dead context is
  dropped on `close`.
- Error messages translate raw Playwright failures into actionable ones
  (missing Chromium, singleton profile lock, missing system libraries, startup
  timeout).
- An init script shims `__name` because esbuild/tsx rewrites arrow functions with
  `keepNames`, which throws inside `page.evaluate`.
- `openForm.ts` waits for *visible fillable controls*, not a `<form>` tag,
  because modern boards render bare React inputs and interstitials may replace
  the document entirely.
- `blockers.ts` classifies CAPTCHA, login walls, account creation, email
  verification, assessments and unknown interruptions.
- `steps.ts` computes the page fingerprint and finds the forward control;
  "Back" is never pressed and only a clearly final control is treated as Submit.
- Screenshots and filled-form HTML are stored as `Artifact` rows and served
  through ownership-checked static routes.

### 6.2 ATS adapter layer

The adapter contract is small on purpose; the generic extractor and fill engine
do the heavy lifting.

```mermaid
classDiagram
    direction LR

    class AtsAdapter {
        <<interface>>
        +String id
        +String notes
        +Boolean alwaysReview
        +Int stepChangeTimeoutMs
        +matches(url) Boolean
        +detectForm(scope) Boolean
        +openApplicationForm(page, url) Promise
        +readJobMeta(scope) JobMeta
        +settle(scope) Promise
        +extractForm(scope) FormField[]
        +fileInputs(fields) FileInputs
        +beforeAdvance(scope) Promise
        +afterWall(page, formUrl) Promise
        +isFinalStep(scope) Boolean
        +submit(scope) SubmitResult
        +attachFile(scope, field, path) Promise
    }
    class JobMeta {
        <<value>>
        +String company
        +String title
        +String location
        +String descriptionText
    }
    class SubmitResult {
        <<union>>
        CONFIRMED
        REJECTED
        UNKNOWN
    }
    class GenericAdapter
    class GreenhouseAdapter
    class LeverAdapter
    class AshbyAdapter
    class WorkableAdapter
    class WorkdayAdapter
    class SuccessFactorsAdapter
    class OtherAdapters
    note for OtherAdapters "17 more adapters"

    AtsAdapter <|.. GenericAdapter
    AtsAdapter <|.. GreenhouseAdapter
    AtsAdapter <|.. LeverAdapter
    AtsAdapter <|.. AshbyAdapter
    AtsAdapter <|.. WorkableAdapter
    AtsAdapter <|.. WorkdayAdapter
    AtsAdapter <|.. SuccessFactorsAdapter
    AtsAdapter <|.. OtherAdapters
    AtsAdapter --> JobMeta : reads
    AtsAdapter --> SubmitResult : reports
```

Registered adapters, in match order (generic last, it matches everything):
greenhouse, lever, ashby, workable, okta, google, microsoft, apple, workday,
smartrecruiters, rippling, turbohire, oracleHcm, jobvite, deShaw, icims,
linkedin, successfactors, generic.

`ats/resolve.ts` and `ats/embedded.ts` detect when a company careers page is
really a known ATS in disguise (directly or in an iframe) and route the run to
the real adapter instead of driving the page around it.

### 6.3 Resolver and answer bank

`engine/resolver.ts` produces a `Resolution` per field: either an answer with a
source, confidence and rationale, or a gap with a reason and a best guess.

Sources surfaced to the UI: `PROFILE`, `RULE`, `MEMORY_EXACT`, `MEMORY_FUZZY`,
`GENERATED`, `INFERRED`, `USER`, `SKIPPED`.

The answer bank (`engine/answerBank.ts` + `Answer` rows) stores a sparse lexical
vector per answer and matches by canonical key, exact normalized label, or
cosine similarity above the reuse threshold. Option-set compatibility is
checked before reuse: a remembered `["Go", "TypeScript"]` must map onto the new
form's options. `PER_COMPANY` scope prevents essays being recycled across
employers.

`llm/inferAnswer.ts` receives only what the free rungs missed, batched into one
call per step, with the candidate context rendered by
`llm/candidateContext.ts`. The model is instructed that refusing is the correct
answer when the information is not actually there.

### 6.4 LLM layer

```mermaid
classDiagram
    direction LR

    class LlmProvider {
        <<interface>>
        +String id
        +modelFor(task) String
        +generate(args) Promise
        +listModels() String
        +describeError(err) String
    }
    class GenerateArgs {
        <<value>>
        +String task
        +String system
        +String prompt
        +Schema schema
        +Int maxTokens
    }
    class AnthropicProvider {
        -String apiKey
        -String model
        -String cheapModel
    }
    class GeminiProvider {
        -String apiKey
        -String model
        -String cheapModel
    }
    class SubqProvider {
        -String apiKey
        -String baseUrl
        -String model
        -String cheapModel
    }
    class LlmClient {
        <<module>>
        +generate(args)
        +provider()
        +isConfigured()
        +resetProvider()
        +describeLlmError(err)
    }
    class LlmUnavailableError {
        <<exception>>
        +Boolean retryable
        +Boolean isDailyCap
        +Int retryDelayMs
    }
    class UsageTracker {
        <<module>>
        +record usage
    }

    LlmProvider <|.. AnthropicProvider
    LlmProvider <|.. GeminiProvider
    LlmProvider <|.. SubqProvider
    LlmClient --> LlmProvider : chooses one
    LlmClient --> LlmUnavailableError : classifies
    AnthropicProvider --> UsageTracker : records
    GeminiProvider --> UsageTracker : records
    SubqProvider --> UsageTracker : records
    LlmClient --> GenerateArgs : takes
```

- Provider selection: explicit `LLM_PROVIDER` (`gemini`, `anthropic` or
  `subq`), else inferred from whichever key exists, in the order
  Gemini → SubQ → Anthropic.
- SubQ is OpenAI-compatible REST (`POST /chat/completions`, `GET /models`),
  base URL `SUBQ_BASE_URL` (default `https://api.subq.ai/v1`). Savant
  (`subq-savant-1.4`) generates text; structured output requires a root
  object with every property required and `additionalProperties: false`, so
  Zod output is normalized before sending and re-validated after.
- Retry policy is centralized: exponential delays with jitter, a 60-second cap,
  respect for provider-supplied delays, no retry for a refusal (`null`), a
  non-retryable error, or a daily cap.
- The provider is memoized, and reset when settings change.
- Two model slots: the strong model writes submitted text and decides grounded
  vs unsupported resume keywords; the cheap model handles high-volume judgement.

### 6.5 Resume tailoring

```mermaid
flowchart LR
    Job["Job description"] --> Extract["Extract keywords"]
    Resume["Base resume + profile material"] --> Analyze["Model call 1:<br/>covered / grounded / unsupported"]
    Extract --> Analyze
    Analyze -->|grounded, with quoted evidence| Rewrite["Model call 2:<br/>rewrite using only grounded keywords"]
    Analyze -->|unsupported| Gaps["Reported as honest gaps"]
    Analyze -->|covered| Keep["Already demonstrated, left alone"]
    Rewrite --> Check["Check output:<br/>unsupported must be absent<br/>unless originally present"]
    Check -->|violation| Loud["Report loudly, do not ship quietly"]
    Check -->|clean| Render["Render single-column DOCX + TXT"]
    Render --> Store[("TailoredResume<br/>insertions, unsupported, covered, coverage")]
```

The two calls are separate on purpose: the rewrite step never sees the
unsupported list, only the grounded one. The output is then checked against the
allow-list.

### 6.6 Discovery sources and scoring

Sources implement a common crawler contract (`sources/types.ts`) and are
registered by id. Two families:

- `sources/boards/*` — public ATS board APIs (Greenhouse, Lever, Ashby,
  Workable).
- `sources/careerSites/*` — company careers backends (Workday, Eightfold,
  Google, Apple, Amazon, Meta, Microsoft-adjacent, SmartRecruiters,
  SuccessFactors, Oracle HCM, Jobvite, Rippling, Goldman Sachs, Atlassian,
  Radancy, Jibe, myNextHire, de Shaw, LinkedIn, plus a generic careers page
  crawler and JSON-LD posting reader).

Scoring is layered:

1. **Screening** (`screening.ts`) rejects on age, domain, seniority, country,
   title plan and duplicates.
2. **Lexical score** (`scoring.ts`, `lexicalScoring.ts`) weighs title/description
   terms against the profile, preferences and learned `PreferenceSignal` rows.
   Keyword-only scores are pulled toward the middle so they stay under 70.
3. **Model score** (`deepScore.ts`, `modelScoring.ts`) reads the description
   with profile context. A company gets at most 3 model reads per pass, and
   off-role titles are skipped.
4. **Blending** (`scoreBlending.ts`) combines them; only a model read can rank a
   job as a strong match.

Learning (`signalLearning.ts`, `decisionHistory.ts`) turns accept/reject
decisions into explicit, inspectable weighted terms. A typed rejection reason
pushes its terms about three times harder; step size decays with evidence, and
weights are clamped so no single word becomes a veto.

### 6.7 Web UI

Next.js App Router with React 19. Data flow:

- `lib/api.ts` is the single fetch wrapper: credentials included, JSON content
  type only when a body exists, `ApiError` with `code`/`status`/`requestId`,
  automatic redirect to `/signin` on `AUTH_REQUIRED`, rate-limit modal on 429.
- `contexts/ErrorContext.tsx` provides the global error display.
- Run events stream over SSE from `/api/applications/:id/stream`; the server
  replays up to 500 persisted events before live ones, with a 15-second
  heartbeat.
- Pages are organized around the candidate's workflow, not the backend modules:
  discover, one job, runs, settings, resume, tracker, retro, profile, answers,
  questions, watchlist.

### 6.8 Events and streaming

`lib/events.ts` is an in-process `EventEmitter` with two channels per event:
`event` (global) and `app:<id>` (per application). Every event is persisted as
`ApplicationEvent` first, then emitted, then mirrored to stdout so the CLI path
works without the UI. SSE handlers subscribe to `app:<id>`, replay history, and
unsubscribe on close.

---

## 7. API surface

All routes are under `/api`. The route modules register over 120 endpoints;
this table groups them by purpose and shows representative paths.
Authentication is required everywhere except the public auth and health
endpoints.

| Module | Representative endpoints | Purpose |
|---|---|---|
| `auth` | `GET /auth/me`, `POST /auth/register`, `POST /auth/login`, `POST /auth/logout`, `POST /auth/password`, `POST /auth/reset-request`, `POST /auth/reset-complete` | Session and credential lifecycle |
| `profile` | `GET/PUT /profile`, `GET /profile/autofill` | Candidate dossier |
| `resumeUpload` | `POST /resume`, `POST /resume/:id/default`, `GET /profile/extracted-info`, `POST /profile/re-extract` | Resume files and extraction |
| `facts` | `POST /facts`, `DELETE /facts/:id` | Standing facts |
| `answers` | `GET/POST /answers`, `PATCH/DELETE /answers/:id`, `GET /answers/:id/impact` | Answer bank |
| `preferences` | `GET/POST /preferences`, `DELETE /preferences/:id` | Learned/stated preference signals |
| `companies` | `GET /sources`, `GET/POST /companies`, `DELETE /companies/:id` | Watched employers |
| `companySearch` | `POST /discovery/company` | Resolve one company |
| `discovery` | `POST /discovery/find`, `GET /discovery/find/status`, `GET /discovery/progress`, `POST /discovery/recheck-leads`, `POST /discovery/rescore`, `POST /discovery/crawl`, `POST /discovery/refresh-postings`, `POST /discovery/employers`, `POST /discovery/seen` | Search and refresh pipeline |
| `leads` | `GET /leads`, `GET /leads/:id`, `POST /leads/:id/reject`, `POST /leads/:id/shortlist`, `POST /leads/:id/applied`, `POST /leads/:id/apply`, `POST /leads/apply-bulk`, `POST /leads/:id/rescore`, `POST /leads/rescore-all`, `GET /leads/audit`, `GET/POST/DELETE /leads/exclusions` | Triage queue and decisions |
| `applications` | `POST/GET /applications`, `GET /applications/:id`, `POST /applications/:id/start`, `POST /applications/:id/restart`, `POST /applications/:id/answers`, `POST /applications/:id/review`, `POST /applications/:id/continue`, `POST /applications/:id/outcome`, `PATCH /applications/:id/priority` | Run lifecycle and human gates |
| `stream` | `GET /applications/:id/stream` | SSE run events |
| `jobDetail` | `GET /jobs/:id` | The one-job join view |
| `questionQueue` | `GET /questions`, `POST /questions/answer`, `POST /questions/answers`, `POST /questions/reuse` | Pending questions from every run |
| `questionDrafts` | `POST /questions/:id/draft` | Ask the model for a draft |
| `resume` | `POST /resume/tailor`, `GET /resume/tailored`, `GET /resume/tailored/:id`, `POST /tracker/:id/resume` | Tailoring |
| `tracker` | `GET /tracker`, `PATCH /tracker/:id`, `POST /tracker/:id/rounds`, `PATCH/DELETE /rounds/:id`, `POST /rounds/:id/questions`, `PATCH/DELETE /questions/:id`, `POST /tracker/:id/lessons`, `GET /retrospective` | Outcomes, rounds, questions, lessons |
| `interviewPrep` | CRUD on `/interview-prep/banks`, `/questions`, `/rounds/:id/link`, `/rounds/:id/todos` | Prep banks and study items |
| `automation` | `GET/PUT /automation`, `POST /automation/run`, `POST /automation/pause` | Schedule policy |
| `settings` | `GET/PUT /settings`, `POST /settings/keys/:provider`, `PUT /settings/keys/:provider/active`, `POST /settings/keys/:provider/:id/test`, `POST /settings/keys/test`, `DELETE /settings/:key` | Live-editable keys |
| `overview` | `GET /overview`, `GET /models`, `GET /system` | Dashboard, model inventory, health |
| `admin` | `POST /admin/run-job-discovery`, `GET /admin/scheduler-status` | Operator triggers |
| `cleanup` | `POST /cleanup/jobs`, `GET /cleanup/jobs/stats` | Data hygiene |
| `research` | `GET /research/job/:jobId`, `POST /research/trigger`, `GET /research/:researchId` | Company research |
| `connections` | `GET /linkedin/connections`, `POST /linkedin/connections/:id/close`, `POST /linkedin/connections/messages` | Outreach (registered but currently commented out in `routes.ts`) |
| `health` | `GET /health` | Liveness |

---

## 8. Data and persistence

- **Database**: PostgreSQL 14+, accessed through Prisma 6. The generated client
  lives in `generated/prisma` and is committed to the deployment artifact by
  generation at build/start (`prisma generate`).
- **Schema management**: `prisma db push` (`pnpm db:push`). There is no
  migration history directory; the schema file is the source of truth.
- **Extensions**: `applicationTransitions` is a Prisma client extension that
  rewrites `Application` writes into guarded SQL predicates.
- **JSON columns** carry flexible payloads: `fieldPlan`, `scoreReasons`,
  `progress`, `report`, `evidence`, `vector`, `insertions`, `options`, etc.
- **Files** (resume uploads, generated DOCX/TXT, screenshots, HTML captures) live
  on disk under the configured storage directory and are referenced by relative
  path from `ResumeFile`, `TailoredResume` and `Artifact` rows.
- **Retention**: application events are pruned after 14 days, outbox events
  after 7 days, by the worker's daily cleanup loops.
- **Queue = table**: there is no Redis or broker. `Application` rows with
  `status = QUEUED` and `executionRequested = true` are the queue; claiming is
  an atomic `updateMany` on `executionOwner`.

---

## 9. Security and multi-tenancy

| Concern | Mechanism | Location |
|---|---|---|
| Passwords | scrypt hashes, `scrypt$N$r$p$salt$hash` | `auth/passwords.ts` |
| Sessions | Opaque 32-byte token in an httpOnly cookie; server-side rows; 30-day expiry; max 5 per user | `auth/sessions.ts` |
| Authorization | `requireProfile` resolves the caller's dossier; `owned*` helpers for id-addressed rows; 404 instead of 403 | `auth/requireProfile.ts`, `auth/ownership.ts` |
| Static files | `preHandler` ownership check for `/artifacts/*` and `/files/resumes/*` | `app/http.ts`, `app/staticOwnership.ts` |
| Route default | Every `/api/*` path requires a session unless explicitly public | `app/http.ts` |
| Secrets at rest | AES-256-GCM with per-value random IV and PBKDF2-derived per-value key; optional `SECRET_ENCRYPTION_KEY` | `lib/encryption.ts`, `lib/secrets.ts` |
| Secret exposure | Saved keys are never returned to the browser, only masked previews | `routes/settings.ts` |
| CORS | Configured allowed origins, credentials enabled | `app/http.ts` |
| Rate limiting | Fastify rate-limit plugin registered at the app level | `app/http.ts` |
| Browser isolation | One persistent Chromium profile per profile id; a separate public context for anonymous crawling | `browser/session.ts` |
| CAPTCHAs | Detected, never solved; a human takes over the open page | `browser/captchaDetector.ts`, `engine/captchaHandler.ts` |
| Dangerous automation | Review gate, submit budget, kill switch, reconciliation flag | `engine/submission.ts`, `engine/submissionBudget.ts`, `engine/killSwitch.ts` |

Multi-tenancy is profile-scoped: every relevant table has `profileId`, and the
API derives that id from the session rather than accepting it from the client.

---

## 10. Reliability and operations

| Mechanism | What it protects | Where |
|---|---|---|
| **Worker lease** | One browser owner per database; safe API/worker split | `automation/workerLease.ts` |
| **Browser slots** | Fair concurrency; human waits don't hold capacity | `engine/slots.ts` |
| **Advisory + lease lock** | One scheduler discovery run at a time | `lib/distributedLock.ts` |
| **Transactional outbox** | Events survive a crash between state change and delivery; exponential backoff, dead-lettering, lease-based locking | `engine/outbox.ts` |
| **Transition guard** | Illegal `AppStatus` jumps are impossible, even in concurrent updates | `lib/applicationTransitions.ts` |
| **Reconciliation flag** | No automatic retry after a possible submit | `Application.reconciliationRequired` |
| **TTL sweep** | Stuck rows are classified per state; only safe states are failed back to retry | `lib/config.ts` `ttlByState`, `engine/applicationReliability.ts` |
| **Retry with backoff** | Transient network/rate-limit failures | `automation/policy.ts`, `scheduleRetry` |
| **Dead-letter queue** | Permanently failed applications and delivery events stay inspectable | `DeadLetterRecord`, `OutboxEvent.deadLettered` |
| **Submit budget** | Hard cap per hour and per application | `engine/submissionBudget.ts` |
| **Application budgets** | Daily/weekly/monthly per profile | `ApplicationBudget`, `engine/validation/budgetValidator.ts` |
| **Kill switch** | Immediately blocks new applications | `EmergencyKillSwitch`, `engine/killSwitch.ts` |
| **Circuit breaker** | Bad discovery sources stop being hammered | `SourceHealth`, `discovery/sources/http.ts` |
| **Rate-limit buckets** | Token-bucket per source | `RateLimitBucket` |
| **Job fingerprints** | Skip unchanged postings on incremental discovery | `JobFingerprint` |
| **Request ids** | Correlate client errors with server logs | `app/http.ts`, `app/errorHandler.ts` |
| **Graceful shutdown** | Stop new work, wait for in-flight submits, keep lease renewal until exit | `automation/workerRuntime.ts` |

Failure-state semantics worth remembering:

- `executionOwner` means a process is (or was) driving the row; recovery owns
  rows whose owner vanished.
- `executionRequested` means "in the queue"; it is cleared when a run settles.
- `nextRetryAt` delays the next attempt without losing the request.
- `attempts`/`retryCount` and `DeadLetterRecord` preserve history after a row
  stops being retried.

---

## 11. Configuration

Configuration is environment-first, with the model-provider values overridable
at runtime from the `settings` table (`llmProvider`, `anthropicApiKey`,
`geminiApiKey`, `subqApiKey`, `githubApiKey`) via getters on `config`, so a
saved key takes effect on the next request without a restart.

Groups:

| Group | Examples |
|---|---|
| Core | `DATABASE_URL`, `PORT` (8787), `TEST_DATABASE_URL`, `WEB_ORIGIN` |
| Browser | `HEADLESS` (false), `CHROMIUM_EXECUTABLE_PATH`, `BROWSER_PROFILE_DIR`, `ACTION_DELAY_MS` |
| Models | `LLM_PROVIDER`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `SUBQ_API_KEY`, `SUBQ_BASE_URL`, `ANTHROPIC_MODEL`, `ANTHROPIC_MODEL_CHEAP`, `GEMINI_MODEL`, `GEMINI_MODEL_CHEAP`, `SUBQ_MODEL`, `SUBQ_MODEL_CHEAP`, `LLM_CONCURRENCY` |
| Search | `FIRECRAWL_API_KEY`, `FIRECRAWL_BASE_URL`, `JOB_SEARCH_QUERIES`, `JOB_SEARCH_RESULTS_PER_QUERY` |
| Application policy | `REQUIRE_REVIEW`, `MAX_SUBMITS_PER_HOUR`, `MAX_APPLICATION_RETRIES`, `ANSWER_CONFIDENCE_THRESHOLD`, `MEMORY_REUSE_THRESHOLD`, `MAX_APPLICATION_STEPS`, `RUN_CONCURRENCY`, `PREP_CONCURRENCY`, `TAILOR_TIMEOUT_MS`, `RESUME_REUSE_THRESHOLD` |
| Auto-apply | `AUTO_APPLY_ENABLED`, `AUTO_APPLY_MIN_SCORE`, `AUTO_APPLY_MAX_PER_RUN` |
| Reliability | TTL overrides, `JOB_EXPIRY_DAYS`, scheduler lock/lease timings, human-gate timeout |
| Secrets | `SECRET_ENCRYPTION_KEY` |
| Email | Resend credentials |

A saved setting always wins over `.env`; the settings page labels values that
come from the environment.

---

## 12. Testing

- **Runner**: Vitest, in `apps/server/test/`.
- **Database**: real PostgreSQL. Integration tests truncate tables and refuse
  to run unless the database name ends in `_test`; `TEST_DATABASE_URL` is
  picked up automatically by the package script.
- **Browser**: real extractor and real fill engine against offline DOM
  replicas in `fixtures/` (Greenhouse and Lever, including react-select
  comboboxes, hidden file inputs, radio groups and captcha markers).
- **LLM**: stubbed in tests; no network and no API key required.
- **End to end**: `endToEnd.test.ts` drives a complete run against a real
  Postgres and real browser, including the pause-ask-remember loop, with only
  the model calls stubbed.
- **Coverage areas** (71 tests): auth/ownership/isolation, discovery and
  scoring, filters and title matching, form engine and wizard, openForm, queue
  and worker runtime, submission safety, distributed lock, outbox, TTL,
  resume service and tailoring, shared catalog, source coverage, cost tracking,
  settings, schema checks.

Run:

```bash
createdb job_applier_test
DATABASE_URL="postgresql://.../job_applier_test" pnpm db:push
pnpm --filter @ja/server test
```

---

## 13. Design decisions and trade-offs

1. **Postgres is the queue and the lock manager.** No broker to operate, and
   every state transition is transactional with the data it changes. The cost
   is polling (5 seconds) instead of push, and the need for leases to recover
   crashed workers.
2. **One worker owns the browser.** Chromium profiles allow a single instance,
   and parallel submission without a single owner is how double-submits happen.
   Concurrency is inside the owner via tabs and slots, not across processes.
3. **A persistent visible browser profile over headless automation.** A warmed
   profile passes invisible CAPTCHA far more often, and a wall is something the
   human can clear in the same window. `HEADLESS=false` is the documented
   default.
4. **The resolver refuses rather than guesses.** A paused run costs minutes; a
   fabricated answer on a legal or demographic question costs the candidate's
   credibility. The model is instructed that refusal is a valid output.
5. **Two model calls for resume tailoring.** Analysis and rewrite are
   separated so the rewrite never sees ungrounded keywords, then the output is
   checked against the allow-list.
6. **Explicit preference rows over an opaque ranking model.** Every learned
   weight is a row the candidate can read, edit or delete, and a rejection
   reason is inspectable.
7. **Catalog vs lead separation.** Shared employer postings are stored once;
   personal decisions are per-profile. This makes multi-user support and
   incremental discovery natural.
8. **Status and outcome are separate.** Automation progress and employer
   relationship are different facts; conflating them loses both.
9. **Reconciliation over retry.** Once a submit may have happened, a human
   confirms before anything else runs. A duplicate application is worse than a
   delayed one.
10. **Opaque server-side sessions over JWTs.** Signing out must actually end the
    session; deleting a row is not a request.

---

## 14. Deliberate non-goals

From the README and the code's own policy:

- Solving CAPTCHAs, via a service or otherwise.
- Guessing demographic answers; the default is declining to self-identify.
- Inventing facts in cover letters, essays or resume keywords.
- Applying through LinkedIn Easy Apply or Indeed (terms prohibit automation).
- Claiming a submission it cannot see confirmed.
- Re-showing a lead the candidate already decided on.

---

## 15. Glossary

| Term | Meaning |
|---|---|
| **Lead** | A discovered posting, per candidate, before a decision. `JobLead`. |
| **Catalog posting** | Shared employer data for a posting, independent of any candidate. |
| **Application** | One candidate's attempt to apply to one job. `Application`. |
| **Run** | One execution of an application through the browser engine, or one `AutomationRun` for scheduled discovery. |
| **Adapter** | Per-ATS knowledge for opening, reading and submitting a form. |
| **Field plan** | The audit trail of every field discovered and what was filled into it. |
| **Gap** | A field the resolver refuses to answer, with a reason and optional suggestion. |
| **Human gate** | A parked run waiting on the candidate: question, wall, or review. |
| **Autopilot** | An application with `requiresReview = false`; it still stops for things only a human can do. |
| **Reconciliation** | A human confirming whether a possibly-submitted application actually went through. |
| **Deep score** | A model read of a posting's description, as opposed to the lexical prior. |
| **Answer bank** | The persistent memory of answered questions, matched by key, label or similarity. |
| **Worker lease** | The database row that elects one browser-owning process. |
| **Outbox** | The transactional event table delivered by the worker. |
