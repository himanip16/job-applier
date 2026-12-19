# Closed job cleanup

A job posting that is no longer available (404/410, bounced redirect, expired
`validThrough`, or closed text on its page) is **always deleted**, never kept
with a "closed" marker.

## Detection

`apps/server/src/discovery/postingStatus.ts` classifies a URL as `open`,
`closed` or `unknown`:

- `404`/`410` -> `closed`
- Redirect away from the posting (to a listing, careers root, error page) -> `closed`
- `JobPosting.validThrough` more than 2 days in the past -> `closed`
- Visible page text says the posting is closed/filled/no longer available -> `closed`
- Inconclusive -> `unknown` and kept; Workday postings use the `/wday/cxs` JSON API.

## Deletion paths

Every closed-detection path deletes the posting instead of writing
`availability: 'closed'` or `JobLead.status = 'EXPIRED'`:

- Complete board refresh (`discovery/catalog.ts`): missing postings are deleted
  with active leads (`NEW`, `EXPIRED`, or `SHORTLISTED` without an application).
  Kept leads (rejected, applied, or with a run) are detached by the
  `ON DELETE SET NULL` foreign key, preserving decision/application history.
- Scoped/partial refresh (`discovery/catalog.ts` + `discovery/digest.ts`):
  missing postings get `needsVerification`, then `verifyPosting()` either
  reopens them or deletes them with `removePosting()`.
- On-demand list load (`discovery/backCheck.ts`): closed postings/leads are
  deleted; closed legacy leads without a catalog posting are deleted too.
- Manual recheck (`discovery/recheckLeads.ts`): already deletes closed leads.
- Manual cleanup (`cleanup/jobCleanup.ts`): already deletes closed `Job` rows
  and related data (`POST /api/cleanup/jobs`, preview via `dryRun`).
- Apply flow (`engine/deadPosting.ts`): removes a dead posting's run, cards
  (except Applied) and job.

`discovery/removeClosed.ts` holds `removePosting()` and `purgeClosedPostings()`
(the latter deletes legacy rows left marked `closed` by older code; run after
posting refresh).

`retainCatalog()` and `availability: 'closed'` / `closedAt` writes were removed
from `discovery/digest.ts` and `discovery/background.ts`.
