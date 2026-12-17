import type { Job, Profile } from '@prisma/client';

export interface Insights {
  specificThing: string;
  question: string;
  confidence: number;
  evidence: string;
}

/**
 * Generate a personalized cover note based on research insights.
 * If insights are null or low confidence, generates a generic note.
 */
export function generateCoverNote(
  insights: Insights | null,
  job: Job,
  profile: Profile | null,
): string {
  if (insights && insights.confidence >= 0.5) {
    // Personalized note based on research
    return `I noticed ${insights.specificThing}. I'm curious about ${insights.question}.`;
  }

  // Generic fallback note
  return `I'm excited about the opportunity to contribute to ${job.company} and help build great products.`;
}

/**
 * Generate a full cover letter (more detailed than a cover note).
 * This could be used if the form requires a longer cover letter.
 */
export function generateCoverLetter(
  insights: Insights | null,
  job: Job,
  profile: Profile | null,
): string {
  const candidateName = profile?.fullName || 'Applicant';
  const companyName = job.company;
  const jobTitle = job.title;

  if (insights && insights.confidence >= 0.5) {
    // Personalized cover letter
    return `Dear Hiring Manager,

I am writing to express my interest in the ${jobTitle} position at ${companyName}.

I was particularly impressed to learn about ${insights.specificThing}. This aligns well with my experience and interests, and I would love to contribute to similar initiatives at ${companyName}.

I have a question about ${insights.question}. Understanding more about this would help me better envision how I could contribute to the team.

I am excited about the opportunity to bring my skills to ${companyName} and help drive impactful work.

Best regards,
${candidateName}`;
  }

  // Generic cover letter
  return `Dear Hiring Manager,

I am writing to express my interest in the ${jobTitle} position at ${companyName}.

I am excited about the opportunity to contribute to ${companyName} and help build great products. I believe my skills and experience would be a valuable addition to your team.

I look forward to the possibility of discussing how I can contribute to ${companyName}'s continued success.

Best regards,
${candidateName}`;
}
