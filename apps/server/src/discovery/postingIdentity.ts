import { canonicalUrl } from './jobSearchUtils.js';

/** Titles are never identities. Retain separate requisitions at the same employer. */
export function postingUrlKey(raw: string): string {
  try {
    const u = new URL(raw);
    const parts = u.pathname.split('/').filter(Boolean);
    const gh = u.searchParams.get('gh_jid') ??
      (/^(job-boards|boards)\.greenhouse\.io$/.test(u.hostname)
        ? (u.searchParams.get('token') ?? parts[parts.indexOf('jobs') + 1]) : null);
    if (gh && /^\d+$/.test(gh)) return `greenhouse:${gh}`;
    const ats = /^(?:jobs(?:\.eu)?\.lever\.co|jobs\.ashbyhq\.com)$/.test(u.hostname);
    if (ats && parts[1]) return `${u.hostname.includes('lever') ? 'lever' : 'ashby'}:${parts[1]}`;
  } catch { /* A malformed URL cannot acquire a guessed identity. */ }
  return canonicalUrl(raw);
}

export function sourcePostingId(job: { sourcePostingId?: string; url: string }): string {
  return job.sourcePostingId || postingUrlKey(job.url);
}
