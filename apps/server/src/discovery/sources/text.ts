/** Turning what boards send into text a person and a tokeniser can both read. */

const removeTags = (html: string): string =>
  html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    // Block tags become newlines to preserve structure (with attributes)
    .replace(/<\/?(p|div|h[1-6]|ul|ol|section|article|header|footer)\s*[^>]*>/gi, '\n')
    // <li> becomes a bullet point (with attributes)
    .replace(/<li\s*[^>]*>/gi, '\n• ')
    .replace(/<\/li\s*>/gi, '\n')
    // <br> and <br/> become newlines (with attributes)
    .replace(/<br\s*[^>]*\/?>/gi, '\n')
    // Inline tags become nothing (not spaces) to avoid splitting words (with attributes)
    .replace(/<\/?(b|i|strong|em|span|a|code|mark|small|sub|sup)\s*[^>]*>/gi, '')
    // All other actual HTML tags: match known HTML tag names to avoid stripping
    // things like "salary < 10 LPA" or "List<String>"
    .replace(/<\/?(html|head|body|title|meta|link|script|style|nav|main|aside|figure|figcaption|table|thead|tbody|tfoot|tr|td|th|form|input|button|select|option|textarea|label|fieldset|legend|iframe|object|embed|video|audio|source|track|canvas|svg|path|circle|rect|line|polygon|polyline|ellipse|text|image|picture|source|map|area|hr|pre|blockquote|cite|q|abbr|address|bdi|bdo|data|time|dfn|kbd|samp|var|wbr|ins|del|details|summary|dialog|menu|menuitem|template|slot|noscript)\s*[^>]*>/gi, ' ');

const decodeEntities = (text: string): string =>
  text
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    // Fix: &#34; is double quote, not apostrophe. &#39; is apostrophe.
    .replace(/&#39;|&rsquo;|&lsquo;|&apos;/g, "'")
    .replace(/&#34;|&quot;|&ldquo;|&rdquo;/g, '"')
    // Add hex entities (&#x27; and uppercase &#X27;)
    .replace(/&#x([0-9a-fA-F]+);/gi, (_, hex: string) => {
      const code = parseInt(hex, 16);
      return code <= 0x10FFFF ? String.fromCodePoint(code) : '';
    })
    // Expand to 1-6 digits to handle full Unicode range
    .replace(/&#(\d{1,6});/g, (_, code: string) => {
      const num = Number(code);
      return num <= 0x10FFFF ? String.fromCodePoint(num) : '';
    })
    // Add common named entities
    .replace(/&ndash;/g, '–')
    .replace(/&mdash;/g, '—')
    .replace(/&bull;/g, '•')
    .replace(/&hellip;/g, '…')
    .replace(/&copy;/g, '©')
    .replace(/&reg;/g, '®')
    .replace(/&trade;/g, '™')
    .replace(/&eacute;/g, 'é')
    .replace(/&egrave;/g, 'è')
    .replace(/&ecirc;/g, 'ê')
    .replace(/&euml;/g, 'ë')
    .replace(/&aacute;/g, 'á')
    .replace(/&agrave;/g, 'à')
    .replace(/&acirc;/g, 'â')
    .replace(/&auml;/g, 'ä')
    .replace(/&ocirc;/g, 'ô')
    .replace(/&ouml;/g, 'ö')
    .replace(/&ucirc;/g, 'û')
    .replace(/&uuml;/g, 'ü')
    .replace(/&icirc;/g, 'î')
    .replace(/&iuml;/g, 'ï')
    .replace(/&ccedil;/g, 'ç')
    .replace(/&ntilde;/g, 'ñ')
    // Remove NUL characters
    .replace(/\0/g, '')
    // Last, deliberately: decoding it first would turn `&amp;lt;` straight
    // into `<` and hide a level of escaping from the next pass.
    .replace(/&amp;/g, '&');

/**
 * Turn a board's description into text a human and a tokeniser can both read.
 *
 * Stripping and unescaping have to alternate, not happen once each in that
 * order. Greenhouse returns `content` as HTML that is itself HTML-escaped, so
 * one pass removes no tags at all (there are none yet) and then unescapes
 * `&lt;span style="..."&gt;` into real markup, which lands in the description
 * verbatim. The lexical scorer then learns from it: a live queue had jobs
 * whose top matched terms were `span`, `nbsp` and `props`, and one scored 94%
 * on them.
 *
 * Three passes is enough for the double-escaping seen in the wild, and the
 * loop stops as soon as a pass changes nothing.
 */
export const stripHtml = (html: string): string => {
  let text = html;
  for (let pass = 0; pass < 3; pass++) {
    const next = decodeEntities(removeTags(text));
    if (next === text) break;
    text = next;
  }
  text = removeTags(text);
  // Trim each line first to collapse lines containing only spaces
  text = text.split('\n').map(line => line.trim()).join('\n');
  // Collapse NBSP and regular whitespace
  text = text.replace(/[\u00A0 \t]+/g, ' ');
  // Collapse multiple newlines
  text = text.replace(/\n{3,}/g, '\n\n');
  return text.trim();
};

export type WorkMode = 'remote' | 'hybrid' | 'onsite' | 'unknown';

