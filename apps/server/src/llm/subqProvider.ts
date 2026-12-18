import { z } from 'zod';
import { config } from '../lib/config.js';
import { effortFor, modelFor, type Task } from './models.js';
import { LlmUnavailableError, type GenerateArgs, type LlmProvider } from './provider.js';

/**
 * SubQ backend.
 *
 * SubQ exposes an OpenAI-compatible API (Chat Completions and Responses) at
 * https://api.subq.ai/v1, so this is plain fetch rather than another SDK. The
 * repo already depends on the OpenAI wire format conceptually; adding the
 * `openai` package just to talk to one more compatible endpoint would be a
 * dependency for a JSON body.
 *
 * Three details of the API shape the code:
 *
 *  - `temperature` is fixed at 1. Omit it entirely; anything else is a 400.
 *  - `reasoning_effort` is `low`, `high` or `max`, and reasoning cannot be
 *    turned off. `max_tokens` covers reasoning plus answer, so a truncated
 *    response can come back with `content: null` and `finish_reason: length`.
 *  - Structured output is requested as `response_format.json_schema`, whose
 *    schema must be a root object with every property required and
 *    `additionalProperties: false` on each object. Zod's output is normalised
 *    to that shape below, and the reply is re-validated with the Zod schema
 *    anyway - the API guarantees shape, not meaning.
 */
export class SubqProvider implements LlmProvider {
  readonly id = 'subq' as const;
  private readonly overrideApiKey?: string;

  constructor(opts?: { apiKey?: string }) {
    this.overrideApiKey = opts?.apiKey;
  }

  private apiKey(): string {
    const apiKey = this.overrideApiKey ?? config.subqApiKey;
    if (!apiKey) {
      throw new LlmUnavailableError(
        'SUBQ_API_KEY is not set. Get one at https://console.subq.ai/api-keys and put it in .env, or switch provider with LLM_PROVIDER.',
        false,
      );
    }
    return apiKey;
  }

  modelFor(task: Task): string {
    return modelFor(task);
  }

