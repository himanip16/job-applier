import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  EDITABLE_SETTINGS,
  PERSONAL_SETTINGS,
  profileSecret,
  clearNamedApiKey,
  clearSetting,
  isSettingKey,
  maskSecret,
  namedProviderState,
  readNamedApiKeys,
  saveNamedApiKey,
  secret,
  secretOrigin,
  setActiveApiKey,
  setSetting,
  updateKeyStatus,
  type SettingKey,
} from '../lib/secrets.js';
import { provider, resetProvider, isConfigured } from '../llm/client.js';
import { activeModels } from '../llm/models.js';
import { firecrawlSearch, isFirecrawlConfigured } from '../discovery/firecrawl.js';
import { checkInboxLogin } from '../lib/inbox.js';
import { currentUser } from '../auth/sessions.js';
import { requireProfile } from '../auth/requireProfile.js';
import { prisma } from '../lib/db.js';

/**
 * Keys, from the UI.
 *
 * Editing a dotfile and restarting a server is a reasonable thing to ask of
 * the person who wrote the app and an unreasonable thing to ask of the person
 * using it. These endpoints put every key that gates a feature behind a text
 * box, and - more usefully - check the key actually works before saying it is
 * saved. "Saved" followed by a silent failure ten minutes later is worse than
 * no settings page at all.
 */
