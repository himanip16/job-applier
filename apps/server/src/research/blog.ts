import { config } from '../lib/config.js';

export interface BlogPost {
  title: string;
  url: string;
  description: string;
  publishedAt?: string;
}

export interface BlogData {
  blogUrl: string;
  posts: BlogPost[];
}

/**
 * Common engineering blog URL patterns.
 */
const BLOG_PATTERNS = [
  '/blog',
  '/engineering',
  '/engineering-blog',
  '/blog/engineering',
  '/news',
  '/newsroom',
  '/stories',
];

/**
 * Fetch page content using Firecrawl scrape endpoint.
 */
async function scrapePage(url: string): Promise<{ title: string; content: string } | null> {
  if (!config.firecrawlApiKey) {
    return null;
  }

  try {
    const response = await fetch(`${config.firecrawlBaseUrl}/v1/scrape`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${config.firecrawlApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        url,
        formats: ['markdown'],
      }),
      signal: AbortSignal.timeout(30000),
    });

    if (!response.ok) {
      console.error(`[blog] Scrape failed for ${url}: ${response.status}`);
      return null;
    }

    const data = await response.json() as {
      success?: boolean;
      data?: { markdown?: string; metadata?: { title?: string } };
    };

    if (!data.success || !data.data) {
      return null;
    }

    return {
      title: data.data.metadata?.title || '',
      content: data.data.markdown || '',
    };
  } catch (error) {
    console.error(`[blog] Scrape error for ${url}:`, error);
    return null;
  }
}

/**
 * Try to find and crawl the engineering blog for a domain.
 */
export async function crawlEngineeringBlog(domain: string): Promise<BlogData | null> {
  if (!config.firecrawlApiKey) {
    return null;
  }

  const baseUrl = `https://${domain.replace(/^https?:\/\//, '').replace(/^www\./, '')}`;

  // Try each blog pattern
  for (const pattern of BLOG_PATTERNS) {
    const blogUrl = `${baseUrl}${pattern}`;
    const page = await scrapePage(blogUrl);

    if (page && page.content) {
      // Extract blog posts from the content
      // This is a simple heuristic - could be improved with LLM extraction
      const posts = extractBlogPosts(page.content, blogUrl);

      if (posts.length > 0) {
        return {
          blogUrl,
          posts: posts.slice(0, 5), // Limit to 5 most recent posts
        };
      }
    }
  }

  // If no specific blog found, try the main page
  const mainPage = await scrapePage(baseUrl);
  if (mainPage && mainPage.content) {
    const posts = extractBlogPosts(mainPage.content, baseUrl);
    if (posts.length > 0) {
      return {
        blogUrl: baseUrl,
        posts: posts.slice(0, 5),
      };
    }
  }

  return null;
}

/**
 * Extract blog posts from markdown content.
 * This is a simple heuristic that looks for headers with links.
 */
function extractBlogPosts(content: string, baseUrl: string): BlogPost[] {
  const posts: BlogPost[] = [];
  const lines = content.split('\n');

  // Look for markdown headers (## or ###) that might be post titles
  // followed by links in the same paragraph
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const headerMatch = line.match(/^#{2,3}\s+(.+)$/);

    if (headerMatch) {
      const title = headerMatch[1].trim();
      // Look for a URL in the next few lines
      for (let j = i + 1; j < Math.min(i + 5, lines.length); j++) {
        const urlMatch = lines[j].match(/\[([^\]]+)\]\(([^)]+)\)/);
        if (urlMatch) {
          const url = urlMatch[2];
          // Make URL absolute if relative
          const absoluteUrl = url.startsWith('http') ? url : `${baseUrl}${url.startsWith('/') ? '' : '/'}${url}`;
          posts.push({
            title,
            url: absoluteUrl,
            description: '', // Could fetch full post if needed
          });
          break;
        }
      }
    }
  }

  return posts;
}
