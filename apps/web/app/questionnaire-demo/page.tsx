'use client';

import { useState } from 'react';
import { QuestionnaireFlow, Application, Question } from '../../components/QuestionnaireFlow';

const demoApplications: Application[] = [
  {
    id: 'app1',
    company: 'Twilio',
    title: 'Software Engineer (L2), SuperNetwork',
    starred: true,
  },
  {
    id: 'app2',
    company: 'Twilio',
    title: 'Software Development Engineer (L2)',
    starred: false,
  },
  {
    id: 'app3',
    company: 'Twilio',
    title: 'Software Development Engineer (L3)',
    starred: false,
  },
];

const demoQuestions: Question[] = [
  {
    id: '1',
    text: 'Are you a government official, or were you one in the last five years?',
    description: 'This includes employees of a government agency or state-owned company, holders of public office, and civil service positions.',
    category: 'COMPLIANCE',
    required: true,
    type: 'yes_no',
    affectedApplications: demoApplications,
  },
  {
    id: '2',
    text: 'Do you require visa sponsorship?',
    description: 'Some companies may not be able to sponsor visas for certain roles.',
    category: 'COMPLIANCE',
    required: true,
    type: 'yes_no',
    affectedApplications: demoApplications.slice(0, 2),
  },
  {
    id: '3',
    text: 'What is your preferred work arrangement?',
    description: 'Select your preferred work location arrangement.',
    category: 'PREFERENCES',
    required: false,
    type: 'single_select',
    options: ['Remote', 'Hybrid', 'On-site'],
    affectedApplications: demoApplications,
  },
  {
    id: '4',
    text: 'Which technologies are you proficient in?',
    description: 'Select all that apply.',
    category: 'SKILLS',
    required: false,
    type: 'multi_select',
    options: ['React', 'TypeScript', 'Node.js', 'Python', 'Go', 'Rust'],
    affectedApplications: demoApplications.slice(0, 1),
  },
  {
    id: '5',
    text: 'By checking this box, I consent to the company processing my personal data.',
    category: 'LEGAL',
    required: true,
    type: 'consent',
    consentLabel: 'I consent',
    affectedApplications: demoApplications,
  },
  {
    id: '6',
    text: 'Please provide any additional information you would like to share.',
    category: 'ADDITIONAL',
    required: false,
    type: 'text',
    affectedApplications: demoApplications.slice(1, 3),
  },
];

export default function QuestionnaireDemoPage() {
  const [answers, setAnswers] = useState<Record<string, any>>({});
  const [applications, setApplications] = useState<Record<string, Application>>(() => {
    const apps: Record<string, Application> = {};
    demoApplications.forEach(app => {
      apps[app.id] = { ...app };
    });
    return apps;
  });

  const handleAnswer = (questionId: string, answer: any, remember: boolean) => {
    console.log('Answer saved:', { questionId, answer, remember });
    setAnswers((prev) => ({ ...prev, [questionId]: answer }));
  };

  const handleSkip = (questionId: string) => {
    console.log('Question skipped:', questionId);
  };

  const handleNavigateToLibrary = () => {
    console.log('Navigate to Answer Library');
  };

  const handleSaveAndClose = () => {
    console.log('Save and close');
  };

  const handleFinish = () => {
    console.log('Questionnaire complete! Answers:', answers);
    alert('Questionnaire complete! Answers: ' + JSON.stringify(answers, null, 2));
  };

  const handleToggleStar = (questionId: string, appId: string) => {
    setApplications((prev) => {
      const app = prev[appId];
      if (!app) return prev;
      return {
        ...prev,
        [appId]: {
          ...app,
          starred: !app.starred,
        },
      };
    });
  };

  return (
    <QuestionnaireFlow
      title="Answer once"
      questions={demoQuestions}
      initialIndex={0}
      onAnswer={handleAnswer}
      onSkip={handleSkip}
      onNavigateToLibrary={handleNavigateToLibrary}
      onSaveAndClose={handleSaveAndClose}
      onFinish={handleFinish}
      onToggleStar={handleToggleStar}
    />
  );
}
