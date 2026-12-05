'use client';

import { useEffect, useState, useRef } from 'react';
import { api, ApiError } from '../lib/api';
import { useOverview, type Overview } from '../lib/overview';
import { useAuth } from '../lib/auth';
import { Icon } from '../components/Icon';

interface SetupStep {
  id: string;
  label: string;
  done: boolean;
  detail: string;
  href: string | null;
}

interface Health {
  ok: boolean;
}

export default function Home() {
  const auth = useAuth();
  const { data: ov, error, refresh } = useOverview(auth.authenticated && !!auth.profile);
  const [health, setHealth] = useState<Health | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
      }
    };
  }, []);

  useEffect(() => {
    api<Health>('/api/health')
      .then(setHealth)
      .catch((err) => {
        setHealthError(err.message || 'Failed to load status');
      });
  }, []);

  if (auth.loading) {
    return (
      <div className="panel">
        <div className="skel" style={{ height: '4.5rem' }} />
      </div>
    );
  }

  if (auth.error) {
    return (
      <div className="panel">
        <h2>Could not check your sign-in</h2>
        <div className="notice bad">{auth.error}</div>
      </div>
    );
  }

  if (!auth.authenticated) {
    return (
      <div className="panel">
        <h2>Sign in to continue</h2>
        <a href="/signin" className="btn primary">Sign in</a>
      </div>
    );
  }

  if (auth.authenticated && !auth.profile) {
    return (
      <div className="panel">
        <h2>Create your profile</h2>
        <p className="sub">Everything here starts from your profile and resume.</p>
        <a href="/profile" className="btn primary">
          Create profile
        </a>
      </div>
    );
  }

  if (error) {
    const unreachable = error.kind === 'network';
    const title = unreachable
      ? 'Cannot reach the server'
      : error.status && error.status >= 500
        ? 'Server error'
        : 'Could not load your overview';
    return (
      <div className="panel">
        <h2>{title}</h2>
        <div className="notice bad">{error.message}</div>
        <div style={{ display: 'flex', gap: '12px', marginTop: '16px' }}>
          <button onClick={() => refresh()}>Retry</button>
          {unreachable && (
            <>
              <button
                onClick={() =>
                  navigator.clipboard?.writeText('pnpm dev:server')
                    .then(() => {
                      setCopied(true);
                      timeoutRef.current = setTimeout(() => setCopied(false), 2000);
                    })
                    .catch(() => {})
                }
              >
                {copied ? 'Copied!' : 'Copy start command'}
              </button>
              <span className="small muted">Server runs on port 8787</span>
            </>
          )}
        </div>
      </div>
    );
  }

  const outstanding = ov?.needsYou.total ?? 0;
  const isSetupComplete = ov?.ready ?? false;

  return (
    <>
      {ov && !isSetupComplete && <SetupPanel setup={ov.setup} />}

      <Hero ov={ov} outstanding={outstanding} />

      <NotAppliedYet ov={ov} />

      <FeatureList ov={ov} outstanding={outstanding} />

      <SmallLinks ov={ov} />

      {healthError ? (
        <div className="panel">
          <h2>Status unavailable</h2>
          <div className="notice bad">{healthError}</div>
          <div style={{ display: 'flex', gap: '12px', marginTop: '16px' }}>
            <button
              onClick={() => {
                setHealthError(null);
                api<Health>('/api/health')
                  .then(setHealth)
                  .catch((err) => {
                    setHealthError(err.message || 'Failed to load status');
                  });
              }}
            >
              Retry
            </button>
          </div>
        </div>
      ) : health ? (
        <StatusFooter health={health} submitted={ov?.counts.submitted ?? 0} />
      ) : null}
    </>
  );
}

