'use client';

import { useEffect, useRef, useState } from 'react';
import { api } from '../../lib/api';
import { friendlyError } from '../../lib/errors';
import { Icon } from '../../components/Icon';
import s from './profile.module.css';
import { EducationSection, type School } from './EducationSection';

interface Fact { id: string; key: string; label: string; value: string }

/**
 * Jobs and schools, stored as profile facts `employment.1`, `education.1`, ...
 * (most recent first), each a line of "Field: value | Field: value". That is
 * the shape the engine's `historyFromFacts` reads, so the forms' "Add another"
 * sections are filled from here.
 */
type Kind = 'employment' | 'education';
type Entry = Record<string, string>;

const SECTIONS: Record<Kind, { title: string; one: string; fields: [string, string][] }> = {
  employment: {
    title: 'Experience',
    one: 'job',
    fields: [['Company', 'Deliveroo'], ['Title', 'Software Engineer'], ['Location', 'Bangalore'], ['Start', 'Oct 2025'], ['End', 'Feb 2026'], ['Description', 'Built event-driven partner and item labelling platform using AWS Lambda, SQS, DynamoDB Streams, EventBridge, and SNS']],
  },
  education: {
    title: 'Education',
    one: 'school',
    fields: [['School', ''], ['Degree', 'Bachelor of Technology'], ['Discipline', 'e.g. Computer Science'], ['Location', ''], ['Start', '2017'], ['End', '2021'], ['CGPA', ''], ['Honors', 'Awards, distinctions']],
  },
};

const KINDS = Object.keys(SECTIONS) as Kind[];