export function registerSettingsRoutes(app: FastifyInstance) {
  // Auth guard helper for all routes
  async function guard(req: FastifyRequest, reply: FastifyReply) {
    const profile = await requireProfile(req, reply);
    return profile ?? null;
  }

  app.get('/api/settings', async (req, reply) => {
    const profile = await guard(req, reply);
    if (!profile) return;
    return {
      // The email job-site account walls are filled with (see authHandlers),
      // so the settings page can show exactly which address a saved
      // password will be paired with. Not a secret: it is the user's own.
      profileEmail: profile.email,
      settings: await Promise.all((Object.keys(EDITABLE_SETTINGS) as SettingKey[]).map((key) => describe(key, profile.id))),
      // Masked: a saved key must never reach the browser in full.
      namedKeys: {
        anthropic: maskedProviderState('anthropic'),
        gemini: maskedProviderState('gemini'),
        subq: maskedProviderState('subq'),
      },
      // What the current combination actually gets you, so the page can say
      // which features are live rather than leaving you to work it out.
      effect: {
        modelReady: isConfigured(),
        searchReady: isFirecrawlConfigured(),
        ...activeModels(),
      },
    };
  });

  app.post<{ Params: { provider: string } }>('/api/settings/keys/:provider', async (req, reply) => {
    if (!(await guard(req, reply))) return;
    const provider = z.enum(['anthropic', 'gemini', 'subq']).parse(req.params.provider);
    const body = z
      .object({
        id: z.string().optional(),
        name: z.string().min(1),
        value: z.string().min(1),
        activate: z.boolean().default(false),
      })
      .parse(req.body ?? {});

    const saved = await saveNamedApiKey(provider, body);
    if (body.activate) {
      await setActiveApiKey(provider, saved.id);
      await setSetting('LLM_PROVIDER', provider);
    }
    resetProvider();
    return { key: saved, provider };
  });

  app.put<{ Params: { provider: string } }>('/api/settings/keys/:provider/active', async (req, reply) => {
    if (!(await guard(req, reply))) return;
    const provider = z.enum(['anthropic', 'gemini', 'subq']).parse(req.params.provider);
    const body = z.object({ id: z.string().min(1) }).parse(req.body ?? {});
    await setActiveApiKey(provider, body.id);
    await setSetting('LLM_PROVIDER', provider);
    resetProvider();
    return { provider, activeId: body.id };
  });

  app.delete<{ Params: { provider: string; id: string } }>('/api/settings/keys/:provider/:id', async (req, reply) => {
    if (!(await guard(req, reply))) return;
    const provider = z.enum(['anthropic', 'gemini', 'subq']).parse(req.params.provider);
    const id = z.string().min(1).parse(req.params.id);
    const result = await clearNamedApiKey(provider, id);
    resetProvider();
    return { provider, id, nextActiveId: result.nextActiveId };
  });

  app.post<{ Params: { provider: string; id: string } }>('/api/settings/keys/:provider/:id/test', async (req, reply) => {
    if (!(await guard(req, reply))) return;
    const provider = z.enum(['anthropic', 'gemini', 'subq']).parse(req.params.provider);
    const id = z.string().min(1).parse(req.params.id);

    // Get the key value from the database
    const keys = readNamedApiKeys(provider);
    const key = keys.find((k) => k.id === id);
    if (!key) {
      return reply.code(404).send({ error: 'Key not found' });
    }

    try {
      const models = await testKey(provider, key.value);
      if (!models.length) {
        throw new Error('Key rejected or no models available.');
      }

      // Update key status to active if test passed
      await updateKeyStatus(provider, id, 'active');

      return { valid: true };
    } catch (error) {
      const status = classifyError(error);
      if (status) {
        await updateKeyStatus(provider, id, status);
      }
      const { describeLlmError } = await import('../llm/client.js');
      return { valid: false, reason: describeLlmError(error) };
    }
  });

  app.post('/api/settings/keys/test', async (req, reply) => {
    if (!(await guard(req, reply))) return;
    const body = z.object({ provider: z.enum(['anthropic', 'gemini', 'subq']), value: z.string().min(1) }).parse(req.body ?? {});
    const { provider, value } = body;

    try {
      const models = await testKey(provider, value.trim());
      if (!models.length) {
        throw new Error('Key rejected or no models available.');
      }
      return { valid: true };
    } catch (error) {
      const { describeLlmError } = await import('../llm/client.js');
      return { valid: false, reason: describeLlmError(error) };
    }
  });

  /**
   * Save one key and immediately prove it works.
   *
   * The check is the point of this endpoint. Set `verify: false` to skip it -
   * useful if you are offline, or if you would rather not spend the couple of
   * Firecrawl credits a live search costs.
   */
  app.put('/api/settings', async (req, reply) => {
    const profile = await guard(req, reply);
    if (!profile) return;
    const body = z
      .object({
        key: z.string(),
        value: z.string(),
        verify: z.boolean().default(true),
      })
      .safeParse(req.body ?? {});

    if (!body.success) {
      return reply.code(400).send({ error: 'Invalid request body', issues: body.error.issues });
    }

    // Allow-list: only known setting keys are accepted to prevent arbitrary writes
    if (!isSettingKey(body.data.key)) {
      return reply.code(400).send({ error: `"${body.data.key}" is not a setting this app uses.` });
    }
    const key = body.data.key;

    if (key === 'LLM_PROVIDER' && body.data.value.trim()) {
      const chosen = body.data.value.trim().toLowerCase();
      if (chosen !== 'gemini' && chosen !== 'anthropic' && chosen !== 'subq') {
        return reply
          .code(400)
          .send({ error: 'Model provider must be "gemini", "anthropic", "subq", or blank to auto-detect.' });
      }
      await setSetting(key, chosen, profile.id);
      resetProvider();
      return { setting: await describe(key, profile.id), check: { ok: true, detail: `Using ${chosen}.` } };
    }

    // Verify before saving to avoid race conditions with global settings
    if (body.data.verify && body.data.value.trim()) {
      const check = key === 'EMAIL_APP_PASSWORD' ? await verifyInbox(req, body.data.value) : await verify(key, body.data.value);
      if (!check.ok) {
        return reply.code(400).send({ error: check.detail, setting: await describe(key, profile.id) });
      }
    }

    await setSetting(key, body.data.value, profile.id);
    // The cached SDK client holds the old key until it is thrown away.
    resetProvider();

    if (!body.data.verify || !body.data.value.trim()) {
      return { setting: await describe(key, profile.id), check: null };
    }

    const check = key === 'EMAIL_APP_PASSWORD' ? await verifyInbox(req, body.data.value) : await verify(key, body.data.value);
    if (!check.ok) {
      // Do not leave a key in place that has just been shown not to work: the
      // next run would fail somewhere far less obvious than this page.
      await clearSetting(key, profile.id);
      resetProvider();
      return reply.code(400).send({ error: check.detail, setting: await describe(key, profile.id) });
    }

    return { setting: await describe(key, profile.id), check };
  });

  app.delete<{ Params: { key: string } }>('/api/settings/:key', async (req, reply) => {
    const profile = await guard(req, reply);
    if (!profile) return;
    if (!isSettingKey(req.params.key)) {
      return reply.code(400).send({ error: `"${req.params.key}" is not a setting this app uses.` });
    }
    await clearSetting(req.params.key, profile.id);
    resetProvider();
    return { setting: await describe(req.params.key, profile.id) };
  });
}

function maskedProviderState(provider: 'anthropic' | 'gemini' | 'subq') {
  const { activeId, keys } = namedProviderState(provider);
  return { activeId, keys: keys.map((k) => ({ id: k.id, name: k.name, preview: maskSecret(k.value), status: k.status, lastUsed: k.lastUsed })) };
}

/** Everything about a setting except the value itself. */
async function describe(key: SettingKey, profileId: string) {
  const meta = EDITABLE_SETTINGS[key];
  const value = PERSONAL_SETTINGS.has(key) ? await profileSecret(profileId, key) : secret(key, ...(key === 'GEMINI_API_KEY' ? ['GOOGLE_API_KEY'] : []));
  const origin = PERSONAL_SETTINGS.has(key) ? (value ? 'saved' : 'unset') : secretOrigin(key, ...(key === 'GEMINI_API_KEY' ? ['GOOGLE_API_KEY'] : []));
  const isPassword =
    key === 'JOB_SITE_PASSWORD' ||
    key === 'EMAIL_APP_PASSWORD' ||
    key === 'APPLE_ID_PASSWORD' ||
    key === 'MICROSOFT_ACCOUNT_PASSWORD';
  return {
    key,
    label: meta.label,
    help: meta.help,
    where: meta.where,
    secret: meta.secret,
    origin,
    // Masked for the secrets; LLM_PROVIDER is not one, and hiding it would
    // just make the page harder to read.
    // Not even four characters of a password.
    preview: isPassword
      ? value
        ? '••••'
        : ''
      : meta.secret
        ? maskSecret(value)
        : value,
    // Length only: enough for the owner to confirm the saved value is the
    // one they typed (and not truncated), not enough to reconstruct it.
    ...(isPassword && value ? { valueLength: value.length } : {}),
    set: Boolean(value),
  };
}

