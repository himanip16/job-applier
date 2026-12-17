import { prisma } from '../lib/db.js';
import { config } from '../lib/config.js';
import { fetchGitHubOrg } from './github.js';
import { crawlEngineeringBlog } from './blog.js';
import { extractInsights } from './analyzer.js';
import { generateCoverNote } from './coverNote.js';

const RESEARCH_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

/**
 * Normalize company name to a consistent key for lookup.
 * Lowercased, punctuation stripped, spaces replaced with hyphens.
 */
export function normalizeCompanyKey(companyName: string): string {
  return companyName
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .replace(/\s+/g, '-')
    .trim();
}

/**
 * Get or create company research record.
 * Returns existing research if not expired, otherwise creates a new PENDING record.
 */
export async function getOrCreateResearch(companyName: string, domain?: string): Promise<{ research: any; isNew: boolean }> {
  const companyKey = normalizeCompanyKey(companyName);

  // Check for existing valid research
  const existing = await prisma.companyResearch.findUnique({
    where: { companyKey },
  });

  if (existing && existing.status === 'COMPLETED' && existing.expiresAt && existing.expiresAt > new Date()) {
    return { research: existing, isNew: false };
  }

  // Create or update research record
  const research = await prisma.companyResearch.upsert({
    where: { companyKey },
    create: {
      companyKey,
      companyName,
      domain,
      status: 'PENDING',
      expiresAt: new Date(Date.now() + RESEARCH_TTL_MS),
    },
    update: {
      companyName,
      domain,
      status: 'PENDING',
      expiresAt: new Date(Date.now() + RESEARCH_TTL_MS),
      completedAt: null,
      failedAt: null,
      errorMessage: null,
    },
  });

  return { research, isNew: true };
}

/**
 * Perform company research asynchronously.
 * This is called by a background worker and updates the research status.
 */
export async function performResearch(researchId: string): Promise<void> {
  const research = await prisma.companyResearch.findUniqueOrThrow({
    where: { id: researchId },
  });

  if (research.status !== 'PENDING') {
    return; // Already processed or in progress
  }

  await prisma.companyResearch.update({
    where: { id: researchId },
    data: { status: 'IN_PROGRESS' },
  });

  try {
    const rawData: any = {};

    // Step 1: Try GitHub API
    if (config.githubApiKey) {
      try {
        const githubData = await fetchGitHubOrg(research.companyName, research.domain);
        if (githubData) {
          rawData.github = githubData;
          if (githubData.orgName) {
            await prisma.companyResearch.update({
              where: { id: researchId },
              data: { githubOrg: githubData.orgName },
            });
          }
        }
      } catch (error) {
        console.error(`[research] GitHub lookup failed for ${research.companyName}:`, error);
        rawData.githubError = String(error);
      }
    }

    // Step 2: Try website crawling for engineering blog
    if (research.domain && config.firecrawlApiKey) {
      try {
        const blogData = await crawlEngineeringBlog(research.domain);
        if (blogData) {
          rawData.blog = blogData;
        }
      } catch (error) {
        console.error(`[research] Blog crawl failed for ${research.companyName}:`, error);
        rawData.blogError = String(error);
      }
    }

    // If we got no data at all, mark as failed
    if (!rawData.github && !rawData.blog) {
      throw new Error('No research data available from GitHub or website');
    }

    await prisma.companyResearch.update({
      where: { id: researchId },
      data: {
        status: 'COMPLETED',
        rawData,
        completedAt: new Date(),
      },
    });
  } catch (error) {
    await prisma.companyResearch.update({
      where: { id: researchId },
      data: {
        status: 'FAILED',
        errorMessage: String(error),
        failedAt: new Date(),
      },
    });
    throw error;
  }
}

/**
 * Research a company and extract insights for a specific job.
 * This is the main entry point called during application queuing.
 */
export async function researchForJob(jobId: string, jobDescription: string): Promise<{
  researchStatus: string;
  insights: any;
  coverNote: string;
  coverNoteSource: string;
}> {
  const job = await prisma.job.findUniqueOrThrow({
    where: { id: jobId },
  });

  // Get or create research record
  const { research, isNew } = await getOrCreateResearch(job.company);

  // If research is new, perform it synchronously for now
  // In production, this should be a background job
  if (isNew) {
    await performResearch(research.id);
  }

  // Reload research after potential update
  const updatedResearch = await prisma.companyResearch.findUniqueOrThrow({
    where: { id: research.id },
  });

  // Update job with research status
  await prisma.job.update({
    where: { id: jobId },
    data: {
      researchStatus: updatedResearch.status,
      researchedAt: updatedResearch.completedAt,
    },
  });

  // If research failed, return generic fallback
  if (updatedResearch.status === 'FAILED') {
    const genericNote = generateCoverNote(null, job, null);
    return {
      researchStatus: 'FAILED',
      insights: null,
      coverNote: genericNote,
      coverNoteSource: 'GENERIC',
    };
  }

  // Extract insights using LLM
  let insights = null;
  if (updatedResearch.status === 'COMPLETED' && updatedResearch.rawData) {
    try {
      insights = await extractInsights(updatedResearch.rawData, jobDescription);
    } catch (error) {
      console.error(`[research] Insight extraction failed for ${job.company}:`, error);
    }
  }

  // Generate cover note
  const coverNote = generateCoverNote(insights, job, null);
  const coverNoteSource = insights ? 'RESEARCH' : 'GENERIC';

  // Update job with cover note
  await prisma.job.update({
    where: { id: jobId },
    data: {
      coverNote,
      coverNoteSource,
    },
  });

  return {
    researchStatus: updatedResearch.status,
    insights,
    coverNote,
    coverNoteSource,
  };
}

/**
 * Manually trigger research for a company.
 * Called via API when user wants to refresh research.
 */
export async function triggerCompanyResearch(companyName: string, domain?: string): Promise<{ researchId: string }> {
  const { research } = await getOrCreateResearch(companyName, domain);
  // In production, this would queue a background job
  // For now, we do it synchronously
  await performResearch(research.id);
  return { researchId: research.id };
}