function parse(value: string): Entry {
  const entry: Entry = {};
  for (const part of value.split('|')) {
    const i = part.indexOf(':');
    if (i > 0) entry[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return entry;
}

/** Blank fields are left out, never written as empty. */
const serialise = (e: Entry) =>
  Object.entries(e)
    .map(([k, v]) => [k, v.replace(/\|/g, '/').trim()])
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}: ${v}`)
    .join(' | ');

function fromFacts(facts: Fact[], kind: Kind): Entry[] {
  return facts
    .map((f) => ({ n: Number(new RegExp(`^${kind}\\.(\\d+)$`).exec(f.key)?.[1]), f }))
    .filter((x) => Number.isFinite(x.n))
    .sort((a, b) => a.n - b.n)
    .map((x) => parse(x.f.value));
}

/** Convert Entry[] to School[] for EducationSection. Maps PascalCase keys to lowercase. */
function entriesToSchools(entries: Entry[]): School[] {
  return entries.map((e) => ({
    school: e.School ?? '',
    degree: e.Degree ?? '',
    discipline: e.Discipline ?? '',
    location: e.Location ?? '',
    start: e.Start ?? '',
    end: e.End ?? '',
    cgpa: e.CGPA ?? '',
    honors: e.Honors ?? '',
  }));
}

/** Convert School[] back to Entry[] for serialization. Maps lowercase keys to PascalCase. */
function schoolsToEntries(schools: School[]): Entry[] {
  return schools.map((s) => ({
    School: s.school,
    Degree: s.degree,
    Discipline: s.discipline,
    Location: s.location,
    Start: s.start,
    End: s.end,
    CGPA: s.cgpa,
    Honors: s.honors,
  }));
}

/** Strip pipe characters to prevent breaking the pipe-separated serialization. */
function stripPipe(value: string): string {
  return value.replace(/\|/g, '/');
}

export function History({ facts, onError, kind }: { facts: Fact[]; onError: (msg: string) => void; kind: Kind }) {
  const [entries, setEntries] = useState<Record<Kind, Entry[]>>(() => ({
    employment: fromFacts(facts, 'employment'),
    education: fromFacts(facts, 'education'),
  }));
  const [saved, setSaved] = useState<Record<Kind, number>>(() => ({
    employment: fromFacts(facts, 'employment').length,
    education: fromFacts(facts, 'education').length,
  }));
  const [status, setStatus] = useState<string | null>(null);
  const [extracting, setExtracting] = useState(false);
  // Education schools state for EducationSection
  const [schools, setSchools] = useState<School[]>(() => entriesToSchools(fromFacts(facts, 'education')));
  // Fact ids by key, so a removed entry's trailing key can be deleted.
  const ids = useRef(new Map(facts.map((f) => [f.key, f.id])));

  useEffect(() => {
    ids.current = new Map(facts.map((f) => [f.key, f.id]));
  }, [facts]);

  // Keep schools in sync with education entries when facts change
  useEffect(() => {
    setSchools(entriesToSchools(entries.education));
  }, [entries.education]);

  async function reExtractFromResume() {
    setExtracting(true);
    setStatus('Extracting from resume…');
    try {
      await api('/api/profile/re-extract', { method: 'POST' });
      setStatus('Extracted! Refreshing…');
      // Trigger a page reload to pick up the new facts
      setTimeout(() => window.location.reload(), 1000);
    } catch (e) {
      setStatus(null);
      onError(friendlyError(e, { title: "Couldn't re-read your resume" }));
    } finally {
      setExtracting(false);
    }
  }

  /** Rewrite the whole list, so numbering stays 1..n after a removal. */
  async function persist(kind: Kind, list: Entry[]) {
    setStatus('Saving…');
    try {
      const kept = list.filter((e) => serialise(e));
      for (const [i, e] of kept.entries()) {
        const key = `${kind}.${i + 1}`;
        const { fact } = await api<{ fact: Fact }>('/api/facts', {
          method: 'POST',
          body: JSON.stringify({ key, label: `${SECTIONS[kind].title} ${i + 1}`, value: serialise(e), kind: 'TEXT' }),
        });
        ids.current.set(key, fact.id);
      }
      for (let n = kept.length + 1; n <= saved[kind]; n++) {
        const id = ids.current.get(`${kind}.${n}`);
        if (id) await api(`/api/facts/${id}`, { method: 'DELETE' });
        ids.current.delete(`${kind}.${n}`);
      }
      setSaved((s) => ({ ...s, [kind]: kept.length }));
      setStatus('Saved');
    } catch (e) {
      setStatus(null);
      onError(friendlyError(e, { title: "Couldn't save your history" }));
    }
  }

  const update = (kind: Kind, i: number, field: string, value: string) =>
    setEntries((all) => ({ ...all, [kind]: all[kind].map((e, j) => (j === i ? { ...e, [field]: value } : e)) }));

  /** Handle EducationSection changes: strip pipes, convert to entries, and persist. */
  const handleSchoolsChange = (nextSchools: School[]) => {
    // Strip pipe characters from all values
    const cleanedSchools = nextSchools.map((s) => ({
      school: stripPipe(s.school),
      degree: stripPipe(s.degree),
      discipline: stripPipe(s.discipline),
      location: stripPipe(s.location),
      start: stripPipe(s.start),
      end: stripPipe(s.end),
      cgpa: stripPipe(s.cgpa),
      honors: stripPipe(s.honors),
    }));
    setSchools(cleanedSchools);
    const nextEntries = schoolsToEntries(cleanedSchools);
    setEntries((all) => ({ ...all, education: nextEntries }));
    void persist('education', nextEntries);
  };

  function remove(kind: Kind, i: number) {
    const list = entries[kind].filter((_, j) => j !== i);
    setEntries((all) => ({ ...all, [kind]: list }));
    void persist(kind, list);
  }

  return (
    <section className={s.contentSection}>
      <div className={s.sectionHeader}>
        <h2>{SECTIONS[kind].title}</h2>
        <p>Most recent first. Fills the {SECTIONS[kind].title} rows on application forms. Leave a box blank when you don&apos;t know it; nothing is guessed.</p>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: 'var(--space-4)' }}>
        <button
          type="button"
          className={s.autofillBtn}
          onClick={reExtractFromResume}
          disabled={extracting}
          title={`Extract ${SECTIONS[kind].title.toLowerCase()} from your resume`}
        >
          <Icon name="sparkles" size={14} className={extracting ? 'spin' : undefined} />
          {extracting ? 'Extracting…' : 'Extract from resume'}
        </button>
        {status && <span className={s.fileMeta} role="status">{status}</span>}
      </div>

      <div className={s.formFields}>
        <div className={s.group}>
          {entries[kind].map((entry, i) => (
            <div className={s.historyEntry} key={i}>
              <div className={s.historyHead}>
                <strong>{i + 1}. {entry.Company || entry.School || `New ${SECTIONS[kind].one}`}</strong>
                <button
                  type="button"
                  className={s.removeLink}
                  onClick={() => remove(kind, i)}
                  title={`Remove this ${SECTIONS[kind].one}`}
                  aria-label={`Remove ${SECTIONS[kind].one} ${i + 1}`}
                >
                  Remove this {SECTIONS[kind].one}
                </button>
              </div>
              <div className={s.row}>
                {SECTIONS[kind].fields.map(([field, placeholder]) => (
                  <label className={s.field} key={field}>
                    <span>{field}</span>
                    {field === 'Description' || field === 'Honors' ? (
                      <textarea
                        value={entry[field] ?? ''}
                        placeholder={placeholder}
                        onChange={(e) => update(kind, i, field, e.target.value)}
                        onBlur={() => void persist(kind, entries[kind])}
                        rows={3}
                      />
                    ) : (
                      <input
                        value={entry[field] ?? ''}
                        placeholder={placeholder}
                        onChange={(e) => update(kind, i, field, e.target.value)}
                        onBlur={() => void persist(kind, entries[kind])}
                      />
                    )}
                  </label>
                ))}
              </div>
            </div>
          ))}
          <div>
            <button
              type="button"
              className={s.ghostBtn}
              onClick={() => setEntries((all) => ({ ...all, [kind]: [...all[kind], {}] }))}
            >
              + Add {SECTIONS[kind].one}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
