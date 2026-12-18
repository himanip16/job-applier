import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

/**
 * The SubQ backend.
 *
 * SubQ speaks the OpenAI wire format over plain fetch, so there is no SDK to
 * mock: stubbing `fetch` exercises the real request building, parsing and
 * error mapping. The interesting cases are the failure ones - a truncated
 * reply, a fence, schema-valid nonsense, a rejected key - because each must
 * come out as either a clean `null` or a clearly-worded error, never as data
 * the resolver would act on.
 */

process.env.SUBQ_API_KEY = 'test-key';

const { SubqProvider, toSubqSchema } = await import('../src/llm/subqProvider.js');
const { LlmUnavailableError } = await import('../src/llm/provider.js');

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

function reply(content: string | null, finishReason = 'stop'): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: finishReason }] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function httpError(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

async function failure(promise: Promise<unknown>): Promise<InstanceType<typeof LlmUnavailableError>> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(LlmUnavailableError);
  return err as InstanceType<typeof LlmUnavailableError>;
}

afterEach(() => vi.unstubAllGlobals());

describe('schema translation', () => {
  it('requires every property and closes each object', () => {
    const { schema, unwrap } = toSubqSchema(z.object({ a: z.string(), b: z.number().optional() }));
    expect(unwrap).toBe(false);
    expect(schema).toMatchObject({ type: 'object', additionalProperties: false, required: ['a', 'b'] });
  });

  it('wraps a non-object root in an envelope', () => {
    const { schema, unwrap } = toSubqSchema(z.array(z.string()));
    expect(unwrap).toBe(true);
    expect(schema).toMatchObject({ type: 'object', required: ['result'], additionalProperties: false });
  });

  it('keeps field descriptions', () => {
    const { schema } = toSubqSchema(z.object({ value: z.string().describe('copied exactly from the options') }));
    expect(JSON.stringify(schema)).toContain('copied exactly from the options');
  });
});

describe('generate', () => {
  it('parses a schema-valid reply and sends a structured-output request', async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      reply(JSON.stringify({ answerable: true, value: '30 days', confidence: 0.9 })),
    );
    vi.stubGlobal('fetch', fetchMock);

    const out = await new SubqProvider().generate(args);
    expect(out).toEqual({ answerable: true, value: '30 days', confidence: 0.9 });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toContain('/chat/completions');
    const body = JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>;
    expect(body.response_format).toMatchObject({ type: 'json_schema' });
    // SubQ fixes temperature at 1; sending anything else is a 400.
    expect(body).not.toHaveProperty('temperature');
  });

  it('unwraps the envelope for a non-object root', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply(JSON.stringify({ result: ['a', 'b'] }))));
    expect(await new SubqProvider().generate({ ...args, schema: z.array(z.string()) })).toEqual(['a', 'b']);
  });

  it('strips a markdown fence', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => reply('```json\n{"answerable": false, "value": "", "confidence": 0}\n```')),
    );
    expect(await new SubqProvider().generate(args)).toEqual({ answerable: false, value: '', confidence: 0 });
  });

  it('retries once with double the budget when truncated by max_tokens', async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => reply(null, 'length'));
    vi.stubGlobal('fetch', fetchMock);

    expect(await new SubqProvider().generate(args)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const budgets = fetchMock.mock.calls.map(
      ([, init]) => (JSON.parse(String((init as RequestInit).body)) as { max_tokens: number }).max_tokens,
    );
    expect(budgets).toEqual([500, 1000]);
  });

  it('returns the answer from the retry when the first attempt is truncated', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply(null, 'length'))
      .mockResolvedValueOnce(reply(JSON.stringify({ answerable: true, value: '30 days', confidence: 0.9 })));
    vi.stubGlobal('fetch', fetchMock);

    expect(await new SubqProvider().generate(args)).toEqual({ answerable: true, value: '30 days', confidence: 0.9 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('returns null for schema-valid JSON with the wrong shape', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply(JSON.stringify({ answerable: 'yes' }))));
    expect(await new SubqProvider().generate(args)).toBeNull();
  });

  it('returns null for unparseable JSON', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply('{not json')));
    expect(await new SubqProvider().generate(args)).toBeNull();
  });

  it('reports a 401 as a non-retryable key error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => httpError(401, { error: { message: 'Invalid API key', code: 'invalid_api_key' } })),
    );
    const err = await failure(new SubqProvider().generate(args));
    expect(err.retryable).toBe(false);
    expect(err.message).toContain('SUBQ_API_KEY');
  });

  it('honours Retry-After on a 429', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => httpError(429, { error: { message: 'rate_limit_exceeded' } }, { 'Retry-After': '7' })),
    );
    const err = await failure(new SubqProvider().generate(args));
    expect(err.retryable).toBe(true);
    expect(err.retryDelayMs).toBe(7000);
  });

  it('treats a 5xx as retryable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => httpError(503, { error: { message: 'temporarily unavailable' } })));
    const err = await failure(new SubqProvider().generate(args));
    expect(err.retryable).toBe(true);
  });
});
