'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { api } from '../lib/api';
import { useOverview, type Overview } from '../lib/overview';
import { useAuth } from '../lib/auth';
import { Icon, type IconName } from '../components/Icon';
import { getScoreBand, isModelRead } from '../lib/match';

type SetupStep = Overview['setup'][number];

export default function Home() {
  const auth = useAuth();
  const router = useRouter();
  const { data: ov, error, refresh } = useOverview(auth.authenticated && !!auth.profile);

  // Focus refresh in addition to visibility change in useOverview
  useEffect(() => {
    const enabled = auth.authenticated && !!auth.profile;
    if (!enabled) return;

    const tick = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    window.addEventListener('focus', tick);
    return () => window.removeEventListener('focus', tick);
  }, [auth.authenticated, auth.profile, refresh]);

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
        <button onClick={() => window.location.reload()}>Retry</button>
      </div>
    );
  }

  if (!auth.authenticated) {
    return (
      <div className="panel">
        <h2>Sign in to continue</h2>
        <Link href="/signin" className="btn primary">Sign in</Link>
      </div>
    );
  }

  if (auth.authenticated && !auth.profile) {
    return (
      <div className="panel">
        <h2>Create your profile</h2>
        <p className="sub">Everything here starts from your profile and resume.</p>
        <Link href="/profile" className="btn primary">
          Create profile
        </Link>
      </div>
    );
  }

  // Handle 401 by redirecting to signin
  if (error && error.status === 401) {
    router.replace('/signin');
    return null;
  }

  const outstanding = ov?.needsYou.total ?? 0;
  const pending = ov?.setup.some((x) => !x.done) ?? false;

  return (
    <>
      {error && ov && (
        <div className="panel">
          <div className="notice bad">{error.message}</div>
          <button onClick={() => refresh()}>Retry</button>
        </div>
      )}

      {ov && pending && <SetupPanel setup={ov.setup} />}

      {ov && <NextActionBanner ov={ov} />}

      <Hero ov={ov} outstanding={outstanding} />

      <NotAppliedYet ov={ov} />
    </>
  );
}

function NotAppliedYet({ ov }: { ov: Overview | null }) {
  const matches = ov?.topMatches ?? [];
  if (!ov) return null;

  const total = ov.counts.notApplied;

  if (matches.length === 0) {
    return total > 0 ? (
      <div className="panel">
        <p className="sub">{total} lead{total === 1 ? '' : 's'} not applied yet, none scored.</p>
        <Link href="/discover" className="btn">Open them</Link>
      </div>
    ) : null;
  }

  return (
    <div className="panel">
      <div className="panel-head">
        <div>
          <h2>Matches you have not applied to</h2>
          <p className="sub">{total} saved or new. Best {matches.length} first.</p>
        </div>
        <Link href="/discover" className="btn">
          See all {total}
        </Link>
      </div>

      <div className="match-list">
        {matches.map((m) => {
          const score = Math.round(m.score);
          const band = getScoreBand(m.score);
          const modelRead = isModelRead(m);
          return (
            <Link key={m.id} href={`/jobs/${m.id}`} className="match-row">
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
                      {!modelRead && (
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
            </Link>
          );
        })}
      </div>
    </div>
  );
}

function NextActionBanner({ ov }: { ov: Overview }) {
  const y = ov.needsYou;
  const blocked = y.needsInput + y.needsHuman;

  let action: { href: string; title: string; detail?: string; cta: string };

  if (blocked > 0) {
    action = {
      href: '/runs',
      title: `${blocked} run${blocked === 1 ? ' is' : 's are'} blocked on you`,
      detail: 'Work is stopped until you answer.',
      cta: 'Open them',
    };
  } else if (y.inReview > 0) {
    action = {
      href: '/runs',
      title: `${y.inReview} application${y.inReview === 1 ? '' : 's'} ready to submit`,
      cta: 'Review',
    };
  } else if (ov.topMatches.length > 0) {
    const best = ov.topMatches[0]!;
    action = {
      href: `/jobs/${best.id}`,
      title: 'Best match not applied yet',
      detail: best.title,
      cta: 'Open',
    };
  } else if (ov.counts.leadsNew > 0) {
    action = {
      href: '/discover',
      title: `${ov.counts.leadsNew} new lead${ov.counts.leadsNew === 1 ? '' : 's'} to triage`,
      cta: 'Triage',
    };
  } else {
    action = {
      href: '/discover',
      title: 'Nothing waiting. Find new openings.',
      cta: 'Find jobs for me',
    };
  }

  return (
    <div className="notice-banner">
      <div className="notice-content">
        <div className="notice-title">{action.title}</div>
        {action.detail && <div className="notice-detail">{action.detail}</div>}
      </div>
      <Link href={action.href} className="btn primary">
        {action.cta}
      </Link>
    </div>
  );
}

function Hero({ ov, outstanding }: { ov: Overview | null; outstanding: number }) {
  const c = ov?.counts;
  const y = ov?.needsYou;
  const loading = !ov;
  const nothingYet = !loading && (c?.leadsTotal ?? 0) === 0 && (c?.submitted ?? 0) === 0 && outstanding === 0;

  return (
    <div className="panel hero-panel">
      {nothingYet && (
        <>
          <h1 className="hero-title">Your job search, on autopilot.</h1>
          <p className="hero-subtitle">
            It finds openings, ranks them against what you want, fills in applications, and asks only when it can't answer honestly.
          </p>
        </>
      )}

      {loading ? (
        <div className="stats-grid">
          {[0, 1, 2, 3, 4].map((i) => (
            <div key={i} className="skel" style={{ height: '4.5rem' }} />
          ))}
        </div>
      ) : nothingYet ? (
        <div className="primary-action-group">
          <Link href="/discover" className="btn primary">
            <Icon name="sparkles" size={16} />
            Find jobs for me
          </Link>
          <Link href="/runs" className="btn">
            <Icon name="upload" size={16} />
            Or paste a job URL
          </Link>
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
  icon: IconName;
  accent?: boolean;
  good?: boolean;
  warn?: boolean;
}) {
  return (
    <Link href={href} className="stat-tile">
      <div className={`stat-icon ${accent ? 'accent' : ''} ${good ? 'good' : ''} ${warn ? 'warn' : ''}`}>
        <Icon name={icon} size={20} />
      </div>
      <div className="stat-content">
        <div className={`stat-value ${value === 0 ? 'muted' : ''}`}>
          {value}
        </div>
        <div className="stat-label">{label}</div>
      </div>
    </Link>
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
            {s.href && s.cta ? (
              <Link href={s.href} className={`btn ${s.primary ? 'primary' : ''}`}>
                {s.cta}
              </Link>
            ) : (
              <span className="small muted">Nothing to click here yet.</span>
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
