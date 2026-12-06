'use client';

import { useState } from 'react';
import { Icon } from '../../components/Icon';
import s from './runs-redesign.module.css';

interface CommonQuestion {
  label: string;
  usageCount: number;
}

interface QuickWin {
  id: string;
  title: string;
  company: string;
  ats: string;
  pendingQuestions: number;
}

interface StatusCount {
  label: string;
  count: number;
  color: string;
}

const commonQuestions: CommonQuestion[] = [
  { label: 'Expected salary?', usageCount: 24 },
  { label: 'Notice period?', usageCount: 31 },
  { label: 'Authorized to work in India?', usageCount: 43 },
];

const quickWins: QuickWin[] = [
  {
    id: '1',
    title: 'Software Engineer (L2)',
    company: 'SuperNetwork',
    ats: 'Twilio Greenhouse',
    pendingQuestions: 1,
  },
];

const statusCounts: StatusCount[] = [
  { label: 'Needs you', count: 43, color: '#e0a63a' },
  { label: 'In progress', count: 17, color: '#5b8cff' },
  { label: 'Submitted', count: 2, color: '#3ecf7e' },
  { label: 'Failed', count: 5, color: '#f16265' },
];

export default function RunsRedesignPage() {
  const [jobUrl, setJobUrl] = useState('');

  const handleApply = (e: React.FormEvent) => {
    e.preventDefault();
    if (jobUrl.trim()) {
      console.log('Applying to:', jobUrl);
      // Handle application logic
    }
  };

  const handleStartAnswering = () => {
    console.log('Start answering');
    // Navigate to questionnaire flow
  };

  const handleQuickAnswer = (id: string) => {
    console.log('Quick answer for:', id);
    // Navigate to answer page for this application
  };

  return (
    <div className={s.container}>
      {/* Hero Section - Waiting on you */}
      <section className={s.hero}>
        <div className={s.heroContent}>
          <div className={s.heroLeft}>
            <h1 className={s.heroTitle}>WAITING ON YOU</h1>
            <p className={s.heroSubtitle}>
              <span className={s.highlight}>43 applications</span> are one answer away.
            </p>
            <button className={s.startButton} onClick={handleStartAnswering}>
              Start answering
            </button>
            <p className={s.estimate}>About 4 minutes</p>
          </div>

          {/* Common Questions Cards */}
          <div className={s.commonQuestions}>
            {commonQuestions.map((q, index) => (
              <div key={index} className={s.questionCard}>
                <div className={s.questionLabel}>{q.label}</div>
                <div className={s.questionUsage}>Used in {q.usageCount} applications</div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Status Indicators */}
      <section className={s.statusSection}>
        <div className={s.statusGrid}>
          {statusCounts.map((status) => (
            <div key={status.label} className={s.statusCard}>
              <div className={s.statusCount} style={{ color: status.color }}>
                {status.count}
              </div>
              <div className={s.statusLabel}>{status.label}</div>
            </div>
          ))}
        </div>
      </section>

      {/* Apply Section */}
      <section className={s.applySection}>
        <form onSubmit={handleApply} className={s.applyForm}>
          <input
            type="url"
            placeholder="Paste a job link or type a company"
            value={jobUrl}
            onChange={(e) => setJobUrl(e.target.value)}
            className={s.applyInput}
          />
          <button type="submit" className={s.applyButton} disabled={!jobUrl.trim()}>
            Apply
          </button>
        </form>
      </section>

      {/* Quick Wins Section */}
      <section className={s.quickWinsSection}>
        <h2 className={s.sectionTitle}>Quick wins</h2>
        <p className={s.sectionSubtitle}>
          Applications that need just one answer to proceed
        </p>
        <div className={s.quickWinsList}>
          {quickWins.map((win) => (
            <div key={win.id} className={s.quickWinCard}>
              <div className={s.quickWinContent}>
                <div className={s.quickWinTitle}>{win.title}</div>
                <div className={s.quickWinMeta}>
                  <span className={s.quickWinCompany}>{win.company}</span>
                  <span className={s.quickWinAts}>{win.ats}</span>
                </div>
              </div>
              <button
                className={s.quickAnswerButton}
                onClick={() => handleQuickAnswer(win.id)}
              >
                Answer
              </button>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
