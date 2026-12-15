'use client';

import { useEffect, useRef } from 'react';
import { Icon } from '../../../components/Icon';
import type { Lead } from '../types';
import { markSeen } from './seen';

function safeHref(u?: string | null): string | undefined {
  try {
    const x = new URL(u ?? '');
    return /^https?:$/.test(x.protocol) ? x.href : undefined;
  } catch {
    return undefined;
  }
}

export function LeadCard({
  lead,
  index,
  busy,
  error,
  picked,
  onPick,
  onApply,
  onShortlist,
  onApplied,
  onReject,
  canPick,
  applyDisabledReason,
  commonTags,
}: {
  lead: Lead;
  index: number;
  busy: boolean;
  error?: string;
  picked: boolean;
  onPick: () => void;
  onApply: () => void;
  onShortlist: () => void;
  onApplied: () => void;
  onReject: () => void;
  /** Whether the checkbox should be enabled (only for NEW and SHORTLISTED) */
  canPick: boolean;
  /** Why Apply is off (setup not finished), shown as the tooltip; undefined when it works. */
  applyDisabledReason?: string;
  /** Skill chips nearly every card shares; MatchTags hides them as noise. */
  commonTags?: ReadonlySet<string>;
}) {
  const element = useRef<HTMLElement>(null);
  const menuRef = useRef<HTMLDetailsElement>(null);
  // The ⋯ menu closes on outside click and Escape, like every other popover.
  useEffect(() => {
    const close = () => menuRef.current?.removeAttribute('open');
    const onDown = (e: PointerEvent) => {
      if (menuRef.current?.hasAttribute('open') && !menuRef.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, []);
  useEffect(() => {
    const el = element.current;
    if (!el || lead.status !== 'NEW') return;
    let dwell: ReturnType<typeof setTimeout>;
    const io = new IntersectionObserver(([e]) => {
      clearTimeout(dwell);
      if (!e) return;
      const enough = e.intersectionRatio >= 0.5 || e.intersectionRect.height >= window.innerHeight * 0.5;
      if (e.isIntersecting && enough && document.visibilityState === 'visible') {
        dwell = setTimeout(() => { markSeen(lead.id); io.disconnect(); }, 800);
      }
    }, { threshold: [0, 0.5, 1] });
    io.observe(el);
    return () => { clearTimeout(dwell); io.disconnect(); };
  }, [lead.id, lead.status]);
  const r = lead.scoreReasons ?? {};
  const score = Math.round(lead.score);
  const tone = score >= 80 ? 'good' : score >= 60 ? 'warn' : 'low';
  // Processing: has an active application run
  const processing = (lead.status === 'SHORTLISTED' || lead.status === 'PROCESSING') && !!lead.applicationId;
  // Applied: has a submitted application
  const applied = lead.status === 'APPLIED' && !!lead.applicationId;
  const actionable = !processing && !applied && (lead.status === 'NEW' || lead.status === 'SHORTLISTED');
  const postingHref = safeHref(lead.url);
  const locationSaysRemote = /\bremote\b/i.test(lead.location ?? '');

  return (
    <article
      ref={element}
      className={`jc${picked ? ' is-selected' : ''}`}
      style={{ '--i': Math.min(index, 12) } as React.CSSProperties}
      onClick={(e) => {
        // The card itself is the way to the full posting; anything interactive
        // inside it (links, buttons, the checkbox, the ⋯ menu) keeps its own job.
        if ((e.target as HTMLElement).closest('a,button,input,summary,.jc-menu')) return;
        // A click that ends a text selection is not a request to open the job.
        if (window.getSelection()?.toString()) return;
        window.open(`/jobs/${lead.id}`, '_blank', 'noopener');
      }}
    >
      <header className="jc-head">
        <input
          type="checkbox"
          className="jc-pick"
          checked={picked}
          onChange={onPick}
          disabled={!canPick}
          title={canPick ? "Pick this one to be read in full" : "Selection only available on For you and Saved tabs"}
          aria-label={`Select ${lead.title} at ${lead.companyName}`}
        />
        <div className={`jc-score jc-score-${tone}`} title={lead.deepScored ? 'Read in full' : 'Ranked on keywords only, not read in full'}>
          <strong>{score}%</strong>
        </div>
        <div className="jc-titles">
          <a href={`/jobs/${lead.id}`} target="_blank" rel="noopener" className="jc-title">
            {lead.title}
          </a>
          <div className="jc-meta">
            <span className="jc-company"><Icon name="building" size={13} />{lead.companyName}</span>
            {lead.location ? (
              <span className="jc-loc" title={lead.location}>
                <Icon name="pin" size={13} />
                <span className="jc-loc-text">{lead.location}</span>
              </span>
            ) : (
              !lead.remote && (
                <span className="muted" title="The posting does not say where it is, so it may not be in the country you searched">
                  <Icon name="pin" size={13} />Location unknown
                </span>
              )
            )}
            {lead.remote && !locationSaysRemote && <span className="jc-chip"><Icon name="globe" size={12} />Remote</span>}
            {lead.experience && (
              <span className="jc-chip" title={`From the description: “${lead.experience.quote}”`}>
                <Icon name="clock" size={12} />
                {lead.experience.max != null ? `${lead.experience.min}–${lead.experience.max}` : `${lead.experience.min}+`} yrs
              </span>
            )}
            {lead.postedAt && !Number.isNaN(new Date(lead.postedAt).getTime()) && (() => {
              const posted = new Date(lead.postedAt);
              const days = Math.floor((Date.now() - posted.getTime()) / 86_400_000);
              // Past three weeks a posting is often already closed; say so
              // rather than let a stale card read as a live opening.
              const stale = days > 21;
              return (
                <span
                  className={`jc-chip${stale ? ' jc-stale' : ''}`}
                  title={`Posted ${posted.toLocaleDateString()}${stale ? ` — ${days} days ago, may be closed` : ''}`}
                >
                  <Icon name="calendar" size={12} />
                  {shortAgo(posted)}{stale ? ' · may be closed' : ''}
                </span>
              );
            })()}
            <LeetcodeSignals lead={lead} />
          </div>
          {!lead.deepScored && <MatchTags reasons={r} common={commonTags} />}
        </div>
        <div className="jc-actions">
          {actionable && lead.status === 'NEW' && (
            <button type="button" className="jc-save" disabled={busy} onClick={onShortlist} aria-label={`Save ${lead.title} at ${lead.companyName}`} title="Save for later"><Icon name="bookmark" size={15} /></button>
          )}
          {(actionable || postingHref) && (
            <details ref={menuRef} className="jc-menu">
              <summary aria-label={`More actions for ${lead.title} at ${lead.companyName}`} title="More actions">
                <Icon name="more" size={15} />
              </summary>
              <div
                className="jc-menu-list"
                onClick={(e) => {
                  if ((e.target as HTMLElement).closest('button,a')) menuRef.current?.removeAttribute('open');
                }}
              >
                {postingHref && (
                  <a href={postingHref} target="_blank" rel="noreferrer">
                    <Icon name="external" size={14} />Open original posting
                  </a>
                )}
                {actionable && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={onApplied}
                    title="You applied to this one yourself — record it and take it out of the queue"
                  >
                    <Icon name="checkCircle" size={14} />Already applied
                  </button>
                )}
                {actionable && (
                  <button type="button" className="jc-reject" disabled={busy} onClick={onReject}>
                    <Icon name="x" size={14} />Not for me
                  </button>
                )}
              </div>
            </details>
          )}
          {actionable ? (
            <button
              type="button"
              className="primary jc-btn jc-apply"
              disabled={busy || !!applyDisabledReason}
              onClick={onApply}
              title={applyDisabledReason}
              aria-label={`Apply to ${lead.title} at ${lead.companyName}`}
            >
              <Icon name="send" size={15} />Apply
              <Icon name="arrowRight" size={15} className="jc-arrow" />
            </button>
          ) : processing ? (
            <a href={`/applications/${lead.applicationId}`} target="_blank" rel="noopener" className="btn jc-btn" title="The application run for this job">
              <Icon name="clock" size={15} />Processing
            </a>
          ) : applied ? (
            <a href={`/applications/${lead.applicationId}`} target="_blank" rel="noopener" className="btn jc-btn" title="View the application for this job">
              <Icon name="checkCircle" size={15} />Applied
            </a>
          ) : (
            <span className={`pill ${lead.status}`}>{lead.status}</span>
          )}
        </div>
      </header>

      {r.dealbreaker && <div className="notice bad jc-note"><Icon name="alert" size={14} /> Blocker: {r.dealbreaker}</div>}
      {r.forIt?.length || r.againstIt?.length ? (
        <ul className="jc-verdict" aria-label="Why it matches">
          {r.forIt?.slice(0, 2).map((t, i) => (
            <li key={`+${i}`} className="jc-verdict-for"><Icon name="checkCircle" size={15} />{t}</li>
          ))}
          {r.againstIt?.slice(0, 2).map((t, i) => (
            <li key={`-${i}`} className="jc-verdict-against"><Icon name="alert" size={15} />{t}</li>
          ))}
        </ul>
      ) : null}
      {error && <div className="notice bad jc-note" role="alert">{error}</div>}

    </article>
  );
}

/** Compact age for the meta line: "today", "3d ago", "2mo ago". */
function shortAgo(d: Date): string {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const date = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const days = Math.max(0, Math.round((today.getTime() - date.getTime()) / 86_400_000));
  if (days === 0) return 'today';
  if (days === 1) return '1d ago';
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  if (months >= 12) return `${Math.floor(months / 12)}y ago`;
  return `${months}mo ago`;
}

/**
 * Why it ranked here, as a few chips: the cap that held the score down (when
 * there is one) and up to three skills the posting and the resume share.
 * Missing skills are deliberately not shown - a struck-through tag reads as
 * a mistake, not information.
 */
/**
 * Words that can honestly be called a skill on a card. The scorer's shared
 * terms are raw tokens - "users", "source", "enable" - so only terms on this
 * list are shown; anything else stays in the score where it belongs.
 */
const SKILL_TAGS = new Set([
  'java', 'python', 'typescript', 'javascript', 'kotlin', 'scala', 'rust', 'golang', 'go',
  'react', 'vue', 'angular', 'node', 'spring', 'django', 'flask', 'rails',
  'kafka', 'rabbitmq', 'graphql', 'grpc', 'rest',
  'postgres', 'postgresql', 'mysql', 'mongodb', 'redis', 'elasticsearch', 'cassandra',
  'aws', 'gcp', 'azure', 'docker', 'kubernetes', 'terraform', 'linux', 'bash',
  'spark', 'tensorflow', 'pytorch', 'scikit', 'pandas', 'numpy',
  'swift', 'dart', 'flutter', 'ios', 'android',
  'git', 'jenkins', 'agile', 'scrum', 'microservices',
  'backend', 'frontend', 'fullstack', 'full-stack', 'devops', 'platform',
]);

/**
 * Skills the scorer can only see as two neighbouring words - "Full Stack
 * Engineer" tokenizes to "full" and "stack", and neither half is a skill on
 * its own. When two shared terms sit together and form one of these, they
 * render as a single chip.
 */
const SKILL_BIGRAMS = new Set([
  'full stack', 'machine learning', 'react native', 'site reliability',
  'back end', 'front end', 'data science', 'product design',
]);

/** Each half of a known skill bigram points back at the whole phrase. */
const SKILL_BIGRAM_BY_TERM = new Map<string, string>();
for (const bigram of SKILL_BIGRAMS) {
  for (const word of bigram.split(' ')) SKILL_BIGRAM_BY_TERM.set(word, bigram);
}

/** Chips shown before the rest collapse into "+N". */
const MAX_SKILL_CHIPS = 3;

/** The chips a card would show: the cap tag plus the readable shared skills. */
function matchTags(reasons: {
  sharedTerms?: string[];
  /** A string on leads scored before the cap carried its own tag. */
  capped?: string | { tag: string; reason: string };
}): { capped?: { tag: string; reason: string }; shared: string[] } {
  const readable = (t: string) => t.length > 1 && SKILL_TAGS.has(t);
  // "full" and "stack" are each uninteresting alone but together name a
  // skill; the scorer sees single words and sorts them by weight, not by
  // where they sat in the posting, so pair known bigrams by membership.
  const terms = [...new Set(reasons.sharedTerms ?? [])];
  const termSet = new Set(terms);
  const used = new Set<string>();
  const shared: string[] = [];
  for (const t of terms) {
    if (used.has(t)) continue;
    const bigram = SKILL_BIGRAM_BY_TERM.get(t);
    const partner = bigram?.split(' ').find((w) => w !== t);
    if (bigram && partner && termSet.has(partner) && !used.has(partner)) {
      shared.push(bigram);
      used.add(t);
      used.add(partner);
    } else if (readable(t)) {
      shared.push(t);
    }
  }
  const capped =
    typeof reasons.capped === 'string' ? { tag: 'entry level', reason: reasons.capped } : reasons.capped;
  return { capped, shared };
}

/** The skill chips a quick-scored card shows, so the page can spot the ones every card shares. */
export function leadSkillTags(lead: Lead): string[] {
  if (lead.deepScored) return [];
  return matchTags(lead.scoreReasons ?? {}).shared;
}

function MatchTags({
  reasons,
  common,
}: {
  reasons: {
    sharedTerms?: string[];
    /** A string on leads scored before the cap carried its own tag. */
    capped?: string | { tag: string; reason: string };
  };
  /** Chips that appear on most of the visible cards; they differentiate nothing. */
  common?: ReadonlySet<string>;
}) {
  const { capped, shared: all } = matchTags(reasons);
  const shared = all.filter((t) => !common?.has(t));
  if (!shared.length && !capped) return null;

  const shown = shared.slice(0, MAX_SKILL_CHIPS);
  const hidden = shared.length - shown.length;

  return (
    <ul className="jc-reasons" aria-label="Why it ranked here">
      {capped && (
        <li className="jc-capped" title={capped.reason}>{capped.tag}</li>
      )}
      {shown.map((t) => (
        <li key={`s-${t}`} className="jc-for" title="In your resume">{t}</li>
      ))}
      {hidden > 0 && (
        <li className="jc-for" title={shared.slice(MAX_SKILL_CHIPS).join(', ')}>+{hidden}</li>
      )}
    </ul>
  );
}

/**
 * What people reported on LeetCode about this company, never an estimate.
 * Each chip links to the posts it summarises; no reports, no chip.
 */
function LeetcodeSignals({ lead }: { lead: Lead }) {
  const pay = lead.pay;
  const payLinks = (lead.leetcode ?? []).filter((l) => l.kind === 'pay');
  const interviewLinks = (lead.leetcode ?? []).filter((l) => l.kind === 'interview');
  const list = (links: typeof payLinks) => links.map((l) => `${l.date} · ${l.title}`).join('\n');
  const base = pay?.baseMedian != null ? `base ~${pay.baseMedian} LPA` : null;
  const total = pay?.totalMedian != null ? `total ~${pay.totalMedian} LPA` : null;
  const reports = pay ? Math.max(pay.baseReports, pay.totalReports) : 0;
  const payHref = safeHref(payLinks[0]?.url);
  const interviewHref = safeHref(interviewLinks[0]?.url);
  const PayTag = payHref ? 'a' : 'span';
  const InterviewTag = interviewHref ? 'a' : 'span';

  return (
    <>
      {(base || total) && (
        <PayTag
          className="jc-chip"
          href={payHref}
          {...(payHref ? { target: '_blank', rel: 'noreferrer' } : {})}
          title={`Median of what people reported on LeetCode for ${lead.companyName} (any level):\n${list(payLinks)}`}
        >
          <Icon name="wallet" size={12} />
          {[base, total].filter(Boolean).join(' · ')} · {reports} report{reports === 1 ? '' : 's'}
        </PayTag>
      )}
      {lead.interviews90d ? (
        <InterviewTag
          className="jc-chip"
          href={interviewHref}
          {...(interviewHref ? { target: '_blank', rel: 'noreferrer' } : {})}
          title={`Interview-experience posts on LeetCode naming ${lead.companyName}, last 90 days:\n${list(interviewLinks)}`}
        >
          <Icon name="message" size={12} />
          {lead.interviews90d} interview post{lead.interviews90d === 1 ? '' : 's'} (90d)
        </InterviewTag>
      ) : null}
    </>
  );
}
