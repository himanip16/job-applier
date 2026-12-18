'use client';

import { Icon } from '../../../components/Icon';
import type { Lead } from '../types';
import { leadSkillTags } from './LeadCard';
import styles from '../discover.module.css';

function safeHref(u?: string | null): string | undefined {
  try {
    const x = new URL(u ?? '');
    return /^https?:$/.test(x.protocol) ? x.href : undefined;
  } catch {
    return undefined;
  }
}

export function LeadRow({
  lead,
  busy,
  error,
  picked,
  onPick,
  onApply,
  onShortlist,
  onApplied,
  onReject,
  canPick,
  commonTags,
}: {
  lead: Lead;
  busy: boolean;
  error?: string;
  picked: boolean;
  onPick: () => void;
  onApply: () => void;
  onShortlist: () => void;
  onApplied: () => void;
  onReject: () => void;
  canPick: boolean;
  commonTags?: ReadonlySet<string>;
}) {
  const score = Math.round(lead.score);
  const matchClass = score >= 80 ? styles.matchHigh : score >= 60 ? styles.matchMedium : styles.matchLow;
  const processing = (lead.status === 'SHORTLISTED' || lead.status === 'PROCESSING') && !!lead.applicationId;
  const applied = lead.status === 'APPLIED' && !!lead.applicationId;
  const actionable = !processing && !applied && (lead.status === 'NEW' || lead.status === 'SHORTLISTED');
  const postingHref = safeHref(lead.url);

  const skillTags = leadSkillTags(lead).filter((t) => !commonTags?.has(t)).slice(0, 3);

  const posted = lead.postedAt && !Number.isNaN(new Date(lead.postedAt).getTime())
    ? (() => {
        const days = Math.floor((Date.now() - new Date(lead.postedAt).getTime()) / 86_400_000);
        if (days < 1) return 'Today';
        if (days < 7) return `${days}d ago`;
        return new Date(lead.postedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
      })()
    : null;

  const experience = lead.experience
    ? lead.experience.max != null
      ? `${lead.experience.min}–${lead.experience.max} yrs`
      : `${lead.experience.min}+ yrs`
    : null;

  return (
    <tr>
      <td>
        <span className={`${styles.matchScore} ${matchClass}`}>{score}%</span>
      </td>
      <td>
        <a href={`/jobs/${lead.id}`} className={styles.roleLink}>
          {lead.title}
        </a>
        {skillTags.length > 0 && (
          <div className={styles.tags}>
            {skillTags.map((tag) => (
              <span key={tag} className={styles.skillTag}>
                {tag}
              </span>
            ))}
          </div>
        )}
        {error && (
          <div className={styles.rowError} role="alert">
            {error}
          </div>
        )}
      </td>
      <td>{lead.companyName}</td>
      <td className={styles.muted}>{lead.location || '—'}</td>
      <td className={styles.nowrap}>
        {experience || '—'} · {posted || '—'}
      </td>
      <td>
        <div className={styles.actions}>
          {actionable && lead.status === 'NEW' && (
            <button
              className={styles.bookmark}
              aria-pressed={picked}
              aria-label={picked ? `Unsave ${lead.title} at ${lead.companyName}` : `Save ${lead.title} at ${lead.companyName}`}
              disabled={busy}
              onClick={onShortlist}
            >
              <Icon name="bookmark" size={16} />
            </button>
          )}
          {actionable ? (
            <button
              className={styles.applyBtn}
              disabled={busy}
              onClick={onApply}
              title={busy ? 'This one is being worked on…' : `Apply to ${lead.title} at ${lead.companyName}`}
            >
              {busy ? 'Applying…' : 'Apply'}
            </button>
          ) : processing ? (
            <a href={`/applications/${lead.applicationId}`} target="_blank" rel="noopener" className={styles.applyBtn}>
              Processing
            </a>
          ) : applied ? (
            <a href={`/applications/${lead.applicationId}`} target="_blank" rel="noopener" className={styles.applyBtn}>
              Applied
            </a>
          ) : null}
        </div>
      </td>
    </tr>
  );
}
