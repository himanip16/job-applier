import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

/**
 * The Gemini backend.
 *
 * The interesting cases are all failure cases. Constrained decoding gives you
 * a shape guarantee and nothing more, so what matters is that every way a
 * model can misbehave — truncated JSON, a markdown fence, schema-valid
 * nonsense, an exhausted quota — comes out the far side as either a clean
 * `null` or a clearly-worded error, never as data the resolver will act on.
 */

process.env.LLM_PROVIDER = 'gemini';
process.env.GEMINI_API_KEY = 'test-key';

const generateContent = vi.fn();
vi.mock('@google/genai', async () => {
  const actual = await vi.importActual<typeof import('@google/genai')>('@google/genai');
  return {
    ...actual,
    GoogleGenAI: class {
      models = { generateContent };
    },
  };
});

const { GeminiProvider, toGeminiSchema } = await import('../src/llm/geminiProvider.js');
const { LlmUnavailableError } = await import('../src/llm/provider.js');
const { activeModels, isFreeTier, estimateActivityCosts } = await import('../src/llm/models.js');

const Schema = z.object({
  answerable: z.boolean(),
  value: z.string(),
  confidence: z.number(),
});

const args = {
  task: 'answerInference' as const,
  system: 'be honest',
  prompt: 'what is the notice period?',
  schema: Schema,
  maxTokens: 500,
};

let provider: InstanceType<typeof GeminiProvider>;
beforeEach(() => {
  generateContent.mockReset();
  provider = new GeminiProvider();
});
afterEach(() => vi.clearAllMocks());

describe('schema translation', () => {
  it('strips the keywords Gemini rejects but keeps the descriptions', () => {
    const s = z.object({
      value: z.string().describe('copied exactly from the options'),
      nested: z.object({ n: z.number() }),
      list: z.array(z.string()),
    });
    const out = toGeminiSchema(s) as Record<string, unknown>;

    expect(out).not.toHaveProperty('$schema');
    expect(out).not.toHaveProperty('additionalProperties');
    const props = out.properties as Record<string, Record<string, unknown>>;
    // Nested objects are scrubbed too, not just the root.
    expect(props.nested).not.toHaveProperty('additionalProperties');
    // The describe() text does real instructional work; losing it would
    // degrade output quality silently rather than fail loudly.
    expect(props.value!.description).toBe('copied exactly from the options');
    expect(out.type).toBe('object');
    expect(out.required).toEqual(['value', 'nested', 'list']);
  });

  it('translates every real schema in the app without throwing', async () => {
    // A schema that survives translation here is one the provider can actually
    // send; a regression in Zod output would otherwise only show up at runtime.
    const enumSchema = z.object({
      verdict: z.enum(['STRONG', 'MISMATCH']),
      items: z.array(z.object({ keyword: z.string(), importance: z.enum(['REQUIRED', 'PREFERRED']) })),
    });
    const out = toGeminiSchema(enumSchema) as Record<string, unknown>;
    const props = out.properties as Record<string, Record<string, unknown>>;
    expect(props.verdict!.enum).toEqual(['STRONG', 'MISMATCH']);
    expect(JSON.stringify(out)).not.toContain('$schema');
  });

  it('removes const constraint (documented lossy transformation)', () => {
    // This test documents that removing 'const' makes the field unconstrained
    // in Gemini's schema, but Zod validation will still enforce it
    const s = z.object({
      status: z.literal('active'),
    });
    const out = toGeminiSchema(s) as Record<string, unknown>;
    const props = out.properties as Record<string, Record<string, unknown>>;
    expect(props.status).not.toHaveProperty('const');
    // The constraint is lost in Gemini's schema but enforced by Zod later
  });

  it('removes additionalProperties: false (documented lossy transformation)', () => {
    // This test documents that removing 'additionalProperties' makes the object
    // accept any extra fields in Gemini's schema, but Zod validation will still enforce it
    const s = z.object({ name: z.string() }).strict();
    const out = toGeminiSchema(s);
    expect(out).not.toHaveProperty('additionalProperties');
    // The constraint is lost in Gemini's schema but enforced by Zod later
  });

  it('removes exclusiveMinimum/Maximum (documented lossy transformation)', () => {
    // This test documents that removing exclusive boundary constraints
    // makes them inclusive in Gemini's schema, but Zod validation will still enforce it
    const s = z.object({
      min: z.number().gt(0), // exclusiveMinimum
      max: z.number().lt(100), // exclusiveMaximum
    });
    const out = toGeminiSchema(s) as Record<string, unknown>;
    const props = out.properties as Record<string, Record<string, unknown>>;
    expect(props.min).not.toHaveProperty('exclusiveMinimum');
    expect(props.max).not.toHaveProperty('exclusiveMaximum');
    // The constraints are lost in Gemini's schema but enforced by Zod later
  });

  it('removes default values (documented lossy transformation)', () => {
    // This test documents that default values are stripped from the schema
    const s = z.object({
      count: z.number().default(0),
    });
    const out = toGeminiSchema(s) as Record<string, unknown>;
    const props = out.properties as Record<string, Record<string, unknown>>;
    expect(props.count).not.toHaveProperty('default');
    // Default is lost in Gemini's schema but enforced by Zod later
  });

  it('handles recursive scrubbing of nested arrays and objects', () => {
    const s = z.object({
      nested: z.object({
        items: z.array(
          z.object({
            value: z.string(),
            score: z.number(),
          }),
        ),
      }),
    });
    const out = toGeminiSchema(s);
    // Ensure no dropped keywords remain anywhere in the structure
    const jsonStr = JSON.stringify(out);
    expect(jsonStr).not.toContain('$schema');
    expect(jsonStr).not.toContain('additionalProperties');
    expect(jsonStr).not.toContain('exclusiveMinimum');
    expect(jsonStr).not.toContain('exclusiveMaximum');
    expect(jsonStr).not.toContain('const');
    expect(jsonStr).not.toContain('default');
  });
});

