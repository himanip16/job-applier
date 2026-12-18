import { describe, expect, it } from 'vitest';
import { jobMatchesPlan } from '../src/discovery/titleMatch.js';

/**
 * A labelled set of real-looking titles for the title gate.
 *
 * `jobMatchesPlan` decides whether a posting found on a board is something the
 * candidate asked for, and it has grown by fallbacks. The cases below are the
 * ones that should be obvious, in both directions, across several plans:
 * keep what is clearly the same kind of work, drop what is clearly another
 * job or another field. Borderline software-family titles (fullstack under a
 * backend plan, backend under a frontend plan) are deliberately left out
 * until the matching policy for them is decided - they would encode today's
 * accident as the answer.
 *
 * Precision and recall are asserted, not just the individual cases, so a
 * change that fixes one title by breaking two others is caught.
 */

interface Case {
  plan: string[];
  title: string;
  keep: boolean;
  why: string;
}

const BACKEND = ['Senior Backend Engineer', 'Software Engineer'];
const FRONTEND = ['Frontend Engineer', 'React Developer'];
const DATA_PLATFORM = ['Data Engineer', 'Platform Engineer'];

const CASES: Case[] = [
  // ---- backend plan: the engineers it is for -------------------------------
  { plan: BACKEND, title: 'Senior Backend Engineer', keep: true, why: 'the plan title itself' },
  { plan: BACKEND, title: 'Backend Engineer', keep: true, why: 'same role, no level' },
  { plan: BACKEND, title: 'Backend Developer', keep: true, why: 'developer means engineer' },
  { plan: BACKEND, title: 'Software Engineer', keep: true, why: 'the generic role in the plan' },
  { plan: BACKEND, title: 'Senior Software Engineer', keep: true, why: 'level does not change the kind' },
  { plan: BACKEND, title: 'Software Development Engineer II', keep: true, why: 'Amazon spelling of the same job' },
  { plan: BACKEND, title: 'SDE II', keep: true, why: 'the abbreviation of the same' },
  { plan: BACKEND, title: 'Member of Technical Staff', keep: true, why: 'MTS is a software engineer title' },
  { plan: BACKEND, title: 'Software Engineer, Payments', keep: true, why: 'team suffix is not a different job' },
  { plan: BACKEND, title: 'Junior Backend Engineer', keep: true, why: 'seniority is a separate gate' },

  // ---- backend plan: other jobs and other fields --------------------------
  { plan: BACKEND, title: 'Frontend Engineer', keep: false, why: 'other side of the stack' },
  { plan: BACKEND, title: 'Sales Engineer', keep: false, why: 'a sales role with engineer in the name' },
  { plan: BACKEND, title: 'Technical Recruiter', keep: false, why: 'not engineering' },
  { plan: BACKEND, title: 'Product Designer', keep: false, why: 'design, not engineering' },
  { plan: BACKEND, title: 'Marketing Manager', keep: false, why: 'not engineering' },
  { plan: BACKEND, title: 'Account Executive', keep: false, why: 'sales' },
  { plan: BACKEND, title: 'Warehouse Associate', keep: false, why: 'not a desk job' },
  { plan: BACKEND, title: 'Mechanical Engineer', keep: false, why: 'engineer, different field' },
  { plan: BACKEND, title: 'Data Scientist', keep: false, why: 'science, not software engineering' },
  { plan: BACKEND, title: 'QA Engineer', keep: false, why: 'testing, not development' },
  { plan: BACKEND, title: 'Engineering Manager', keep: false, why: 'manages engineers instead' },
  { plan: BACKEND, title: 'Machine Learning Engineer', keep: false, why: 'different specialism' },
  { plan: BACKEND, title: 'iOS Engineer', keep: false, why: 'mobile, not backend' },
  { plan: BACKEND, title: 'Customer Success Manager', keep: false, why: 'not engineering' },
  { plan: BACKEND, title: 'Nurse Practitioner', keep: false, why: 'outside tech entirely' },

  // ---- frontend plan ------------------------------------------------------
  { plan: FRONTEND, title: 'Frontend Engineer', keep: true, why: 'the plan title itself' },
  { plan: FRONTEND, title: 'Frontend Developer', keep: true, why: 'developer means engineer' },
  { plan: FRONTEND, title: 'React Developer', keep: true, why: 'the plan title itself' },
  { plan: FRONTEND, title: 'React Engineer', keep: true, why: 'same skill, engineer spelling' },
  { plan: FRONTEND, title: 'Senior Frontend Engineer', keep: true, why: 'level does not change the kind' },
  { plan: FRONTEND, title: 'Data Scientist', keep: false, why: 'different field' },
  { plan: FRONTEND, title: 'Sales Engineer', keep: false, why: 'sales' },
  { plan: FRONTEND, title: 'Technical Recruiter', keep: false, why: 'not engineering' },
  { plan: FRONTEND, title: 'Product Designer', keep: false, why: 'design' },
  { plan: FRONTEND, title: 'iOS Engineer', keep: false, why: 'mobile, not web frontend' },
  { plan: FRONTEND, title: 'QA Engineer', keep: false, why: 'testing' },
  { plan: FRONTEND, title: 'Engineering Manager', keep: false, why: 'management' },

  // ---- data/platform plan -------------------------------------------------
  { plan: DATA_PLATFORM, title: 'Data Engineer', keep: true, why: 'the plan title itself' },
  { plan: DATA_PLATFORM, title: 'Senior Data Engineer', keep: true, why: 'level does not change the kind' },
  { plan: DATA_PLATFORM, title: 'Data Platform Engineer', keep: true, why: 'both plan tracks at once' },
  { plan: DATA_PLATFORM, title: 'Platform Engineer', keep: true, why: 'the plan title itself' },
  { plan: DATA_PLATFORM, title: 'Cloud Platform Engineer', keep: true, why: 'platform with a qualifier' },
  { plan: DATA_PLATFORM, title: 'Data Scientist', keep: false, why: 'science, not engineering' },
  { plan: DATA_PLATFORM, title: 'Data Analyst', keep: false, why: 'analysis, not engineering' },
  { plan: DATA_PLATFORM, title: 'Sales Engineer', keep: false, why: 'sales' },
  { plan: DATA_PLATFORM, title: 'Technical Recruiter', keep: false, why: 'not engineering' },
  { plan: DATA_PLATFORM, title: 'Machine Learning Engineer', keep: false, why: 'different specialism' },
  { plan: DATA_PLATFORM, title: 'Product Manager', keep: false, why: 'not engineering' },
];

describe('jobMatchesPlan golden set', () => {
  it('keeps the same kind of work and drops other jobs', () => {
    const misses: string[] = [];
    let truePositive = 0;
    let falsePositive = 0;
    let falseNegative = 0;
    let trueNegative = 0;
    for (const c of CASES) {
      const got = jobMatchesPlan({ title: c.title, descriptionText: '' }, c.plan);
      if (got === c.keep) {
        if (got) truePositive++;
        else trueNegative++;
      } else {
        misses.push(`${c.keep ? 'DROPPED' : 'KEPT'} "${c.title}" (plan: ${c.plan.join(', ')}) - ${c.why}`);
        if (got) falsePositive++;
        else falseNegative++;
      }
    }
    const precision = truePositive + falsePositive ? truePositive / (truePositive + falsePositive) : 1;
    const recall = truePositive + falseNegative ? truePositive / (truePositive + falseNegative) : 1;

    // A regression that loses good titles hurts the candidate more than one
    // that keeps a stray, so recall is the stricter floor.
    expect(recall, `misses:\n${misses.join('\n')}`).toBeGreaterThanOrEqual(0.9);
    expect(precision, `misses:\n${misses.join('\n')}`).toBeGreaterThanOrEqual(0.8);
  });
});
