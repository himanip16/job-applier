'use client';

import Link from 'next/link';
import { Icon } from '../../../components/Icon';

export function Welcome() {
  return (
    <div className="discover-page">
      <div className="discover-heading">
        <h1>Find work</h1>
      </div>
      <section className="discover-welcome">
        <span className="discover-welcome-icon" aria-hidden="true">
          <Icon name="sparkles" size={26} />
        </span>
        <h2>Set up your profile to see jobs picked for you</h2>
        <p>
          Upload your resume and the app reads your experience, then finds openings that match it and explains why
          each one fits. It takes about a minute.
        </p>
        <ol className="discover-welcome-steps">
          <li><Icon name="text" size={16} /> Upload your resume</li>
          <li><Icon name="checkCircle" size={16} /> Check the details it read</li>
          <li><Icon name="target" size={16} /> Come back here for your matches</li>
        </ol>
        <Link href="/profile" className="btn primary discover-welcome-cta">
          Set up my profile <Icon name="arrowRight" size={16} />
        </Link>
      </section>
    </div>
  );
}
