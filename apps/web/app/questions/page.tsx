'use client';

import { useRouter } from 'next/navigation';
// Adjust this path to where AllQuestions lives in your project.
import { AllQuestions } from '../../components/AllQuestions';

export default function QuestionsPage() {
  const router = useRouter();
  return (
    <AllQuestions
      onClose={() => router.push('/runs')}
      onNavigateToLibrary={() => router.push('/answers')}
    />
  );
}