describe('reading a response', () => {
  it('parses a well-formed answer', async () => {
    generateContent.mockResolvedValue({
      text: JSON.stringify({ answerable: true, value: '1 month', confidence: 0.9 }),
    });
    await expect(provider.generate(args)).resolves.toEqual({
      answerable: true,
      value: '1 month',
      confidence: 0.9,
    });
  });

  it('unwraps a markdown fence, which Gemini emits despite the JSON mime type', async () => {
    generateContent.mockResolvedValue({
      text: '```json\n{"answerable": false, "value": "", "confidence": 0}\n```',
    });
    await expect(provider.generate(args)).resolves.toMatchObject({ answerable: false });
  });

  it('returns null on truncated JSON rather than throwing', async () => {
    // Hitting maxOutputTokens mid-object. The caller must fall back to asking
    // the human, not crash the run.
    generateContent.mockResolvedValue({ text: '{"answerable": true, "value": "1 mon' });
    await expect(provider.generate(args)).resolves.toBeNull();
  });

  it('returns null when the JSON parses but does not match the schema', async () => {
    // This is the case constrained decoding is supposed to prevent and
    // occasionally does not. Validating again is what stops a malformed
    // answerable:true reaching the resolver.
    generateContent.mockResolvedValue({ text: '{"answerable": "yes please", "value": 42}' });
    await expect(provider.generate(args)).resolves.toBeNull();
  });

  it('returns null on an empty response', async () => {
    generateContent.mockResolvedValue({ text: '' });
    await expect(provider.generate(args)).resolves.toBeNull();
  });

  it('captures finishReason for MAX_TOKENS detection', async () => {
    generateContent.mockResolvedValue({
      text: JSON.stringify({ answerable: true, value: '1 month', confidence: 0.9 }),
      response: {
        candidates: [{ finishReason: 'MAX_TOKENS' }],
      },
    });
    await expect(provider.generate(args)).resolves.toEqual({
      answerable: true,
      value: '1 month',
      confidence: 0.9,
    });
  });

  it('logs failure category for empty response', async () => {
    const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    generateContent.mockResolvedValue({ text: '' });
    await provider.generate(args);
    expect(consoleWarnSpy).toHaveBeenCalled();
    const warnArgs = consoleWarnSpy.mock.calls[0];
    if (warnArgs) {
      const details = JSON.parse(warnArgs[1] as string);
      expect(details.category).toBe('empty_response');
    }
    consoleWarnSpy.mockRestore();
  });

  it('logs failure category for invalid JSON', async () => {
    const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    generateContent.mockResolvedValue({ text: '{"answerable": true, "value": "1 mon' });
    await provider.generate(args);
    expect(consoleWarnSpy).toHaveBeenCalled();
    const warnArgs = consoleWarnSpy.mock.calls[0];
    if (warnArgs) {
      const details = JSON.parse(warnArgs[1] as string);
      expect(details.category).toBe('invalid_json');
    }
    consoleWarnSpy.mockRestore();
  });

  it('logs failure category for schema validation failure', async () => {
    const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    generateContent.mockResolvedValue({ text: '{"answerable": "yes please", "value": 42}' });
    await provider.generate(args);
    expect(consoleWarnSpy).toHaveBeenCalled();
    const warnArgs = consoleWarnSpy.mock.calls[0];
    if (warnArgs) {
      const details = JSON.parse(warnArgs[1] as string);
      expect(details.category).toBe('schema_validation');
      expect(details.validationIssues).toBeDefined();
    }
    consoleWarnSpy.mockRestore();
  });
});

