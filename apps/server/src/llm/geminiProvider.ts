import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import { z } from 'zod';
import { config } from '../lib/config.js';
import { effortFor, modelFor, type Task } from './models.js';
import { LlmUnavailableError, type GenerateArgs, type LlmProvider } from './provider.js';

/**
 * Gemini backend.
 *
 * Two things are worth knowing about how this differs from the Anthropic path.
 *
 * First, structured output. Gemini takes a JSON Schema on `responseJsonSchema`
 * and constrains decoding to it, which is the same idea as Anthropic's
 * `output_config.format`. But the guarantee is about *shape*, not semantics:
 * the model can still return a schema-valid object whose contents are wrong.
 * So the response is parsed and then validated against the Zod schema anyway.
 * That second check is not belt-and-braces here — it is what stops a malformed
 * `answerable: true` from being taken at face value by the resolver.
 *
 * Second, the schema dialect. Gemini accepts an OpenAPI-flavoured subset and
 * rejects several keywords that Zod's JSON Schema output includes by default,
 * so the schema is scrubbed before it is sent.
 */
export class GeminiProvider implements LlmProvider {
  readonly id = 'gemini' as const;
  private client: GoogleGenAI | null = null;
  private readonly overrideApiKey?: string;

  constructor(opts?: { apiKey?: string }) {
    this.overrideApiKey = opts?.apiKey;
  }

  private sdk(): GoogleGenAI {
    const apiKey = this.overrideApiKey ?? config.geminiApiKey;
    if (!apiKey) {
      throw new LlmUnavailableError(
        'GEMINI_API_KEY is not set. Get one free at https://aistudio.google.com/apikey and put it in .env.',
        false,
      );
    }
    this.client ??= new GoogleGenAI({ apiKey });
    return this.client;
  }

  modelFor(task: Task): string {
    return modelFor(task);
  }

  async generate<T>(args: GenerateArgs<T>): Promise<T | null> {
    const model = this.modelFor(args.task);
    let raw: string | undefined;
    let finishReason: string | undefined;

    try {
      const res = await this.sdk().models.generateContent({
        model,
        contents: args.prompt,
        config: {
          systemInstruction: args.system,
          maxOutputTokens: args.maxTokens,
          responseMimeType: 'application/json',
          responseJsonSchema: toGeminiSchema(args.schema),
          thinkingConfig: { thinkingLevel: thinkingLevelFor(args.task) },
          // These prompts ask the model to reason about a real person's
          // employment history and to decline when it cannot. Determinism
          // matters more than variety in every one of them.
          temperature: 0.2,
        },
        // @ts-ignore - The SDK may not have the signal parameter in types, but it's supported
        signal: args.signal,
      });
      raw = res.text;
      // @ts-expect-error - SDK types may not include response structure, but runtime does
      finishReason = res.response?.candidates?.[0]?.finishReason;
    } catch (err) {
      if (args.signal?.aborted) {
        throw new LlmUnavailableError('Request was cancelled', false);
      }
      const { retryable, delayMs, isDailyCap } = isRetryable(err);
      throw new LlmUnavailableError(this.describeError(err), retryable, delayMs, isDailyCap);
    }

    if (!raw?.trim()) {
      this.logFailure(args.task, model, 'empty_response', finishReason);
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(stripCodeFence(raw));
    } catch {
      // Constrained decoding makes this rare, but a truncated response (hitting
      // maxOutputTokens mid-object) lands here. Null is the honest answer.
      this.logFailure(args.task, model, 'invalid_json', finishReason);
      return null;
    }

    const result = args.schema.safeParse(parsed);
    if (!result.success) {
      this.logFailure(args.task, model, 'schema_validation', finishReason, result.error);
      return null;
    }

    return result.data;
  }

  private logFailure(
    task: Task,
    model: string,
    category: 'empty_response' | 'refusal' | 'truncated' | 'invalid_json' | 'schema_validation',
    finishReason?: string,
    validationError?: z.ZodError,
  ): void {
    // Internal diagnostic logging - never log prompts or employment history
    const details: Record<string, unknown> = {
      task,
      model,
      category,
      finishReason,
    };

    if (validationError) {
      details.validationIssues = validationError.issues.map((issue) => ({
        path: issue.path.join('.'),
        code: issue.code,
      }));
    }

    // In production, this would go to a structured logging system
    // For now, console.warn for debugging without exposing sensitive data
    console.warn('[GeminiProvider] Generation failure:', JSON.stringify(details));
  }