/**
 * Whether a posting reads as remote, from free text alone.
 *
 * A bare match on the word "remote" is wrong more often than it looks: "hybrid,
 * remote work is not offered for this role" and "3 days/week in office, with
 * remote flexibility for senior staff" both contain the word and describe jobs
 * that are not remote. A live queue had exactly this - a posting tagged REMOTE
 * whose own rationale, read by the model from the same text, correctly said
 * "Hybrid - Bangalore, India".
 *
 * Returns tri-state: 'remote' for strong positive signals, 'onsite' for clear
 * negative signals, 'unknown' for ambiguous or weak evidence. This prevents
 * false positives from stray mentions like "collaborate with remote teams" or
 * "remote server access".
 */
export const looksRemote = (s: string): WorkMode => {
  const text = s.toLowerCase();

  // Strong positive signals first - these override any stray negative mentions
  if (/\b(?:fully remote|100%\s*remote|remote-first|work from anywhere|fully distributed|telecommute)\b/.test(text)) {
    return 'remote';
  }

  // Location field of exactly "Remote" (common in structured data)
  if (text.trim() === 'remote') {
    return 'remote';
  }

  // Location field like "Remote - India" or "Remote (US)" - treat as remote
  if (/^remote\s*[-(\s]/.test(text.trim())) {
    return 'remote';
  }

  // Extract title (first line/sentence)
  const titleMatch = text.match(/^([^\n.]+)/i);
  const title = titleMatch?.[1] || '';

  // Extract location line - anchored to start of line with location/office keyword
  const locationLineMatch = text.match(/^(?:location|office|work(?:ing)?\s+(?:arrangement|style|mode|type))[:\s]*([^\n.]+)/im);
  const locationLine = locationLineMatch?.[1] || '';

  // Extract windows around arrangement phrases (up to 100 chars before and after)
  const arrangementWindows: string[] = [];
  const arrangementPattern = /\b(?:work\s+arrangement|work\s+style|work\s+mode|work\s+type|arrangement|style|mode|type)\b/gi;
  let match;
  while ((match = arrangementPattern.exec(text)) !== null) {
    const start = Math.max(0, match.index - 100);
    const end = Math.min(text.length, match.index + match[0].length + 100);
    arrangementWindows.push(text.slice(start, end));
  }

  // Combine all relevant text sources for hybrid/on-site detection
  const relevantTexts = [title, locationLine, ...arrangementWindows].filter(Boolean);

  // Check each relevant text for hybrid/on-site
  for (const relevantText of relevantTexts) {
    if (/\bhybrid\b/.test(relevantText)) {
      // Check for negation: "not a hybrid role"
      if (/\b(?:not|no)\b(?:\s+\w+){0,3}\s+hybrid\b/.test(relevantText)) {
        continue;
      }
      return 'hybrid';
    }

    if (/\b(?:on-?site|in-?office|in the office)\b/.test(relevantText)) {
      // Check for negation: "no on-site requirement"
      if (/\b(?:not|no)\b(?:\s+\w+){0,3}\s+(?:on-?site|in-?office)\b/.test(relevantText)) {
        continue;
      }
      return 'onsite';
    }
  }

  // Strong negative signals: clear statements that the role is not remote
  // Only match when talking about the work arrangement itself, not mentioning remote teams
  // Require proximity to work arrangement words to avoid "no prior experience with remote teams"
  const negationPattern = /\b(?:not|no|isn'?t|is not|won'?t be|not currently|does not offer|doesn'?t offer)\s+(?:a\s+)?(?:fully\s+)?remote(?:\s+(?:role|position|job|work|arrangement|setup|option))/i;
  if (negationPattern.test(text)) {
    return 'onsite';
  }

  // Weak mentions like "work remotely", "remote teams" return unknown
  if (/\b(?:remote|remotely|wfh|work from home)\b/.test(text)) {
    return 'unknown';
  }

  return 'unknown';
};

/**
 * A board's own structured field, when it bothered to send one, over the text
 * guess. "Hybrid" or "on-site" from the source is a fact; a stray "remote" in
 * three paragraphs of benefits copy is a guess, and the fact wins.
 */
export function remoteFrom(structured: WorkMode, fallbackText: string): WorkMode {
  if (structured !== 'unknown') return structured;
  return looksRemote(fallbackText);
}

/**
 * Remote or not, from a platform's own work-type label ("remote", "Hybrid",
 * "On-site", "Flexible - Remote OK"), falling back to the free text when the
 * label is missing.
 */
export function remoteFromLabel(label: string | undefined, fallbackText: string): WorkMode {
  const l = (label ?? '').toLowerCase();
  if (l.includes('remote')) {
    // Check for negation: "not remote", "no remote work"
    if (/\b(?:not|no)\b(?:\s+\w+){0,3}\s+remote\b/.test(l)) {
      return 'onsite';
    }
    return 'remote';
  }
  if (l.includes('hybrid')) {
    // Check for negation: "not a hybrid role"
    if (/\b(?:not|no)\b(?:\s+\w+){0,3}\s+hybrid\b/.test(l)) {
      return 'unknown';
    }
    return 'hybrid';
  }
  if (l.includes('on-site') || l.includes('onsite') || l.includes('in-office') || l.includes('in office')) {
    // Check for negation: "no on-site requirement"
    if (/\b(?:not|no)\b(?:\s+\w+){0,3}\s+(?:on-?site|in-?office)\b/.test(l)) {
      return 'unknown';
    }
    return 'onsite';
  }
  // If label is non-empty but doesn't match known patterns, fall back to text
  return l ? looksRemote(fallbackText) : 'unknown';
}