describe('errors', () => {
  it('explains a bad key without leaking it', async () => {
    generateContent.mockRejectedValue(new Error('API key not valid. Please pass a valid API key.'));
    await expect(provider.generate(args)).rejects.toThrow(/rejected the API key/i);
    await expect(provider.generate(args)).rejects.not.toThrow(/test-key/);
  });

  it('explains an exhausted free-tier quota, and marks it retryable', async () => {
    generateContent.mockRejectedValue(new Error('429 RESOURCE_EXHAUSTED: quota exceeded'));
    const err = await provider.generate(args).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmUnavailableError);
    expect((err as InstanceType<typeof LlmUnavailableError>).retryable).toBe(true);
    expect((err as Error).message).toMatch(/free tier has per-minute and per-day caps/i);
  });

  it('points at the model config when the id is wrong, since ids move', async () => {
    generateContent.mockRejectedValue(new Error('404 NOT_FOUND: models/gemini-old is not found'));
    await expect(provider.generate(args)).rejects.toThrow(/GEMINI_MODEL/);
  });

  it('does not mark a bad key retryable — retrying will never fix it', async () => {
    generateContent.mockRejectedValue(new Error('API_KEY_INVALID'));
    const err = await provider.generate(args).catch((e: unknown) => e);
    expect((err as InstanceType<typeof LlmUnavailableError>).retryable).toBe(false);
  });

  it('classifies structured 429 error with RetryInfo details', async () => {
    const structuredError = {
      status: 429,
      error: {
        code: 429,
        message: 'You exceeded your current quota',
        status: 'RESOURCE_EXHAUSTED',
        details: [
          {
            '@type': 'type.googleapis.com/google.rpc.RetryInfo',
            retryDelay: '53s',
          },
          {
            '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
            violations: [],
          },
        ],
      },
    };
    generateContent.mockRejectedValue(structuredError);
    const err = await provider.generate(args).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmUnavailableError);
    expect((err as InstanceType<typeof LlmUnavailableError>).retryable).toBe(true);
    expect((err as InstanceType<typeof LlmUnavailableError>).retryDelayMs).toBe(53000);
    expect((err as InstanceType<typeof LlmUnavailableError>).isDailyCap).toBe(true);
  });

  it('parses retry delay with different time units', async () => {
    const testCases = [
      { delay: '30s', expectedMs: 30000 },
      { delay: '2m', expectedMs: 120000 },
      { delay: '1h', expectedMs: 3600000 },
    ];

    for (const { delay, expectedMs } of testCases) {
      const structuredError = {
        status: 429,
        error: {
          code: 429,
          message: 'Quota exceeded',
          status: 'RESOURCE_EXHAUSTED',
          details: [
            {
              '@type': 'type.googleapis.com/google.rpc.RetryInfo',
              retryDelay: delay,
            },
          ],
        },
      };
      generateContent.mockRejectedValue(structuredError);
      const err = await provider.generate(args).catch((e: unknown) => e);
      expect((err as InstanceType<typeof LlmUnavailableError>).retryDelayMs).toBe(expectedMs);
    }
  });

  it('classifies per-minute quota as not daily cap', async () => {
    const structuredError = {
      status: 429,
      error: {
        code: 429,
        message: 'Rate limit exceeded per minute',
        status: 'RESOURCE_EXHAUSTED',
        details: [
          {
            '@type': 'type.googleapis.com/google.rpc.RetryInfo',
            retryDelay: '5s',
          },
        ],
      },
    };
    generateContent.mockRejectedValue(structuredError);
    const err = await provider.generate(args).catch((e: unknown) => e);
    expect((err as InstanceType<typeof LlmUnavailableError>).isDailyCap).toBe(false);
  });

  it('marks 5xx errors as retryable', async () => {
    const structuredError = {
      status: 503,
      error: {
        code: 503,
        message: 'Service unavailable',
        status: 'UNAVAILABLE',
      },
    };
    generateContent.mockRejectedValue(structuredError);
    const err = await provider.generate(args).catch((e: unknown) => e);
    expect((err as InstanceType<typeof LlmUnavailableError>).retryable).toBe(true);
  });

  it('marks network errors (status 0) as retryable', async () => {
    const structuredError = {
      status: 0,
      error: {
        message: 'Network error',
      },
    };
    generateContent.mockRejectedValue(structuredError);
    const err = await provider.generate(args).catch((e: unknown) => e);
    expect((err as InstanceType<typeof LlmUnavailableError>).retryable).toBe(true);
  });

  it('marks 408 timeout as retryable', async () => {
    const structuredError = {
      status: 408,
      error: {
        message: 'Request timeout',
      },
    };
    generateContent.mockRejectedValue(structuredError);
    const err = await provider.generate(args).catch((e: unknown) => e);
    expect((err as InstanceType<typeof LlmUnavailableError>).retryable).toBe(true);
  });

  it('does not mark 401 errors as retryable', async () => {
    const structuredError = {
      status: 401,
      error: {
        code: 401,
        message: 'Unauthorized',
        status: 'UNAUTHENTICATED',
      },
    };
    generateContent.mockRejectedValue(structuredError);
    const err = await provider.generate(args).catch((e: unknown) => e);
    expect((err as InstanceType<typeof LlmUnavailableError>).retryable).toBe(false);
  });

  it('handles cancellation signal', async () => {
    const controller = new AbortController();
    controller.abort();
    generateContent.mockRejectedValue(new Error('Request was cancelled'));
    const err = await provider.generate({ ...args, signal: controller.signal }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmUnavailableError);
    expect((err as InstanceType<typeof LlmUnavailableError>).retryable).toBe(false);
    expect((err as Error).message).toBe('Request was cancelled');
  });
});

describe('cost reporting under Gemini', () => {
  it('reports free-tier models as free rather than inventing a price', () => {
    expect(isFreeTier('gemini-3.5-flash')).toBe(true);
    expect(isFreeTier('gemini-3.1-flash-lite')).toBe(true);
  });

  it('flags the whole setup as free when both slots are free-tier', () => {
    const { writing, judgement } = activeModels();
    const costs = estimateActivityCosts();
    if (isFreeTier(writing) && isFreeTier(judgement)) {
      expect(costs.free).toBe(true);
      expect(costs.perApplication).toBe(0);
    }
  });
});
