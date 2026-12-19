'use client';

import { Suspense } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
// Adjust this path to where AllQuestions lives in your project.
import { AllQuestions } from '../../components/AllQuestions';

function QuestionsPageInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const applicationId = searchParams.get('app') ?? undefined;
  return (
    <AllQuestions
      applicationId={applicationId}
      onClose={() => router.push('/runs')}
      onNavigateToLibrary={() => router.push('/answers')}
    />
  );
}

export default function QuestionsPage() {
  return (
    <Suspense fallback={<div style={{ padding: '2rem' }}>Loading questions…</div>}>
      <QuestionsPageInner />
    </Suspense>
  );
}