/**
 * Log in to Gmail with the profile email and this app password. The profile
 * email, because that is where job sites send the codes.
 */
async function verifyInbox(req: FastifyRequest, appPassword: string): Promise<{ ok: boolean; detail: string }> {
  const user = await currentUser(req);
  const profile = user
    ? await prisma.profile.findUnique({ where: { userId: user.id }, select: { email: true } })
    : null;
  if (!profile?.email) {
    return { ok: false, detail: 'Add your email to your profile first: that is the inbox the codes go to.' };
  }
  try {
    await checkInboxLogin(profile.email, appPassword);
    return { ok: true, detail: `Signed in to ${profile.email}. Emailed codes are filled in automatically from now on.` };
  } catch (err) {
    return { ok: false, detail: (err as Error).message };
  }
}

/** Does this key actually work? One real call, with a message worth reading. */
async function verify(key: SettingKey, value?: string): Promise<{ ok: boolean; detail: string }> {
  // Nothing to call: it is checked by the first account wall it meets.
  if (
    key === 'JOB_SITE_PASSWORD' ||
    key === 'APPLE_ID' ||
    key === 'APPLE_ID_PASSWORD' ||
    key === 'MICROSOFT_ACCOUNT' ||
    key === 'MICROSOFT_ACCOUNT_PASSWORD'
  ) {
    return { ok: true, detail: 'Saved.' };
  }
  try {
    if (key === 'FIRECRAWL_API_KEY') {
      // The cheapest real request the API offers. Two credits to find out now
      // instead of during a run is a good trade.
      await firecrawlSearch('software engineer', { limit: 1 });
      return { ok: true, detail: 'Key works. Job search is on.' };
    }

    // Test the appropriate provider based on the key being saved
    let models: string[];
    if (key === 'ANTHROPIC_API_KEY') {
      const { AnthropicProvider } = await import('../llm/anthropicProvider.js');
      const testProvider = new AnthropicProvider({ apiKey: value });
      models = await testProvider.listModels();
    } else if (key === 'GEMINI_API_KEY') {
      const { GeminiProvider } = await import('../llm/geminiProvider.js');
      const testProvider = new GeminiProvider({ apiKey: value });
      models = await testProvider.listModels();
    } else if (key === 'SUBQ_API_KEY') {
      const { SubqProvider } = await import('../llm/subqProvider.js');
      const testProvider = new SubqProvider({ apiKey: value });
      models = await testProvider.listModels();
    } else {
      // For other keys, use the global provider
      models = await provider().listModels();
    }

    if (!models.length) {
      return {
        ok: false,
        detail:
          'That key was rejected, or it cannot list any models. Check you copied all of it, and ' +
          'that the key is enabled for the API.',
      };
    }
    const active = activeModels();
    const reachable = models.includes(active.writing);
    return {
      ok: true,
      detail: reachable
        ? `Key works. ${models.length} models available, including ${active.writing}.`
        : `Key works (${models.length} models available), but the configured model ` +
          `"${active.writing}" is not one of them. Pick a different one on the Models page.`,
    };
  } catch (err) {
    return { ok: false, detail: (err as Error).message };
  }
}

/**
 * Test a provider key by listing models, without mutating process.env.
 */
async function testKey(providerName: 'anthropic' | 'gemini' | 'subq', apiKey: string): Promise<string[]> {
  if (providerName === 'anthropic') {
    const { AnthropicProvider } = await import('../llm/anthropicProvider.js');
    const testProvider = new AnthropicProvider({ apiKey });
    return await testProvider.listModels();
  } else if (providerName === 'subq') {
    const { SubqProvider } = await import('../llm/subqProvider.js');
    const testProvider = new SubqProvider({ apiKey });
    return await testProvider.listModels();
  } else {
    const { GeminiProvider } = await import('../llm/geminiProvider.js');
    const testProvider = new GeminiProvider({ apiKey });
    return await testProvider.listModels();
  }
}

/**
 * Classify an error into a key status based on HTTP status codes.
 * Returns null for network errors or 5xx errors (do not change stored status).
 */
function classifyError(err: unknown): 'invalid' | 'quota_reached' | null {
  const status = (err as { status?: number }).status;
  if (status === 401 || status === 403) return 'invalid';
  if (status === 429) return 'quota_reached';
  return null; // network, 5xx: do not change the stored status
}
