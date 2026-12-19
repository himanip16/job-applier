import { ApiError } from './api';

/**
 * Turning a thrown thing into something a person can read.
 *
 * Errors reach the UI from three places: our API (an {@link ApiError} with a
 * status and often a message written for people), the browser (network
 * failures, aborted requests), and bugs (TypeErrors, Prisma errors). Only the
 * first kind is usually safe to show as-is. Everything else gets a plain
 * headline, a sentence about what to do, and - when there is something worth
 * copying into a bug report - the technical text kept for a "Details"
 * disclosure.
 */
export type ErrorDescription = {
  /** A short, plain-language headline: what failed. */
  title: string;
  /** One or two sentences: what it means and what to do next. */
  detail: string;
  /** The technical text, for a "Details" disclosure. Never the only message. */
  raw?: string;
};

type Options = {
  /**
   * The headline to use when the error itself does not suggest a better one -
   * e.g. "Couldn't load your jobs". A recognised error (network, signed out,
   * rate limited) keeps its own, more specific headline.
   */
  title?: string;
  /** Advice to use in place of the generic "try again" line. */
  action?: string;
};

const GENERIC_TITLE = 'Something went wrong';
const GENERIC_DETAIL = 'Try again. If it keeps happening, reload the page.';

/**
 * Messages that are an error code, a stack trace or a framework string rather
 * than a sentence. These are shown in "Details", never as the whole message.
 */