function NotAppliedYet({ ov }: { ov: Overview | null }) {
  const matches = ov?.topMatches ?? [];
  if (!ov || matches.length === 0) return null;
  const total = ov.counts.notApplied;

  return (
    <div className="panel">
      <div className="panel-head">
        <div>
          <h2>Matches you have not applied to</h2>
          <p className="sub">{total} saved or new. Best {matches.length} first.</p>
        </div>
        <a href="/discover" className="btn">
          See all {total}
        </a>
      </div>

      <div className="match-list">
        {matches.map((m) => {
          const score = Math.round(m.score);
          const band = score >= 70 ? 'high' : score >= 45 ? 'mid' : 'low';
          return (
            <a key={m.id} href={`/jobs/${m.id}`} className="match-row">
              <div className="match-content">
                <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
                  <span className={`match-score ${band}`}>{score}</span>
                  <div>
                    <span className="match-title">{m.title}</span>
                    <div className="match-company">
                      <span className="match-company-item">
                        <Icon name="building" size={14} />
                        {m.companyName}
                      </span>
                      {m.location && (
                        <span className="match-company-item">
                          <Icon name="pin" size={14} />
                          {m.location}
                        </span>
                      )}
                      {m.remote && (
                        <span className="match-company-item">remote</span>
                      )}
                    </div>
                    <div className="match-badges">
                      {m.status === 'SHORTLISTED' && (
                        <span className="match-badge saved">
                          <Icon name="bookmark" size={12} />
                          Saved
                        </span>
                      )}
                      {!m.deepScored && (
                        <span className="match-badge" title="Ranked on keywords only, not read in full">
                          Quick score
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              </div>
              <span className="match-action">
                Open
                <Icon name="arrowRight" size={14} />
              </span>
            </a>
          );
        })}
      </div>
    </div>
  );
}

function Hero({ ov, outstanding }: { ov: Overview | null; outstanding: number }) {
  const c = ov?.counts;
  const y = ov?.needsYou;
  const loading = !ov;
  const nothingYet = !loading && (c?.leadsTotal ?? 0) === 0 && (c?.submitted ?? 0) === 0;

  return (
    <div className="panel hero-panel">
      <h1 className="hero-title">Your job search, on autopilot.</h1>
      <p className="hero-subtitle">
        It finds openings, ranks them against what you want, fills in applications, and asks only when it can't answer honestly.
      </p>

      {loading ? (
        <div className="stats-grid">
          {[0, 1, 2, 3, 4].map((i) => (
            <div key={i} className="skel" style={{ height: '4.5rem' }} />
          ))}
        </div>
      ) : nothingYet ? (
        <div className="primary-action-group">
          <a href="/discover" className="btn primary">
            <Icon name="sparkles" size={16} />
            Find jobs for me
          </a>
          <a href="/runs" className="btn">
            <Icon name="upload" size={16} />
            Or paste a job URL
          </a>
        </div>
      ) : (
        <div className="stats-grid">
          <StatTile
            href="/discover"
            value={c?.notApplied ?? 0}
            label="not applied yet"
            icon="search"
            accent={(c?.notApplied ?? 0) > 0}
          />
          <StatTile
            href="/discover"
            value={c?.strongMatches ?? 0}
            label="strong matches"
            icon="star"
            good={(c?.strongMatches ?? 0) > 0}
          />
          <StatTile
            href="/runs"
            value={y?.inReview ?? 0}
            label="applications ready"
            icon="send"
          />
          <StatTile
            href="/runs"
            value={outstanding}
            label="waiting for you"
            icon="alert"
            warn={outstanding > 0}
          />
          <StatTile
            href="/tracker"
            value={c?.submitted ?? 0}
            label="already applied"
            icon="checkCircle"
          />
        </div>
      )}

      {outstanding > 0 && (
        <div className="notice-banner">
          <div className="notice-content">
            <div className="notice-title">
              {outstanding} thing{outstanding === 1 ? '' : 's'} need{outstanding === 1 ? 's' : ''} you
            </div>
            <div className="notice-detail">
              {[
                y!.needsInput && `${y!.needsInput} run(s) asking a question`,
                y!.inReview && `${y!.inReview} filled and awaiting your approval`,
                y!.needsHuman && `${y!.needsHuman} blocked on a captcha or login`,
              ]
                .filter(Boolean)
                .join(' · ')}
            </div>
          </div>
          <a href="/runs" className="btn primary">
            Open them
          </a>
        </div>
      )}
    </div>
  );
}

function StatTile({
  href,
  value,
  label,
  icon,
  accent,
  good,
  warn,
}: {
  href: string;
  value: number;
  label: string;
  icon: string;
  accent?: boolean;
  good?: boolean;
  warn?: boolean;
}) {
  return (
    <a href={href} className="stat-tile">
      <div className={`stat-icon ${accent ? 'accent' : ''} ${good ? 'good' : ''} ${warn ? 'warn' : ''}`}>
        <Icon name={icon as any} size={20} />
      </div>
      <div className="stat-content">
        <div className={`stat-value ${value === 0 ? 'muted' : ''}`}>
          {value}
        </div>
        <div className="stat-label">{label}</div>
      </div>
    </a>
  );
}

function SetupPanel({ setup }: { setup: SetupStep[] }) {
  const todo = setup.filter((s) => !s.done);
  const done = setup.filter((s) => s.done);

  return (
    <div className="panel setup-panel">
      <div className="panel-head">
        <div>
          <h2>Finish setting up</h2>
          <p className="sub">
            {todo.length} step{todo.length === 1 ? '' : 's'} left. Each one removes work later.
          </p>
        </div>
        <span className="muted small nums">
          {done.length}/{setup.length} done
        </span>
      </div>

      <div className="setup-list">
        {todo.map((s) => (
          <div key={s.id} className="setup-item">
            <div className="setup-item-content">
              <div className="setup-dot" aria-hidden="true" />
              <div>
                <div className="setup-label">{s.label}</div>
                <div className="setup-detail">{s.detail}</div>
              </div>
            </div>
            {s.href && (
              <a href={s.href} className={`btn ${todo.length === 1 && s.label.includes('model') ? 'primary' : ''}`}>
                {s.label.startsWith('Upload') ? 'Upload' : 'Fill in'}
              </a>
            )}
          </div>
        ))}
      </div>

      {done.length > 0 && (
        <div className="setup-completed">
          {done.map((s) => (
            <span key={s.id} className="setup-completed-item" title={s.detail}>
              <span className="setup-completed-check">
                <Icon name="check" size={14} />
              </span>
              {s.label}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function FeatureList({ ov, outstanding }: { ov: Overview | null; outstanding: number }) {
  return (
    <details className="panel disclosure">
      <summary>
        <strong>How it works</strong>
        <span className="muted small">five parts, each usable on its own</span>
      </summary>
      <div className="disclosure-body">
        <div className="feature-list">
          <Feature
            step="1"
            title="Find work"
            href="/discover"
            cta={ov?.counts.leadsNew ? `Triage ${ov.counts.leadsNew} lead${ov.counts.leadsNew === 1 ? '' : 's'}` : 'Find jobs for me'}
            badge={ov?.counts.leadsNew || undefined}
          >
            Searches the web for openings that match your resume and keeps only postings on boards it can submit to.
            {ov?.counts.companies ? ` ${ov.counts.companies} board(s) found so far.` : ''}
          </Feature>

          <Feature
            step="2"
            title="Apply"
            href="/runs"
            cta="Paste a job URL"
            badge={outstanding || undefined}
          >
            Opens the real form, fills what it can from your profile, writes a cover letter, and attaches your resume.
          </Feature>

          <Feature
            step="3"
            title="Tailor your resume"
            href="/resume"
            cta="Tailor for a job"
          >
            Pulls keywords a screener looks for and adds only the ones your material supports.
          </Feature>

          <Feature
            step="4"
            title="LinkedIn outreach"
            href="/outreach"
            cta="Open outreach queue"
          >
            Sync your connections, draft personalised messages, and track replies.
          </Feature>

          <Feature
            step="5"
            title="Track and learn"
            href="/tracker"
            cta="Open the tracker"
            badge={ov?.counts.upcomingRounds || undefined}
          >
            Outcomes, interview rounds, questions asked, and what you think you got wrong.
            {ov?.counts.upcomingRounds ? ` ${ov.counts.upcomingRounds} round(s) scheduled.` : ''}
          </Feature>
        </div>
      </div>
    </details>
  );
}

function Feature({
  step,
  title,
  href,
  cta,
  badge,
  children,
}: {
  step: string;
  title: string;
  href: string;
  cta: string;
  badge?: number;
  children: React.ReactNode;
}) {
  return (
    <div className="feature-item">
      <div className="feature-number">{step}</div>
      <div className="feature-content">
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '4px' }}>
          <a href={href} className="feature-title">
            {title}
          </a>
          {badge ? (
            <span className="feature-badge">{badge}</span>
          ) : null}
        </div>
        <p className="feature-description">{children}</p>
      </div>
      <a href={href} className="btn small">
        {cta}
      </a>
    </div>
  );
}

function SmallLinks({ ov }: { ov: Overview | null }) {
  return (
    <div className="panel">
      <h2>Also here</h2>
      <div className="small-links">
        <SmallLink
          href="/retro"
          title="Retrospective"
          note={
            ov?.counts.lessons
              ? `${ov.counts.lessons} lesson(s) recorded, plus the questions several companies asked you`
              : 'Recurring interview questions and recurring mistakes, once you have logged a few'
          }
        />
        <SmallLink
          href="/answers"
          title="Answer bank"
          note={
            ov?.counts.answerBank
              ? `${ov.counts.answerBank} answer(s) learned. Editable — they get submitted under your name`
              : 'Fills itself as you answer questions during applications'
          }
        />
        <SmallLink
          href="/profile"
          title="Profile and standing answers"
          note="The more of this you fill in, the fewer popups you see"
        />
      </div>
    </div>
  );
}

function SmallLink({ href, title, note }: { href: string; title: string; note: string }) {
  return (
    <a href={href} className="small-link">
      <span className="small-link-title">{title}</span>
      <span className="small-link-note">{note}</span>
    </a>
  );
}

function StatusFooter({ health, submitted }: { health: Health; submitted: number }) {
  return (
    <p className="status-footer">
      <span className="status-number">{submitted}</span> application{submitted === 1 ? '' : 's'} submitted ·
      server {health.ok ? 'operational' : 'degraded'}
    </p>
  );
}
