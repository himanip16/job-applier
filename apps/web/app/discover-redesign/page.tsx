'use client';

import { useState } from 'react';
import { Icon } from '../../components/Icon';
import s from './discover-redesign.module.css';

interface JobCard {
  id: string;
  title: string;
  company: string;
  location?: string;
  matchScore: number;
  postedAt: string;
  status: 'new' | 'applied' | 'saved';
  tags?: string[];
}

const bestFits: JobCard[] = [
  {
    id: '1',
    title: 'Forward Deployed Engineer',
    company: 'Anthropic',
    location: 'San Francisco, CA',
    matchScore: 92,
    postedAt: '2 days ago',
    status: 'new',
    tags: ['AI/ML', 'Full-time'],
  },
  {
    id: '2',
    title: 'Software Engineer (L2)',
    company: 'SuperNetwork',
    location: 'Remote',
    matchScore: 88,
    postedAt: '1 day ago',
    status: 'new',
    tags: ['Backend', 'Remote'],
  },
];

const moreToReview: JobCard[] = [
  {
    id: '3',
    title: 'Staff Software Engineer, Frontend/Mobile (Consumer, Agentic Trading)',
    company: 'Coinbase',
    location: 'Remote',
    matchScore: 85,
    postedAt: '3 days ago',
    status: 'new',
    tags: ['Frontend', 'Mobile', 'Trading'],
  },
];

export default function DiscoverRedesignPage() {
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCards, setSelectedCards] = useState<Set<string>>(new Set());

  const toggleCard = (id: string) => {
    setSelectedCards((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const handleApply = (id: string) => {
    console.log('Apply to job:', id);
    // Navigate to application page
  };

  const handleSave = (id: string) => {
    console.log('Save job:', id);
    // Toggle save status
  };

  return (
    <div className={s.container}>
      {/* Today's Best Fits Section */}
      <section className={s.section}>
        <div className={s.sectionHeader}>
          <h2 className={s.sectionTitle}>Today's best fits</h2>
          <p className={s.sectionSubtitle}>
            Jobs that match your profile and preferences
          </p>
        </div>

        <div className={s.jobGrid}>
          {bestFits.map((job) => (
            <div key={job.id} className={s.jobCard}>
              <div className={s.cardHeader}>
                <input
                  type="checkbox"
                  className={s.cardCheckbox}
                  checked={selectedCards.has(job.id)}
                  onChange={() => toggleCard(job.id)}
                />
                <div className={s.matchScore}>
                  <span className={s.scoreValue}>{job.matchScore}%</span>
                  <span className={s.scoreLabel}>match</span>
                </div>
              </div>

              <div className={s.cardContent}>
                <h3 className={s.jobTitle}>{job.title}</h3>
                <div className={s.jobMeta}>
                  <span className={s.company}>{job.company}</span>
                  {job.location && (
                    <>
                      <span className={s.separator}>·</span>
                      <span className={s.location}>
                        <Icon name="pin" size={12} />
                        {job.location}
                      </span>
                    </>
                  )}
                </div>

                {job.tags && (
                  <div className={s.tags}>
                    {job.tags.map((tag) => (
                      <span key={tag} className={s.tag}>
                        {tag}
                      </span>
                    ))}
                  </div>
                )}

                <div className={s.jobFooter}>
                  <span className={s.postedAt}>Posted {job.postedAt}</span>
                  <div className={s.cardActions}>
                    <button
                      className={s.actionButton}
                      onClick={() => handleSave(job.id)}
                    >
                      <Icon name="bookmark" size={14} />
                      Save
                    </button>
                    <button
                      className={`${s.actionButton} ${s.primary}`}
                      onClick={() => handleApply(job.id)}
                    >
                      Apply
                    </button>
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* More to Review Section */}
      <section className={s.section}>
        <div className={s.sectionHeader}>
          <h2 className={s.sectionTitle}>More to review</h2>
          <p className={s.sectionSubtitle}>
            Additional jobs that might interest you
          </p>
        </div>

        <div className={s.searchBar}>
          <Icon name="search" size={16} className={s.searchIcon} />
          <input
            type="text"
            placeholder="Search jobs..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className={s.searchInput}
          />
        </div>

        <div className={s.reviewList}>
          {moreToReview.map((job) => (
            <div key={job.id} className={s.reviewItem}>
              <div className={s.reviewContent}>
                <input
                  type="checkbox"
                  className={s.cardCheckbox}
                  checked={selectedCards.has(job.id)}
                  onChange={() => toggleCard(job.id)}
                />
                <div className={s.reviewInfo}>
                  <h3 className={s.reviewTitle}>{job.title}</h3>
                  <div className={s.reviewMeta}>
                    <span className={s.company}>{job.company}</span>
                    {job.location && (
                      <>
                        <span className={s.separator}>·</span>
                        <span className={s.location}>
                          <Icon name="pin" size={12} />
                          {job.location}
                        </span>
                      </>
                    )}
                    <span className={s.separator}>·</span>
                    <span className={s.matchScore}>
                      {job.matchScore}% match
                    </span>
                  </div>
                </div>
              </div>
              <div className={s.reviewActions}>
                <button
                  className={s.actionButton}
                  onClick={() => handleSave(job.id)}
                >
                  <Icon name="bookmark" size={14} />
                  Save
                </button>
                <button
                  className={`${s.actionButton} ${s.primary}`}
                  onClick={() => handleApply(job.id)}
                >
                  Apply
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