const TECHNICAL_PATTERNS: RegExp[] = [
  /^failed to fetch$/i,
  /^fetch failed$/i,
  /^load failed$/i,
  /^network ?error/i,
  /^request failed$/i,
  /ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|EPIPE|socket hang up/i,
  /unexpected (token|end of json)|json\.parse|is not valid json/i,
  /prisma|invalid `prisma/i,
  /cannot read propert|is not a function|undefined is not an object/i,
  /^(type|reference|syntax|range)error\b/i,
  /\bat\s+\S+:\d+:\d+/, // stack frames
  /^HTTP \d{3}\b/i,
  /^\d{3}\s+(bad request|unauthorized|forbidden|not found|internal server error|bad gateway|service unavailable|gateway timeout|too many requests)/i,
  /^FST_/,
  /^(bad request|unauthorized|forbidden|not found|method not allowed|payload too large|unsupported media type|too many requests|internal server error|bad gateway|service unavailable|gateway timeout)$/i,
  /^invalid (request|input|request body)$/i,
  /^authentication required$/i,
  /^aborted?$/i,
];

function isTechnical(message: string): boolean {
  const text = message.trim();
  if (!text) return true;
  return TECHNICAL_PATTERNS.some((pattern) => pattern.test(text));
}

function messageOf(err: unknown): string | undefined {
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object' && 'message' in err) {
    const message = (err as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return undefined;
}

/**
 * Codes the server puts on a failed background run.
 *
 * The stored message is deliberately short and driver-free, so the page owns
 * the explanation: one code maps to one sentence no matter which Prisma error
 * caused it.
 */
const RUN_ERROR_CODES: Record<string, { title: string; detail: string }> = {
  DB_SCHEMA_MISMATCH: {
    title: 'The database is out of date',
    detail:
      'This version of the app expects a table or column your database does not have yet. Run `pnpm prisma migrate deploy` (or `pnpm db:push`), then try again.',
  },
  DB_UNAVAILABLE: {
    title: "Can't reach the database",
    detail: 'Check that Postgres is running, then try again.',
  },
  SEARCH_FAILED: {
    title: 'The search stopped',
    detail: 'Try again. If it keeps happening, check the server logs.',
  },
  SEARCH_BUSY: {
    title: 'Another search is running',
    detail: 'A scheduled search is already running for this profile. Wait for it to finish, then try again.',
  },
  // Not a failure: the server process went away mid-run (a restart, a file
  // save under `tsx --watch`, a crash) and the run row was marked
  // interrupted. The finished boards are kept, so retrying resumes.
  RUN_INTERRUPTED: {
    title: 'The server restarted mid-search',
    detail: 'The server restarted in the middle of the search. Retry to pick up where it stopped.',
  },
};

function errorCodeOf(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

/** The unvarnished text, for a Details disclosure. */
export function rawError(err: unknown): string | undefined {
  if (err instanceof ApiError) {
    const head = err.kind === 'network'
      ? 'network'
      : err.status
        ? `HTTP ${err.status}`
        : err.kind;
    const parts = [head, err.code, err.message].filter(Boolean);
    const raw = parts.join(' · ');
    return err.requestId ? `${raw}\nRequest ID: ${err.requestId}` : raw;
  }
  const message = messageOf(err)?.trim();
  if (message) return message;
  if (err == null) return undefined;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/** True for a find run cut off by a server restart: expected, and resumable by retrying. */
export function isRunInterrupted(err: unknown): boolean {
  return errorCodeOf(err) === 'RUN_INTERRUPTED';
}

/** True when a request was cancelled on purpose, so callers can stay quiet. */
export function isAbortError(err: unknown): boolean {
  if (err instanceof ApiError) return /^(aborted?|cancelled|canceled)$/i.test(err.message.trim());
  if (err instanceof Error) return err.name === 'AbortError' || /^(aborted?|cancelled)$/i.test(err.message);
  return false;
}

function describeApiError(err: ApiError): ErrorDescription {
  const server = err.message?.trim();
  // A message from our own routes is written for people; a framework message
  // ("Bad Request", a status line) is not.
  const usable = server && !isTechnical(server) ? server : undefined;
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false;

  if (err.kind === 'network') {
    return offline
      ? { title: "You're offline", detail: 'Reconnect to the internet and try again.' }
      : {
          title: "Can't reach the server",
          detail: 'Check your connection and try again. If you run the app locally, make sure the server is running.',
        };
  }

  if (err.code === 'BAD_CREDENTIALS') {
    return { title: "That email or password isn't right", detail: usable ?? 'Check them and try again.' };
  }
  if (err.code === 'AUTH_REQUIRED' || err.status === 401) {
    return { title: "You're signed out", detail: 'Sign in again to continue.' };
  }
  if (err.code === 'PROFILE_REQUIRED') {
    return { title: 'Set up your profile first', detail: usable ?? 'Add your profile details, then try again.' };
  }
  if (err.status === 403) {
    return {
      title: "You don't have access to that",
      detail: usable ?? 'Sign in with an account that has access, or ask an administrator.',
    };
  }
  if (err.status === 404) {
    return { title: "That isn't there anymore", detail: usable ?? 'It may have been removed. Refresh the page and try again.' };
  }
  if (err.status === 409) {
    return { title: 'Already in progress', detail: usable ?? 'Wait for the current run to finish, then try again.' };
  }
  if (err.status === 413) {
    return { title: 'That file is too large', detail: usable ?? 'Try a smaller file.' };
  }
  if (err.status === 429) {
    return { title: 'Too many requests', detail: usable ?? 'Wait a moment, then try again.' };
  }
  if (err.status === 400 || err.status === 422) {
    return { title: 'That request could not be completed', detail: usable ?? 'Check what you entered and try again.' };
  }
  if (err.status && err.status >= 500) {
    // A 5xx with no body - or a gateway status - is the API being down or
    // restarting, not a request it handled and failed. Say which it is.
    const unreachable = err.status === 502 || err.status === 503 || err.status === 504 || /^\d{3}\b/.test(err.message);
    return unreachable
      ? { title: "Can't reach the server", detail: 'It may be restarting. Try again in a moment.' }
      : {
          title: 'The server ran into a problem',
          detail: 'Try again in a moment. If it keeps happening, check the server logs.',
        };
  }
  if (usable) {
    return { title: GENERIC_TITLE, detail: usable };
  }
  return { title: GENERIC_TITLE, detail: GENERIC_DETAIL };
}

/**
 * Everything the UI needs to show a failure: a headline, a readable
 * explanation, and the technical text for a Details disclosure.
 */
export function describeError(err: unknown, opts: Options = {}): ErrorDescription {
  const raw = rawError(err);

  if (isAbortError(err)) {
    return { title: 'Cancelled', detail: 'Nothing was changed.' };
  }

  const runError = RUN_ERROR_CODES[errorCodeOf(err) ?? ''];
  if (runError) return { ...runError, raw };

  if (err instanceof ApiError) {
    const described = describeApiError(err);
    return {
      title: described.title === GENERIC_TITLE && opts.title ? opts.title : described.title,
      detail: described.detail === GENERIC_DETAIL && opts.action ? opts.action : described.detail,
      raw,
    };
  }

  const message = messageOf(err)?.trim();
  if (message && !isTechnical(message)) {
    return { title: opts.title ?? GENERIC_TITLE, detail: message };
  }

  return {
    title: opts.title ?? GENERIC_TITLE,
    detail: opts.action ?? GENERIC_DETAIL,
    raw,
  };
}

/** One readable sentence for places that show a single line of text. */
export function friendlyError(err: unknown, opts: Options = {}): string {
  const described = describeError(err, opts);
  const head = opts.title ?? described.title;
  const detail = opts.action ?? described.detail;
  const sentence = /[.!?]$/.test(detail) ? detail : `${detail}.`;
  if (!head || sentence.toLowerCase().startsWith(head.toLowerCase())) return sentence;
  return `${head}. ${sentence}`;
}
