import { config } from '../lib/config.js';

export interface GitHubRepo {
  name: string;
  description: string | null;
  url: string;
  stars: number;
  language: string | null;
  updatedAt: string;
  topics: string[];
}

export interface GitHubOrgData {
  orgName: string;
  orgUrl: string;
  repos: GitHubRepo[];
}

/**
 * Search for a GitHub organization by company name.
 * Returns the organization name if found, or null.
 */
async function findGitHubOrg(companyName: string): Promise<string | null> {
  if (!config.githubApiKey) {
    return null;
  }

  try {
    // Search for organizations
    const searchUrl = `https://api.github.com/search/users?q=${encodeURIComponent(companyName)}+type:org&per_page=5`;
    const response = await fetch(searchUrl, {
      headers: {
        'Authorization': `Bearer ${config.githubApiKey}`,
        'Accept': 'application/vnd.github.v3+json',
      },
      signal: AbortSignal.timeout(10000),
    });

    if (!response.ok) {
      console.error(`[github] Search failed: ${response.status}`);
      return null;
    }

    const data = await response.json() as { items?: { login: string }[] };
    if (!data.items || data.items.length === 0) {
      return null;
    }

    // Return the first match (could be improved with fuzzy matching)
    return data.items[0].login;
  } catch (error) {
    console.error(`[github] Search error:`, error);
    return null;
  }
}

/**
 * Fetch repositories for a GitHub organization.
 */
async function fetchOrgRepos(orgName: string): Promise<GitHubRepo[]> {
  if (!config.githubApiKey) {
    return [];
  }

  try {
    const url = `https://api.github.com/orgs/${encodeURIComponent(orgName)}/repos?sort=updated&per_page=10&type=public`;
    const response = await fetch(url, {
      headers: {
        'Authorization': `Bearer ${config.githubApiKey}`,
        'Accept': 'application/vnd.github.v3+json',
      },
      signal: AbortSignal.timeout(15000),
    });

    if (!response.ok) {
      console.error(`[github] Repo fetch failed for ${orgName}: ${response.status}`);
      return [];
    }

    const repos = await response.json() as Array<{
      name: string;
      description: string | null;
      html_url: string;
      stargazers_count: number;
      language: string | null;
      updated_at: string;
      topics: string[];
    }>;

    return repos.map((repo) => ({
      name: repo.name,
      description: repo.description,
      url: repo.html_url,
      stars: repo.stargazers_count,
      language: repo.language,
      updatedAt: repo.updated_at,
      topics: repo.topics,
    }));
  } catch (error) {
    console.error(`[github] Repo fetch error for ${orgName}:`, error);
    return [];
  }
}

/**
 * Fetch GitHub organization data for a company.
 * Hybrid approach: try to find org by name, then fetch repos.
 */
export async function fetchGitHubOrg(companyName: string, domain?: string): Promise<GitHubOrgData | null> {
  if (!config.githubApiKey) {
    return null;
  }

  // Try to derive org name from domain (e.g., stripe.com -> stripe)
  let orgName: string | null = null;
  if (domain) {
    const domainParts = domain.replace(/^www\./, '').split('.');
    if (domainParts.length >= 2) {
      orgName = domainParts[0];
    }
  }

  // If no org from domain, search by company name
  if (!orgName) {
    orgName = await findGitHubOrg(companyName);
  }

  if (!orgName) {
    return null;
  }

  const repos = await fetchOrgRepos(orgName);

  if (repos.length === 0) {
    return null;
  }

  return {
    orgName,
    orgUrl: `https://github.com/${orgName}`,
    repos,
  };
}
