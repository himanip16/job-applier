'use client';

import type { ReactNode } from 'react';
import styles from './ExperienceSection.module.css';

export type Job = {
  company: string;
  title: string;
  location: string;
  start: string;
  end: string;
  description: string;
};

const EMPTY_JOB: Job = {
  company: '',
  title: '',
  location: '',
  start: '',
  end: '',
  description: '',
};

// The label wraps the input, so clicking the label focuses the field.
function Field({
  label,
  optional,
  hint,
  width,
  children,
}: {
  label: string;
  optional?: boolean;
  hint?: string;
  width: 'full' | 'half' | 'quarter';
  children: ReactNode;
}) {
  return (
    <label className={`${styles.field} ${styles[width]}`}>
      <span className={styles.labelRow}>
        {label}
        {optional && <span className={styles.optional}>Optional</span>}
      </span>
      {children}
      {hint && <span className={styles.hint}>{hint}</span>}
    </label>
  );
}

function jobSubtitle(j: Job) {
  const years = j.start && j.end ? `${j.start} to ${j.end}` : j.start || j.end;
  return [j.title, years].filter(Boolean).join(', ');
}

export function ExperienceSection({
  jobs,
  onChange,
  onExtract,
  extracting = false,
}: {
  jobs: Job[];
  onChange: (next: Job[]) => void;
  onExtract?: () => void;
  extracting?: boolean;
}) {
  const update = (index: number, patch: Partial<Job>) =>
    onChange(jobs.map((j, i) => (i === index ? { ...j, ...patch } : j)));
  const remove = (index: number) => onChange(jobs.filter((_, i) => i !== index));
  const add = () => onChange([...jobs, { ...EMPTY_JOB }]);

  return (
    <section className={styles.section}>
      <header className={styles.header}>
        <div>
          <h2 className={styles.title}>Experience</h2>
          <p className={styles.description}>
            Most recent first. This fills the experience fields on application forms. Anything you
            leave blank stays blank.
          </p>
        </div>
        {onExtract && (
          <button type="button" className={styles.secondaryButton} onClick={onExtract} disabled={extracting}>
            {extracting ? 'Reading resume…' : 'Fill from resume'}
          </button>
        )}
      </header>

      <div className={styles.jobs}>
        {jobs.map((j, i) => (
          <div key={i} className={styles.job}>
            <div className={styles.jobHeader}>
              <div>
                <h3 className={styles.companyName}>{j.company || 'New job'}</h3>
                {jobSubtitle(j) && <p className={styles.jobMeta}>{jobSubtitle(j)}</p>}
              </div>
              <button
                type="button"
                className={styles.removeButton}
                onClick={() => remove(i)}
                aria-label={`Remove ${j.company || 'this job'}`}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6" />
                </svg>
                Remove
              </button>
            </div>

            <div className={styles.grid}>
              <Field label="Company" width="full">
                <input className={styles.input} value={j.company} onChange={(e) => update(i, { company: e.target.value })} autoComplete="organization" />
              </Field>

              <Field label="Title" width="half">
                <input className={styles.input} value={j.title} onChange={(e) => update(i, { title: e.target.value })} placeholder="e.g. Software Engineer" />
              </Field>
              <Field label="Location" width="half">
                <input className={styles.input} value={j.location} onChange={(e) => update(i, { location: e.target.value })} placeholder="City, State, Country" />
              </Field>

              <Field label="Start date" width="half">
                <input className={styles.input} value={j.start} onChange={(e) => update(i, { start: e.target.value })} placeholder="e.g. Oct 2025" />
              </Field>
              <Field label="End date" optional width="half">
                <input className={styles.input} value={j.end} onChange={(e) => update(i, { end: e.target.value })} placeholder="e.g. Feb 2026 or Present" />
              </Field>

              <Field label="Description" optional width="full">
                <textarea className={styles.textarea} rows={4} value={j.description} onChange={(e) => update(i, { description: e.target.value })} placeholder="Key responsibilities, achievements, technologies used" />
              </Field>
            </div>
          </div>
        ))}
      </div>

      <button type="button" className={styles.addButton} onClick={add}>
        + Add job
      </button>
    </section>
  );
}