  /**
   * Ask the key what it can reach.
   *
   * Model ids move — the Gemini line has renamed and deprecated several within
   * a year — so the app should not hard-code a list it will be wrong about.
   * The SDK has no list method, so this is the raw REST endpoint.
   */
  async listModels(): Promise<string[]> {
    const apiKey = this.overrideApiKey ?? config.geminiApiKey;
    if (!apiKey) return [];
    try {
      const models: string[] = [];
      let nextPageToken: string | null = null;
      const pageSize = 200;

      do {
        const url = new URL('https://generativelanguage.googleapis.com/v1beta/models');
        url.searchParams.set('pageSize', String(pageSize));
        if (nextPageToken) {
          url.searchParams.set('pageToken', nextPageToken);
        }

        const res = await fetch(url.toString(), {
          headers: { 'x-goog-api-key': apiKey },
          signal: AbortSignal.timeout(10000), // 10 second timeout
        });

        if (!res.ok) {
          console.warn('[GeminiProvider] Model list request failed:', res.status, res.statusText);
          return models;
        }

        const body = (await res.json()) as {
          models?: { name?: string; supportedGenerationMethods?: string[] }[];
          nextPageToken?: string;
        };

        const pageModels = (body.models ?? [])
          .filter((m) => m.supportedGenerationMethods?.includes('generateContent'))
          .map((m) => (m.name ?? '').replace(/^models\//, ''))
          .filter(Boolean);

        models.push(...pageModels);
        nextPageToken = body.nextPageToken ?? null;
      } while (nextPageToken);

      return models.sort();
    } catch (err) {
      console.warn('[GeminiProvider] Model list error:', err instanceof Error ? err.message : String(err));
      return [];
    }
  }

  describeError(err: unknown): string {
    // Check for structured Google SDK errors first
    if (isGoogleError(err)) {
      const { status, error } = err;
      if (status === 401) {
        return 'Gemini rejected the API key. Check GEMINI_API_KEY.';
      }
      if (status === 403) {
        return 'Gemini rejected the request due to permissions. Check GEMINI_API_KEY.';
      }
      if (status === 404) {
        return `Gemini does not recognise that model id. Check GEMINI_MODEL / GEMINI_MODEL_CHEAP against GET /api/models.`;
      }
      if (status === 429) {
        return 'Gemini rate limit or quota exhausted. The free tier has per-minute and per-day caps; wait, or enable billing on the project.';
      }
      if (status >= 500) {
        return `Gemini server error (${status}). This is a transient issue; retry.`;
      }
      if (status === 0 || status === 408) {
        return 'Gemini network error. This is a transient issue; retry.';
      }
      const msg = error && typeof error === 'object' && 'message' in error ? String(error['message']) : String(err);
      return `Gemini error (${status}): ${msg}`;
    }

    // Fallback to message parsing for non-SDK errors
    const msg = err instanceof Error ? err.message : String(err);
    if (/API[_ ]key not valid|API_KEY_INVALID|401/i.test(msg)) {
      return 'Gemini rejected the API key. Check GEMINI_API_KEY.';
    }
    if (/RESOURCE_EXHAUSTED|429|quota/i.test(msg)) {
      return 'Gemini rate limit or quota exhausted. The free tier has per-minute and per-day caps; wait, or enable billing on the project.';
    }
    if (/not found|NOT_FOUND|404/i.test(msg)) {
      return `Gemini does not recognise that model id. Check GEMINI_MODEL / GEMINI_MODEL_CHEAP against GET /api/models.`;
    }
    if (/SAFETY|blocked/i.test(msg)) {
      return 'Gemini blocked the response on safety grounds.';
    }
    return `Gemini error: ${msg}`;
  }
}

function isRetryable(err: unknown): { retryable: boolean; delayMs?: number; isDailyCap?: boolean } {
  // Check for structured Google SDK errors first
  if (isGoogleError(err)) {
    return classifyGoogleError(err);
  }

  // Fallback to message parsing for non-SDK errors
  const msg = err instanceof Error ? err.message : String(err);
  const is429 = /RESOURCE_EXHAUSTED|429|quota/i.test(msg);

  if (!is429 && !/50\d|UNAVAILABLE|deadline/i.test(msg)) {
    return { retryable: false };
  }

  // Try to extract retry-after from error message
  const retryAfterMatch = /retry[-\s]?after[:\s]*(\d+)/i.exec(msg);
  const delayMs = retryAfterMatch ? Number(retryAfterMatch[1]) * 1000 : undefined;

  // Detect daily cap (per-day quota exceeded)
  const isDailyCap = /per[-\s]?day|daily.*quota|quota.*day/i.test(msg);

  return { retryable: true, delayMs, isDailyCap };
}

function isGoogleError(err: unknown): err is { status: number; error?: { details?: unknown[] }; headers?: Headers } {
  return (
    typeof err === 'object' &&
    err !== null &&
    'status' in err &&
    typeof (err as { status: unknown }).status === 'number'
  );
}

function classifyGoogleError(err: { status: number; error?: { details?: unknown[] }; headers?: Headers }): {
  retryable: boolean;
  delayMs?: number;
  isDailyCap?: boolean;
} {
  const { status, error, headers } = err;

  // Non-retryable status codes
  if (status === 401 || status === 403 || status === 404) {
    return { retryable: false };
  }

  // Network errors (ECONNRESET, ETIMEDOUT, etc. come through as connection errors)
  if (status === 0 || status === 408) {
    return { retryable: true };
  }

  // 5xx errors are retryable
  if (status >= 500) {
    return { retryable: true };
  }

  // 429 rate limit
  if (status === 429) {
    let delayMs: number | undefined;
    let isDailyCap = false;

    // Extract retry delay from google.rpc.RetryInfo in error details
    if (error?.details && Array.isArray(error.details)) {
      for (const detail of error.details) {
        if (
          typeof detail === 'object' &&
          detail !== null &&
          '@type' in detail &&
          typeof detail['@type'] === 'string' &&
          detail['@type'].includes('RetryInfo') &&
          'retryDelay' in detail
        ) {
          const delayStr = detail['retryDelay'];
          if (typeof delayStr === 'string') {
            // Parse delay like "53s" or "1m30s"
            const match = /^(\d+)(?:s|m|h)?$/.exec(delayStr);
            if (match) {
              const value = Number(match[1]);
              const unit = delayStr.includes('m') ? 60000 : delayStr.includes('h') ? 3600000 : 1000;
              delayMs = value * unit;
            }
          }
        }

        // Check for QuotaFailure to detect daily cap
        if (
          typeof detail === 'object' &&
          detail !== null &&
          '@type' in detail &&
          typeof detail['@type'] === 'string' &&
          detail['@type'].includes('QuotaFailure')
        ) {
          isDailyCap = true;
        }
      }
    }

    // Fallback to checking error message for daily cap indicators
    if (!isDailyCap && error && typeof error === 'object' && 'message' in error) {
      const msg = String(error['message']);
      isDailyCap = /per[-\s]?day|daily.*quota|quota.*day/i.test(msg);
    }

    return { retryable: true, delayMs, isDailyCap };
  }

  return { retryable: false };
}

/** Gemini sometimes wraps JSON in a markdown fence despite the mime type. */
function stripCodeFence(s: string): string {
  const fenced = /^\s*```(?:json)?\s*\n([\s\S]*?)\n?\s*```\s*$/.exec(s);
  return fenced ? fenced[1]! : s;
}

function thinkingLevelFor(task: Task): ThinkingLevel {
  switch (effortFor(task)) {
    case 'low':
      return ThinkingLevel.LOW;
    case 'medium':
      return ThinkingLevel.MEDIUM;
    default:
      return ThinkingLevel.HIGH;
  }
}

/**
 * Zod's JSON Schema output carries keywords Gemini's OpenAPI-flavoured subset
 * rejects outright. Sending them back is a 400, not a warning, so they are
 * stripped recursively.
 *
 * `description` is deliberately kept: every field in these schemas carries a
 * `.describe()` that is doing real instructional work — "copied exactly",
 * "empty when answerable is false" — and losing it would quietly degrade
 * output quality rather than fail loudly.
 */
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export function toGeminiSchema(schema: z.ZodType<unknown>): JsonValue {
  return scrub(z.toJSONSchema(schema, { io: 'output' }) as JsonValue);
}

const DROP = new Set([
  '$schema',
  '$id',
  'additionalProperties',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'const',
  'default',
  'examples',
  'readOnly',
  'writeOnly',
]);

function scrub(node: unknown): JsonValue {
  if (Array.isArray(node)) return node.map(scrub);
  if (node === null || typeof node !== 'object') return node as JsonValue;

  const out: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (DROP.has(key)) continue;
    out[key] = typeof value === 'object' && value !== null ? scrub(value) : (value as JsonValue);
  }
  return out;
}
