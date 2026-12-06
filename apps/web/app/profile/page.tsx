'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { API, api } from '../../lib/api';
import { Icon, type IconName } from '../../components/Icon';
import s from './profile.module.css';
import { History } from './History';
import { JobSearchFocus } from './JobSearchFocus';

interface Fact { id: string; key: string; label: string; value: string }
interface Resume { id: string; label: string; filename: string; bytes: number; isDefault: boolean }
interface Profile {
  id: string; email: string; fullName: string; firstName: string; lastName: string;
  phone: string | null; city: string | null; region: string | null; country: string | null;
  countryCode: string | null; citizenship: string | null; expectedCTC: string | null; linkedin: string | null; github: string | null; website: string | null; portfolio: string | null; summary: string | null;
  facts: Fact[]; resumes: Resume[];
}

type Key = keyof Profile;

type Tab = 'resume' | 'contact' | 'links' | 'authorization' | 'preferences' | 'experience' | 'education';

const TABS: { id: Tab; label: string; icon: IconName }[] = [
  { id: 'resume', label: 'Resume', icon: 'text' },
  { id: 'contact', label: 'Contact', icon: 'mail' },
  { id: 'links', label: 'Links', icon: 'link' },
  { id: 'authorization', label: 'Work authorization', icon: 'shield' },
  { id: 'preferences', label: 'Preferences', icon: 'settings' },
  { id: 'experience', label: 'Experience', icon: 'building' },
  { id: 'education', label: 'Education', icon: 'graduationCap' },
];

/** The details, in the groups a person thinks of them in. */
const GROUPS: { title: string; icon: IconName; fields: [Key, string, string?][] }[] = [
  { title: 'Name', icon: 'user', fields: [['fullName', 'Full name'], ['firstName', 'First name'], ['lastName', 'Last name']] },
  { title: 'Contact', icon: 'mail', fields: [['email', 'Email', 'you@example.com'], ['phone', 'Phone', '+91 98765 43210']] },
  { title: 'Location', icon: 'pin', fields: [['city', 'City'], ['region', 'State / region'], ['country', 'Country'], ['countryCode', 'Country code'], ['citizenship', 'Citizenship']] },
  { title: 'Links', icon: 'link', fields: [['linkedin', 'LinkedIn', 'linkedin.com/in/…'], ['github', 'GitHub', 'github.com/…'], ['website', 'Website'], ['portfolio', 'Portfolio']] },
  { title: 'Salary', icon: 'wallet', fields: [['expectedCTC', 'Expected CTC', 'e.g. 45 LPA']] },
];

const FIELDS: [Key, string][] = GROUPS.flatMap((g) => g.fields.map(([k, l]) => [k, l] as [Key, string]));
const URL_FIELDS: Key[] = ['linkedin', 'github', 'website', 'portfolio'];

/** How long after the last keystroke the profile saves itself. */
const AUTOSAVE_MS = 900;

type SaveState =
  | { kind: 'idle' }
  | { kind: 'saving' }
  | { kind: 'saved' }
  | { kind: 'waiting'; reason: string }
  | { kind: 'error'; reason: string };

