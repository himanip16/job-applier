import { config } from '../lib/config.js';
import { AnthropicProvider } from './anthropicProvider.js';
import { GeminiProvider } from './geminiProvider.js';
import { SubqProvider } from './subqProvider.js';
import { LlmUnavailableError, type GenerateArgs, type LlmProvider } from './provider.js';

let cached: LlmProvider | null = null;

/**
 * Concurrency control for LLM calls, separate from company reads.
 * Lower to avoid hitting rate limits on free tiers.
 *
 * Uses a semaphore pattern to avoid race conditions: waiters are queued
 * and capacity is reserved before they resume, preventing new callers from
 * stealing slots intended for waiting calls.
 */
const parsed = Number(process.env.LLM_CONCURRENCY);
export const LLM_CONCURRENCY = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 2;
let availableSlots = LLM_CONCURRENCY;
const waitingLlmCalls: Array<{ go: () => void }> = [];

async function withLlmSlot<T>(fn: () => Promise<T>): Promise<T> {
  // Wait until a slot is available, reserving it for this call
  if (availableSlots <= 0) {
    await new Promise<void>((resolve) => {
      waitingLlmCalls.push({ go: resolve });
    });
  }

  // Slot is now reserved for this call
  availableSlots--;

  const promise = fn();

  // Release the slot when the call completes, regardless of success/failure
  const release = () => {
    availableSlots++;
    const next = waitingLlmCalls.shift();
    if (next) next.go();
  };

  void promise.then(release, release);

  return promise;
}

/**
 * Pick the backend.
 *
 * Explicit LLM_PROVIDER wins. Otherwise it is inferred from whichever key is
 * present, which keeps the common case to one line of .env: paste a key and
 * go. Gemini is preferred when several are set, on the grounds that someone
 * who configured a free key probably meant to use it; SubQ comes next because
 * a paid key someone added is more likely intentional than an inherited
 * Anthropic one.
 */
function chooseProvider(): 'gemini' | 'subq' | 'anthropic' | null {
  const explicit = config.llmProvider;
  return explicit ?? (config.geminiApiKey ? 'gemini' : config.subqApiKey ? 'subq' : config.anthropicApiKey ? 'anthropic' : null);
}

export function provider(): LlmProvider {
  if (cached) return cached;

  const chosen = chooseProvider();

  if (!chosen) {
    throw new LlmUnavailableError(
      'No model provider configured. Set GEMINI_API_KEY (free tier at https://aistudio.google.com/apikey), ' +
        'SUBQ_API_KEY, or ANTHROPIC_API_KEY, and optionally LLM_PROVIDER to pick between them.',
      false,
    );
  }

  cached =
    chosen === 'gemini' ? new GeminiProvider() : chosen === 'subq' ? new SubqProvider() : new AnthropicProvider();
  return cached;
}

/** Reset the memoised provider. Used by tests and after a config change. */
export function resetProvider(): void {
  cached = null;
}

/** True when a key is present, without constructing anything. */
export function isConfigured(): boolean {
  const chosen = chooseProvider();
  if (!chosen) return false;
  return chosen === 'gemini'
    ? Boolean(config.geminiApiKey)
    : chosen === 'subq'
      ? Boolean(config.subqApiKey)
      : Boolean(config.anthropicApiKey);
}

/**
 * The single entry point every feature uses to talk to a model.
 *
 * With one retry policy for the whole app, because a free tier's per-minute
 * cap is a normal condition rather than a failure. A live run lost its cover
 * letter to "Gemini rate limit or quota exhausted" a few seconds before the
 * quota would have freed up again; both providers were already classifying
 * that error as retryable and nothing was acting on it.
 *
 * Three things are deliberately *not* retried:
 *
 *  - `null`. The model declining is a first-class answer meaning "ask the
 *    human", and asking again is both pointless and a way to talk a model out
 *    of a refusal it was right to make.
 *  - Anything the provider marked non-retryable: a rejected key, an unknown
 *    model id, a safety block. Those do not improve with waiting.
 *  - A daily cap, in effect. It will exhaust the attempts and fail, which is
 *    correct - the error text already explains the difference - but it costs
 *    only twenty seconds to find out.
 */
export async function generate<T>(args: GenerateArgs<T>): Promise<T | null> {
  return withLlmSlot(async () => {
    let lastError: unknown;

    const delays = config.llmRetryDelaysMs;
    for (let attempt = 0; attempt < delays.length + 1; attempt++) {
      try {
        return await provider().generate(args);
      } catch (err) {
        lastError = err;
        const retryable = err instanceof LlmUnavailableError && err.retryable;
        const isDailyCap = err instanceof LlmUnavailableError && err.isDailyCap;

        // Stop retrying if it's a daily cap - will be resumed later
        if (isDailyCap) {
          process.stdout.write(
            `[llm] ${args.task}: ${describeLlmError(err)} Daily quota exceeded. Stopping for now - will resume later.\n`,
          );
          break;
        }

        // Use the delay from the error if available, otherwise fall back to config
        // Use !== undefined to respect 0 delays from the provider
        const MAX_RETRY_DELAY_MS = 60_000; // 1 minute cap
        const delay =
          err instanceof LlmUnavailableError && err.retryDelayMs !== undefined
            ? Math.min(err.retryDelayMs, MAX_RETRY_DELAY_MS)
            : delays[attempt];

        if (!retryable || delay === undefined) break;

        // Jitter, so a burst of calls does not come back in lockstep and
        // reproduce the same spike that caused the limit.
        const wait = delay + Math.floor(Math.random() * 400);
        process.stdout.write(
          `[llm] ${args.task}: ${describeLlmError(err)} Retrying in ${Math.round(wait / 1000)}s.\n`,
        );
        await sleep(wait);
      }
    }
    throw lastError;
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function describeLlmError(err: unknown): string {
  if (err instanceof LlmUnavailableError) return err.message;
  try {
    return provider().describeError(err);
  } catch {
    return err instanceof Error ? err.message : String(err);
  }
}

export { LlmUnavailableError };