  async generate<T>(args: GenerateArgs<T>): Promise<T | null> {
    const model = this.modelFor(args.task);
    const { schema, unwrap } = toSubqSchema(args.schema);

    // SubQ counts reasoning against max_tokens and cannot turn it off, so a
    // hard task can spend its whole allowance thinking and come back with
    // finish_reason "length" and no answer. One retry with double the budget
    // is much cheaper than losing the call (and, for tailoring, the feature).
    // Only truncation is retried: a schema miss is a first-class null, and an
    // HTTP error already has a retry policy in client.ts.
    for (let attempt = 0; attempt < 2; attempt++) {
      const maxTokens = args.maxTokens * (attempt + 1);

      let res: Response;
      try {
        res = await fetch(`${config.subqBaseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.apiKey()}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model,
            messages: [
              { role: 'system', content: args.system },
              { role: 'user', content: args.prompt },
            ],
            max_tokens: maxTokens,
            reasoning_effort: reasoningEffortFor(args.task),
            response_format: {
              type: 'json_schema',
              json_schema: { name: 'response', strict: true, schema },
            },
          }),
          ...(args.signal ? { signal: args.signal } : {}),
        });
      } catch (err) {
        if (args.signal?.aborted) {
          throw new LlmUnavailableError('Request was cancelled', false);
        }
        // A missing key is thrown from apiKey() above; do not dress it up as a
        // retryable network failure.
        if (err instanceof LlmUnavailableError) throw err;
        throw new LlmUnavailableError(this.describeError(err), true);
      }

      if (!res.ok) {
        const raw = await res.text().catch(() => '');
        const err = new SubqHttpError(res.status, raw, res.headers.get('retry-after'));
        const { retryable, delayMs, isDailyCap } = classifyError(err);
        throw new LlmUnavailableError(this.describeError(err), retryable, delayMs, isDailyCap);
      }

      let body: ChatCompletion;
      try {
        body = (await res.json()) as ChatCompletion;
      } catch {
        return null;
      }

      const choice = body.choices?.[0];
      if (!choice) return null;

      // The model spent its whole allowance on reasoning: billed, no answer.
      // The second pass gets twice the room.
      if (choice.finish_reason === 'length') {
        this.logFailure(args.task, model, 'truncated');
        continue;
      }

      const content = choice.message?.content;
      if (!content?.trim()) {
        this.logFailure(args.task, model, 'empty_response');
        return null;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(stripCodeFence(content));
      } catch {
        this.logFailure(args.task, model, 'invalid_json');
        return null;
      }

      const candidate = unwrap ? (parsed as { result?: unknown } | null)?.result : parsed;
      const result = args.schema.safeParse(candidate);
      if (!result.success) {
        this.logFailure(args.task, model, 'schema_validation', result.error);
        return null;
      }

      return result.data;
    }
    return null;
  }

  private logFailure(
    task: Task,
    model: string,
    category: 'empty_response' | 'truncated' | 'invalid_json' | 'schema_validation',
    validationError?: z.ZodError,
  ): void {
    // Never log prompts or the person's employment history.
    const details: Record<string, unknown> = { task, model, category };
    if (validationError) {
      details.validationIssues = validationError.issues.map((issue) => ({
        path: issue.path.join('.'),
        code: issue.code,
      }));
    }
    console.warn('[SubqProvider] Generation failure:', JSON.stringify(details));
  }

  /** The Models API reports what this key can reach. */
  async listModels(): Promise<string[]> {
    const apiKey = this.overrideApiKey ?? config.subqApiKey;
    if (!apiKey) return [];
    try {
      const res = await fetch(`${config.subqBaseUrl}/models`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) {
        console.warn('[SubqProvider] Model list request failed:', res.status, res.statusText);
        return [];
      }
      const body = (await res.json()) as { data?: { id?: string }[] };
      return (body.data ?? [])
        .map((m) => m.id ?? '')
        .filter(Boolean)
        .sort();
    } catch (err) {
      console.warn('[SubqProvider] Model list error:', err instanceof Error ? err.message : String(err));
      return [];
    }
  }

  describeError(err: unknown): string {
    if (err instanceof SubqHttpError) {
      switch (err.status) {
        case 400:
          return `SubQ rejected the request: ${err.message}`;
        case 401:
          return 'SubQ rejected the API key. Check SUBQ_API_KEY.';
        case 402:
          return 'SubQ says the account is out of credits. Top up at https://console.subq.ai/billing.';
        case 403:
          return 'SubQ does not allow this key or organization to use that model. Check SUBQ_MODEL against GET /api/models.';
        case 404:
          return 'SubQ does not recognise that model id. Check SUBQ_MODEL / SUBQ_MODEL_CHEAP against GET /api/models.';
        case 429:
          return 'SubQ rate limit hit. Wait for the Retry-After window, then retry.';
        default:
          if (err.status >= 500) return `SubQ server error (${err.status}). This is transient; retry.`;
          return `SubQ error (${err.status}): ${err.message}`;
      }
    }
    if (err instanceof TypeError) {
      return `SubQ network error: ${err.message}. This is transient; retry.`;
    }
    return err instanceof Error ? err.message : String(err);
  }
}

interface ChatCompletion {
  choices?: Array<{
    message?: { content?: string | null };
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

/** An HTTP error from the SubQ API, carrying the status the retry logic needs. */
class SubqHttpError extends Error {
  readonly code?: string;
  readonly retryAfterMs?: number;

  constructor(
    readonly status: number,
    rawBody: string,
    retryAfterHeader: string | null,
  ) {
    let message = rawBody.trim().slice(0, 500) || `HTTP ${status}`;
    let code: string | undefined;
    try {
      const parsed = JSON.parse(rawBody) as { error?: { message?: string; code?: string } };
      if (parsed.error?.message) message = parsed.error.message;
      code = parsed.error?.code;
    } catch {
      // Not JSON: keep the raw text.
    }
    super(message);
    this.name = 'SubqHttpError';
    this.code = code;
    this.retryAfterMs = parseRetryAfter(retryAfterHeader);
  }
}

/**
 * `Retry-After` is either seconds or an HTTP date. Both are allowed, and the
 * rate-limit docs tell callers to honour it, so both are parsed.
 */
function parseRetryAfter(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(raw);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return undefined;
}

function classifyError(err: SubqHttpError): { retryable: boolean; delayMs?: number; isDailyCap?: boolean } {
  if (err.status === 429) {
    return {
      retryable: true,
      delayMs: err.retryAfterMs,
      isDailyCap: /per[-\s]?day|daily/i.test(err.message),
    };
  }
  if (err.status === 408 || err.status >= 500) {
    return { retryable: true, delayMs: err.retryAfterMs };
  }
  return { retryable: false };
}

function reasoningEffortFor(task: Task): 'low' | 'high' | 'max' {
  switch (effortFor(task)) {
    case 'low':
      return 'low';
    case 'medium':
      return 'high';
    default:
      return 'max';
  }
}

/** SubQ may wrap JSON in a markdown fence even when asked for JSON. */
function stripCodeFence(s: string): string {
  const fenced = /^\s*```(?:json)?\s*\n([\s\S]*?)\n?\s*```\s*$/.exec(s);
  return fenced ? fenced[1]! : s;
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/**
 * Convert a Zod schema into the JSON Schema subset SubQ accepts.
 *
 * The API is stricter than plain JSON Schema: the root must be an object,
 * every property must be listed in `required`, and each object must set
 * `additionalProperties: false`. Zod's output is normalised to that, wrapping
 * a non-object root in a `{ result: ... }` envelope that `generate` unwraps.
 */
export function toSubqSchema(schema: z.ZodType<unknown>): { schema: JsonValue; unwrap: boolean } {
  const json = normalizeSubq(z.toJSONSchema(schema, { io: 'output' }) as JsonValue);
  if (
    typeof json === 'object' &&
    json !== null &&
    !Array.isArray(json) &&
    json.type === 'object'
  ) {
    return { schema: json, unwrap: false };
  }
  return {
    schema: {
      type: 'object',
      properties: { result: json },
      required: ['result'],
      additionalProperties: false,
    },
    unwrap: true,
  };
}

function normalizeSubq(node: JsonValue): JsonValue {
  if (Array.isArray(node)) return node.map(normalizeSubq);
  if (node === null || typeof node !== 'object') return node;

  const out: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(node)) {
    // Metadata keywords the API does not need and may reject.
    if (key === '$schema' || key === '$id') continue;
    out[key] = normalizeSubq(value as JsonValue);
  }

  // Every object needs all properties required and extras disallowed.
  if (out.properties && typeof out.properties === 'object' && !Array.isArray(out.properties)) {
    out.type = 'object';
    out.required = Object.keys(out.properties);
    out.additionalProperties = false;
  }

  return out;
}