const trimmed = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
/** "linkedin.com/in/x" is what people type; the server wants a full address. */
const asUrl = (v: string) => (v && !/^https?:\/\//i.test(v) ? `https://${v}` : v);

export default function ProfilePage() {
  const [profile, setProfile] = useState<Partial<Profile>>({});
  const [loaded, setLoaded] = useState(false);
  const [save, setSave] = useState<SaveState>({ kind: 'idle' });
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [uploading, setUploading] = useState(false);
  const [filling, setFilling] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [fresh, setFresh] = useState<Key[]>([]);
  const [activeTab, setActiveTab] = useState<Tab>('resume');
  // Edits since the last save; only these trigger an autosave.
  const dirty = useRef(false);

  const load = useCallback(async () => {
    const d = await api<{ profile: Profile | null }>('/api/profile');
    dirty.current = false;
    setProfile(d.profile ?? {});
    setLoaded(true);
  }, []);

  useEffect(() => { load().catch((e) => setNotice({ ok: false, text: e.message })); }, [load]);

  const persist = useCallback(async (p: Partial<Profile>) => {
    const missing = [
      !trimmed(p.fullName) && 'name',
      !trimmed(p.firstName) && 'first name',
      !trimmed(p.email) && 'email',
    ].filter(Boolean) as string[];
    if (missing.length) {
      setSave({ kind: 'waiting', reason: `Add your ${missing.join(', ')} to start saving` });
      return;
    }
    setSave({ kind: 'saving' });
    try {
      const opt = (k: Key) => trimmed(p[k]) || undefined;
      await api('/api/profile', {
        method: 'PUT',
        body: JSON.stringify({
          email: trimmed(p.email), fullName: trimmed(p.fullName),
          firstName: trimmed(p.firstName), lastName: trimmed(p.lastName),
          phone: opt('phone'), city: opt('city'), region: opt('region'), country: opt('country'),
          countryCode: opt('countryCode'), citizenship: opt('citizenship'), expectedCTC: opt('expectedCTC'),
          linkedin: opt('linkedin') && asUrl(opt('linkedin')!), github: opt('github') && asUrl(opt('github')!),
          website: opt('website') && asUrl(opt('website')!), portfolio: opt('portfolio') && asUrl(opt('portfolio')!), summary: opt('summary'),
        }),
      });
      dirty.current = false;
      setSave({ kind: 'saved' });
      // A first save creates the profile: pick up its id so resume and answers unlock.
      if (!p.id) await load();
    } catch (e) {
      const msg = (e as Error).message;
      setSave({ kind: 'error', reason: /invalid input/i.test(msg) ? 'Check the email and links — one of them is not valid' : msg });
    }
  }, [load]);

  // Autosave: a moment after you stop typing.
  useEffect(() => {
    if (!loaded || !dirty.current) return;
    const t = setTimeout(() => void persist(profile), AUTOSAVE_MS);
    return () => clearTimeout(t);
  }, [profile, loaded, persist]);

  const edit = (patch: Partial<Profile>) => {
    dirty.current = true;
    setProfile((p) => ({ ...p, ...patch }));
  };

  async function upload(file: File) {
    setUploading(true);
    setNotice(null);
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await fetch(`${API}/api/resume`, { method: 'POST', body: fd, credentials: 'include' });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? 'Upload failed');
      // A new resume replaces the current one: apply with it, and update the
      // details from it rather than only filling blanks.
      if (body.resume && !body.resume.isDefault) {
        await switchResume(body.resume, body.warning);
        return;
      }
      const filled: Key[] = body.filled ?? [];
      await load();
      setFresh(filled);
      setNotice({
        ok: !body.warning,
        text: body.warning
          ? `Uploaded, but: ${body.warning}`
          : filled.length
            ? `Resume added, and ${filled.length} detail${filled.length === 1 ? '' : 's'} filled in from it: ${filled.map(labelOf).join(', ')}.`
            : 'Resume added.',
      });
    } catch (e) {
      setNotice({ ok: false, text: (e as Error).message });
    } finally {
      setUploading(false);
    }
  }

  /**
   * Switch the resume used for applications, and bring the details in line
   * with it. Unlike "Autofill from resume" this overwrites: picking a resume
   * says it is the current one. A detail the resume does not state is left
   * as it is rather than cleared.
   */
  async function switchResume(r: Pick<Resume, 'id' | 'filename'>, warning?: string) {
    setNotice(null);
    const caveat = warning ? ` Note: ${warning}` : '';
    try {
      await api(`/api/resume/${r.id}/default`, { method: 'POST' });
      const d = await api<{ details: Record<string, string> }>('/api/profile/autofill');
      const changed = Object.entries(d.details).filter(
        ([k, v]) => trimmed(v) && trimmed(v) !== trimmed(profile[k as Key]),
      );
      await load();
      if (!changed.length) {
        setNotice({ ok: true, text: `Now using ${r.filename}. Your details already match it.${caveat}` });
        return;
      }
      edit(Object.fromEntries(changed) as Partial<Profile>);
      setFresh(changed.map(([k]) => k as Key));
      setNotice({
        ok: true,
        text: `Now using ${r.filename}. Updated from it: ${changed
          .map(([k, v]) => {
            const was = trimmed(profile[k as Key]);
            return was ? `${labelOf(k)} (was ${was}, now ${v})` : `${labelOf(k)} (${v})`;
          })
          .join('; ')}.${caveat}`,
      });
    } catch (e) {
      setNotice({ ok: false, text: (e as Error).message });
    }
  }

  /** Fill the empty boxes from the resume; autosave takes it from there. */
  async function autofill() {
    setFilling(true);
    setNotice(null);
    try {
      const d = await api<{ details: Record<string, string>; reason?: string }>('/api/profile/autofill');
      const empty = Object.entries(d.details).filter(([k, v]) => v && !trimmed(profile[k as Key]));
      if (!empty.length) {
        setNotice({ ok: true, text: d.reason ?? 'Nothing new to fill: every detail your resume has is already here.' });
      } else {
        edit(Object.fromEntries(empty) as Partial<Profile>);
        setFresh(empty.map(([k]) => k as Key));
        setNotice({ ok: true, text: `Filled ${empty.map(([k]) => labelOf(k)).join(', ')} from your resume.` });
      }
    } catch (e) {
      setNotice({ ok: false, text: (e as Error).message });
    } finally {
      setFilling(false);
    }
  }

  const filledCount = FIELDS.filter(([k]) => trimmed(profile[k])).length + (profile.resumes?.length ? 1 : 0);
  const totalCount = FIELDS.length + 1;
  const canSave = trimmed(profile.fullName) && trimmed(profile.firstName) && trimmed(profile.email);

  const initials = profile.fullName
    ? profile.fullName.split(' ').map(n => n[0]).join('').toUpperCase().slice(0, 2)
    : 'HP';

  return (
    <div className={s.page}>
      {/* Profile Header */}
      <div className={s.profileHeader}>
        <div className={s.avatar}>
          <span>{initials}</span>
        </div>
        <div className={s.profileInfo}>
          <h1>{profile.fullName || 'Your Name'}</h1>
          <p>Every application is filled in from here.</p>
        </div>
        <div className={s.saveStatus}>
          <div className={s.statusBadge}>
            <Icon name="check" size={12} />
            <span>Profile complete</span>
          </div>
          <div className={s.autosaveText}>Saved automatically</div>
        </div>
      </div>

      {/* Main Layout */}
      <div className={s.layout}>
        {/* Left Sidebar */}
        <aside className={s.sidebar}>
          <nav className={s.sidebarNav}>
            {TABS.map((tab) => (
              <button
                key={tab.id}
                className={`${s.navItem} ${activeTab === tab.id ? s.active : ''}`}
                onClick={() => setActiveTab(tab.id)}
              >
                <Icon name={tab.icon} size={16} />
                {tab.label}
              </button>
            ))}
          </nav>
        </aside>

        {/* Main Content */}
        <main className={s.content}>
          {notice && (
            <div className={`notice ${notice.ok ? 'good' : 'bad'}`} role="status">
              <span className={s.toast}>
                <Icon name={notice.ok ? 'checkCircle' : 'alert'} size={15} /> {notice.text}
              </span>
            </div>
          )}

          {activeTab === 'resume' && (
            <>
              <section className={s.contentSection}>
                <div className={s.sectionHeader}>
                  <h2>Resume</h2>
                  <p>Attached to every application. It is the only source the AI may use for claims about you.</p>
                </div>

                <label
                  className={`${s.addButton} ${dragOver ? s.over : ''} ${uploading ? s.busy : ''}`}
                  onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragOver(false);
                    const f = e.dataTransfer.files?.[0];
                    if (f && !uploading) void upload(f);
                  }}
                >
                  <input
                    type="file"
                    accept=".pdf,.doc,.docx"
                    disabled={uploading}
                    onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); e.target.value = ''; }}
                  />
                  <Icon name={uploading ? 'refresh' : 'arrowUp' } size={16} className={uploading ? 'spin' : undefined} />
                  <span>Add another</span>
                </label>

                {profile.resumes?.length ? (
                  <div className={s.fileCard}>
                    <div className={s.fileIcon}>
                      <Icon name="text" size={24} />
                    </div>
                    <div className={s.fileInfo}>
                      <div className={s.fileName}>{profile.resumes[0]?.filename}</div>
                      <div className={s.fileSize}>{profile.resumes[0] ? (profile.resumes[0].bytes / 1024).toFixed(0) : '0'} KB</div>
                    </div>
                    <button className={s.usedBadge}>
                      Used for applications
                    </button>
                  </div>
                ) : null}
              </section>

              <section className={s.contentSection}>
                <div className={s.sectionHeader}>
                  <h2>Contact</h2>
                  <p>These fill the name and contact half of every form directly, with no AI involved.</p>
                </div>

                <button
                  type="button"
                  className={s.autofillBtn}
                  onClick={autofill}
                  disabled={filling}
                >
                  <Icon name="sparkles" size={14} className={filling ? 'spin' : undefined} />
                  {filling ? 'Reading…' : 'Autofill from resume'}
                </button>

                <div className={s.formFields}>
                  <label className={s.field}>
                    <span>Full name</span>
                    <input
                      type="text"
                      value={profile.fullName ?? ''}
                      placeholder="Your full name"
                      onChange={(e) => edit({ fullName: e.target.value })}
                    />
                    <small>Forms get first name "{profile.firstName || '...'}" and last name "{profile.lastName || '...'}".</small>
                    <a href="#" className={s.editSplit}>Edit split</a>
                  </label>

                  <label className={s.field}>
                    <span>Email</span>
                    <input
                      type="email"
                      value={profile.email ?? ''}
                      placeholder="you@example.com"
                      onChange={(e) => edit({ email: e.target.value })}
                    />
                  </label>

                  <label className={s.field}>
                    <span>Phone</span>
                    <input
                      type="tel"
                      value={profile.phone ?? ''}
                      placeholder="+91 98765 43210"
                      onChange={(e) => edit({ phone: e.target.value })}
                    />
                  </label>
                </div>
              </section>
            </>
          )}

          {activeTab === 'contact' && (
            <section className={s.contentSection}>
              <div className={s.sectionHeader}>
                <h2>Contact</h2>
                <p>These fill the name and contact half of every form directly, with no AI involved.</p>
              </div>

              <button
                type="button"
                className={s.autofillBtn}
                onClick={autofill}
                disabled={filling}
              >
                <Icon name="sparkles" size={14} className={filling ? 'spin' : undefined} />
                {filling ? 'Reading…' : 'Autofill from resume'}
              </button>

              <div className={s.formFields}>
                {GROUPS.filter(g => g.title === 'Name' || g.title === 'Contact').map((g) => (
                  <div className={s.group} key={g.title}>
                    <div className={s.groupTitle}><Icon name={g.icon} size={14} /> {g.title}</div>
                    <div className={s.row}>
                      {g.fields.map(([k, label, placeholder]) => (
                        <label className={`${s.field} ${fresh.includes(k) ? s.fresh : ''}`} key={k}>
                          <span>{label}</span>
                          <input
                            type={k === 'email' ? 'email' : k === 'phone' ? 'tel' : 'text'}
                            value={(profile[k] as string) ?? ''}
                            placeholder={placeholder}
                            onChange={(e) => edit({ [k]: e.target.value } as Partial<Profile>)}
                            onBlur={(e) => {
                              if (URL_FIELDS.includes(k) && e.target.value.trim()) edit({ [k]: asUrl(e.target.value.trim()) } as Partial<Profile>);
                            }}
                          />
                        </label>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {activeTab === 'links' && (
            <section className={s.contentSection}>
              <div className={s.sectionHeader}>
                <h2>Links</h2>
                <p>Your social profiles and portfolio.</p>
              </div>

              <div className={s.formFields}>
                {GROUPS.filter(g => g.title === 'Links').map((g) => (
                  <div className={s.group} key={g.title}>
                    <div className={s.groupTitle}><Icon name={g.icon} size={14} /> {g.title}</div>
                    <div className={s.row}>
                      {g.fields.map(([k, label, placeholder]) => (
                        <label className={`${s.field} ${fresh.includes(k) ? s.fresh : ''}`} key={k}>
                          <span>{label}</span>
                          <input
                            type="text"
                            value={(profile[k] as string) ?? ''}
                            placeholder={placeholder}
                            onChange={(e) => edit({ [k]: e.target.value } as Partial<Profile>)}
                            onBlur={(e) => {
                              if (URL_FIELDS.includes(k) && e.target.value.trim()) edit({ [k]: asUrl(e.target.value.trim()) } as Partial<Profile>);
                            }}
                          />
                        </label>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {activeTab === 'authorization' && (
            <section className={s.contentSection}>
              <div className={s.sectionHeader}>
                <h2>Work Authorization</h2>
                <p>Your visa status and work eligibility.</p>
              </div>

              <div className={s.formFields}>
                {GROUPS.filter(g => g.title === 'Location').map((g) => (
                  <div className={s.group} key={g.title}>
                    <div className={s.groupTitle}><Icon name={g.icon} size={14} /> {g.title}</div>
                    <div className={s.row}>
                      {g.fields.map(([k, label, placeholder]) => (
                        <label className={`${s.field} ${fresh.includes(k) ? s.fresh : ''}`} key={k}>
                          <span>{label}</span>
                          <input
                            type="text"
                            value={(profile[k] as string) ?? ''}
                            placeholder={placeholder}
                            onChange={(e) => edit({ [k]: e.target.value } as Partial<Profile>)}
                          />
                        </label>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {activeTab === 'preferences' && (
            <section className={s.contentSection}>
              <div className={s.sectionHeader}>
                <h2>Preferences</h2>
                <p>Your job search preferences and salary expectations.</p>
              </div>

              <div className={s.formFields}>
                {GROUPS.filter(g => g.title === 'Salary').map((g) => (
                  <div className={s.group} key={g.title}>
                    <div className={s.groupTitle}><Icon name={g.icon} size={14} /> {g.title}</div>
                    <div className={s.row}>
                      {g.fields.map(([k, label, placeholder]) => (
                        <label className={`${s.field} ${fresh.includes(k) ? s.fresh : ''}`} key={k}>
                          <span>{label}</span>
                          <input
                            type="text"
                            value={(profile[k] as string) ?? ''}
                            placeholder={placeholder}
                            onChange={(e) => edit({ [k]: e.target.value } as Partial<Profile>)}
                          />
                        </label>
                      ))}
                    </div>
                  </div>
                ))}

                <div className={s.group}>
                  <div className={s.groupTitle}><Icon name="message" size={14} /> About you</div>
                  <label className={s.field}>
                    <span>Summary — used to ground cover letters</span>
                    <textarea
                      value={profile.summary ?? ''}
                      placeholder="Two or three sentences on what you do and what you are looking for."
                      onChange={(e) => edit({ summary: e.target.value })}
                    />
                  </label>
                </div>
              </div>
            </section>
          )}

          {activeTab === 'experience' && (
            <>
              {profile.id && (
                <History
                  facts={profile.facts ?? []}
                  onError={(text) => setNotice({ ok: false, text })}
                  kind="employment"
                />
              )}

              {profile.id && (
                <JobSearchFocus
                  facts={profile.facts ?? []}
                  onError={(text) => setNotice({ ok: false, text })}
                />
              )}
            </>
          )}

          {activeTab === 'education' && (
            <>
              {profile.id && (
                <History
                  facts={profile.facts ?? []}
                  onError={(text) => setNotice({ ok: false, text })}
                  kind="education"
                />
              )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}

function SaveStatus({ state }: { state: SaveState }) {
  const style = { marginTop: '.5rem', fontSize: 'var(--fs-xs)', display: 'flex', alignItems: 'center', gap: '.35rem' } as const;
  switch (state.kind) {
    case 'saving':
      return <div style={{ ...style, color: 'var(--muted)' }} role="status"><Icon name="refresh" size={12} className="spin" /> Saving…</div>;
    case 'saved':
      return <div style={{ ...style, color: 'var(--good)' }} role="status"><Icon name="check" size={12} /> All changes saved</div>;
    case 'waiting':
      return <div style={{ ...style, color: 'var(--muted)' }} role="status">{state.reason}</div>;
    case 'error':
      return <div style={{ ...style, color: 'var(--bad)' }} role="alert"><Icon name="alert" size={12} /> Not saved: {state.reason}</div>;
    default:
      return <div style={{ ...style, color: 'var(--muted)' }}>Changes save automatically</div>;
  }
}

/** A field key as the form labels it, for messages. */
function labelOf(key: string): string {
  return FIELDS.find(([k]) => k === key)?.[1] ?? key;
}
