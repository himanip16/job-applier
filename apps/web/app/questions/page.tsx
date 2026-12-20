'use client';

import { Suspense } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { AllQuestions } from '../../components/AllQuestions';
import { CommonQuestions } from '../../components/CommonQuestions';
import s from './questions.module.css';

function QuestionsPageInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const applicationId = searchParams.get('app') ?? undefined;
  return (
    <>
      <AllQuestions
        applicationId={applicationId}
        onClose={() => router.push('/runs')}
        onNavigateToLibrary={() => router.push('/answers')}
      />
      {/* Every question that still needs an answer belongs on this page.
          Scoped to one application (?app=) only that application's queue
          shows; the standing questions are for the general queue. */}
      {!applicationId && (
        <section className={s.section} aria-labelledby="standing-questions-heading">
          <header className={s.header}>
            <span className={s.eyebrow}>Still to answer</span>
            <h2 className={s.title} id="standing-questions-heading">Standing questions</h2>
            <p className={s.sub}>
              The ones nearly every form asks — citizenship, work authorization, salary, notice
              period. Answer once here; these are saved to your profile. Answers you have already
              given are kept separately in your <Link href="/answers">answer bank</Link>.
            </p>
          </header>
          <CommonQuestions />
        </section>
      )}
    </>
  );
}

export default function QuestionsPage() {
  return (
    <Suspense fallback={<div style={{ padding: '2rem' }}>Loading questions…</div>}>
      <QuestionsPageInner />
    </Suspense>
  );
}
