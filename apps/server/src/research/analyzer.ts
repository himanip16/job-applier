import { z } from 'zod';
import { generate, describeLlmError } from '../llm/client.js';

const InsightsSchema = z.object({
  specificThing: z
    .string()
    .describe('ONE specific thing this company built or achieved. E.g., "their open-source React component library" or "their real-time fraud detection system".'),
  question: z
    .string()
    .describe('ONE thoughtful question about that specific thing. Show curiosity and technical insight.'),
  confidence: z
    .number()
    .describe('0.0-1.0. How confident you are that this insight is accurate and relevant to the job.'),
  evidence: z
    .string()
    .describe('The specific source (repo name, blog post title) that supports this insight.'),
});

export type Insights = z.infer<typeof InsightsSchema>;

const SYSTEM = `You analyze company research to help a candidate write a personalized job application.

Your goal: Extract ONE specific thing the company built that would impress a hiring manager, and ONE thoughtful question about it.

Rules:
- Be specific. "They use TypeScript" is not specific enough. "They built an open-source TypeScript RPC framework" is.
- Pick something relevant to engineering work: a notable open-source project, a technical blog post about their architecture, a unique engineering challenge they solved.
- The question should show technical curiosity and research. "How do you handle scale?" is too generic. "How do you handle eventual consistency in your payment pipeline?" is better.
- If the research data doesn't contain anything specific enough, set confidence below 0.5 and explain why.
- confidence reflects how specific and grounded your insight is, not how well-written it is.`;

export interface ExtractInsightsInput {
  rawData: any;
  jobDescription: string;
}

export async function extractInsights(input: ExtractInsightsInput): Promise<Insights | null> {
  const { rawData, jobDescription } = input;

  // Format the research data for the prompt
  let researchText = '';

  if (rawData.github?.repos?.length) {
    researchText += `\n<github>\n`;
    researchText += `Organization: ${rawData.github.orgName}\n`;
    researchText += `URL: ${rawData.github.orgUrl}\n`;
    researchText += `Top repositories:\n`;
    for (const repo of rawData.github.repos.slice(0, 5)) {
      researchText += `- ${repo.name} (${repo.stars} stars, ${repo.language || 'no language'})\n`;
      if (repo.description) {
        researchText += `  ${repo.description}\n`;
      }
      if (repo.topics?.length) {
        researchText += `  Topics: ${repo.topics.join(', ')}\n`;
      }
    }
    researchText += `</github>\n`;
  }

  if (rawData.blog?.posts?.length) {
    researchText += `\n<blog>\n`;
    researchText += `Blog URL: ${rawData.blog.blogUrl}\n`;
    researchText += `Recent posts:\n`;
    for (const post of rawData.blog.posts.slice(0, 5)) {
      researchText += `- ${post.title}\n`;
      if (post.description) {
        researchText += `  ${post.description}\n`;
      }
      researchText += `  ${post.url}\n`;
    }
    researchText += `</blog>\n`;
  }

  if (!researchText.trim()) {
    return null;
  }

  const prompt = `${researchText}

<job_description>
${jobDescription.slice(0, 2000)}
</job_description>

Based on the research data above, identify ONE specific thing this company built that would be relevant to this job, and ask ONE thoughtful question about it.`;

  try {
    const parsed = await generate({
      task: 'researchInsight',
      system: SYSTEM,
      prompt,
      schema: InsightsSchema,
      maxTokens: 1000,
    });

    if (!parsed) {
      return null;
    }

    // Only return if confidence is reasonable
    if (parsed.confidence < 0.5) {
      return null;
    }

    return parsed;
  } catch (err) {
    console.error('[research] Insight extraction failed:', describeLlmError(err));
    return null;
  }
}
