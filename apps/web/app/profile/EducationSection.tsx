'use client';

import { useState } from 'react';
import type { ReactNode } from 'react';
import styles from './EducationSection.module.css';

export type School = {
  school: string;
  degree: string;
  discipline: string;
  location: string;
  start: string;
  end: string;
  cgpa: string;
  honors: string;
};

const EMPTY_SCHOOL: School = {
  school: '',
  degree: '',
  discipline: '',
  location: '',
  start: '',
  end: '',
  cgpa: '',
  honors: '',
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

function schoolSubtitle(s: School) {
  const years = s.start && s.end ? `${s.start} to ${s.end}` : s.start || s.end;
  return [s.degree, years].filter(Boolean).join(', ');
}

export function EducationSection({
  schools,
  onChange,
  onExtract,
  extracting = false,
}: {
  schools: School[];
  onChange: (next: School[]) => void;
  onExtract?: () => void;
  extracting?: boolean;
}) {
  const [removedSchool, setRemovedSchool] = useState<{ school: School; index: number } | null>(null);

  const update = (index: number, patch: Partial<School>) =>
    onChange(schools.map((s, i) => (i === index ? { ...s, ...patch } : s)));
  const remove = (index: number) => {
    const school = schools[index];
    if (school) {
      setRemovedSchool({ school, index });
      onChange(schools.filter((_, i) => i !== index));
    }
  };
  const undoRemove = () => {
    if (removedSchool) {
      const newSchools = [...schools];
      newSchools.splice(removedSchool.index, 0, removedSchool.school);
      onChange(newSchools);
      setRemovedSchool(null);
    }
  };
  const add = () => onChange([...schools, { ...EMPTY_SCHOOL }]);

  return (
    <section className={styles.section}>
      <header className={styles.header}>
        <div>
          <h2 className={styles.title}>Education</h2>
          <p className={styles.description}>
            Most recent first. This fills the education fields on application forms. Anything you
            leave blank stays blank.
          </p>
        </div>
        {onExtract && (
          <button type="button" className={styles.secondaryButton} onClick={onExtract} disabled={extracting}>
            {extracting ? 'Reading…' : 'Fill from resume'}
          </button>
        )}
      </header>

      {removedSchool && (
        <div className={styles.undoToast}>
          <span>Removed. </span>
          <button type="button" className={styles.undoButton} onClick={undoRemove}>
            Undo
          </button>
        </div>
      )}

      <div className={styles.schools}>
        {schools.map((s, i) => (
          <div key={i} className={styles.school}>
            <div className={styles.schoolHeader}>
              <div>
                <h3 className={styles.schoolName}>{s.school || 'New school'}</h3>
                <p className={styles.schoolMeta}>School {i + 1}</p>
              </div>
              <button
                type="button"
                className={styles.removeButton}
                onClick={() => remove(i)}
                aria-label={`Remove ${s.school || 'this school'}`}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6" />
                </svg>
                Remove
              </button>
            </div>

            <div className={styles.grid}>
              <Field label="School" width="half">
                <input className={styles.input} value={s.school} onChange={(e) => update(i, { school: e.target.value })} autoComplete="organization" />
              </Field>
              <Field label="Location" width="half">
                <input className={styles.input} value={s.location} onChange={(e) => update(i, { location: e.target.value })} placeholder="City, State, Country" />
              </Field>

              <Field label="Degree" width="half">
                <input className={styles.input} value={s.degree} onChange={(e) => update(i, { degree: e.target.value })} placeholder="e.g. Bachelor of Technology" />
              </Field>
              <Field label="Field of study" optional width="half">
                <input className={styles.input} value={s.discipline} onChange={(e) => update(i, { discipline: e.target.value })} placeholder="e.g. Computer Science" />
              </Field>

              <Field label="Start year" width="quarter">
                <input className={styles.input} value={s.start} onChange={(e) => update(i, { start: e.target.value })} inputMode="numeric" maxLength={4} placeholder="2017" />
              </Field>
              <Field label="End year" width="quarter">
                <input className={styles.input} value={s.end} onChange={(e) => update(i, { end: e.target.value })} inputMode="numeric" maxLength={4} placeholder="2021" />
              </Field>
              <Field label="CGPA or grade" optional hint="Include the scale, like 8.05/10." width="quarter">
                <input className={styles.input} value={s.cgpa} onChange={(e) => update(i, { cgpa: e.target.value })} placeholder="8.05/10" />
              </Field>

              <Field label="Honors and awards" optional width="full">
                <textarea className={styles.textarea} rows={3} value={s.honors} onChange={(e) => update(i, { honors: e.target.value })} placeholder="Scholarships, rank, distinctions" />
              </Field>
            </div>
          </div>
        ))}
      </div>

      <button type="button" className={styles.addButton} onClick={add}>
        + Add school
      </button>
    </section>
  );
}
