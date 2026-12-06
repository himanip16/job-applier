import type { FastifyInstance, FastifyRequest } from 'fastify';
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
import { decryptFromStorage, encryptForStorage, isEncryptionConfigured } from '../lib/encryption.js';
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
  app.get('/api/settings', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    return ({
    settings: await Promise.all((Object.keys(EDITABLE_SETTINGS) as SettingKey[]).map((key) => describe(key, profile.id))),
    // Masked: a saved key must never reach the browser in full.
    namedKeys: {
      anthropic: maskedProviderState('anthropic'),
      gemini: maskedProviderState('gemini'),
    },
    // What the current combination actually gets you, so the page can say
    // which features are live rather than leaving you to work it out.
    effect: {
      modelReady: isConfigured(),
      searchReady: isFirecrawlConfigured(),
      ...activeModels(),
    },
  });
  });

  app.post<{ Params: { provider: string } }>('/api/settings/keys/:provider', async (req, reply) => {
    const provider = z.enum(['anthropic', 'gemini']).parse(req.params.provider);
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
    const provider = z.enum(['anthropic', 'gemini']).parse(req.params.provider);
    const body = z.object({ id: z.string().min(1) }).parse(req.body ?? {});
    await setActiveApiKey(provider, body.id);
    await setSetting('LLM_PROVIDER', provider);
    resetProvider();
    return { provider, activeId: body.id };
  });

  app.delete<{ Params: { provider: string; id: string } }>('/api/settings/keys/:provider/:id', async (req, reply) => {
    const provider = z.enum(['anthropic', 'gemini']).parse(req.params.provider);
    const id = z.string().min(1).parse(req.params.id);
    const result = await clearNamedApiKey(provider, id);
    resetProvider();
    return { provider, id, nextActiveId: result.nextActiveId };
  });

  app.post<{ Params: { provider: string; id: string } }>('/api/settings/keys/:provider/:id/test', async (req, reply) => {
    const provider = z.enum(['anthropic', 'gemini']).parse(req.params.provider);
    const id = z.string().min(1).parse(req.params.id);

    // Get the key value from the database
    const keys = readNamedApiKeys(provider);
    const key = keys.find((k) => k.id === id);
    if (!key) {
      return reply.code(404).send({ error: 'Key not found' });
    }

    const envKey = provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'GEMINI_API_KEY';
    const originalValue = process.env[envKey];
    process.env[envKey] = key.value;

    try {
      const { resetProvider } = await import('../llm/client.js');
      resetProvider();

      // Make a minimal test call
      if (provider === 'anthropic') {
        const { AnthropicProvider } = await import('../llm/anthropicProvider.js');
        const testProvider = new AnthropicProvider();
        await testProvider.generate({ task: 'test', system: 'Test', prompt: 'Say "OK" and nothing else.', schema: z.object({ result: z.string() }) });
      } else {
        const { GeminiProvider } = await import('../llm/geminiProvider.js');
        const testProvider = new GeminiProvider();
        await testProvider.generate({ task: 'test', system: 'Test', prompt: 'Say "OK" and nothing else.', schema: z.object({ result: z.string() }) });
      }

      // Update key status to active if test passed
      await updateKeyStatus(provider, id, 'active');

      return { valid: true };
    } catch (error) {
      const { describeLlmError } = await import('../llm/client.js');
      const reason = describeLlmError(error);
      // Update key status based on error type
      const status = reason.toLowerCase().includes('quota') || reason.toLowerCase().includes('limit') ? 'quota_reached' : 'invalid';
      await updateKeyStatus(provider, id, status);
      return { valid: false, reason };
    } finally {
      if (originalValue !== undefined) {
        process.env[envKey] = originalValue;
      } else {
        delete process.env[envKey];
      }
      const { resetProvider } = await import('../llm/client.js');
      resetProvider();
    }
  });

  app.post('/api/settings/keys/test', async (req, reply) => {
    const body = z.object({ provider: z.enum(['anthropic', 'gemini']), value: z.string().min(1) }).parse(req.body ?? {});
    const { provider, value } = body;

    // Temporarily set the key for testing
    const envKey = provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'GEMINI_API_KEY';
    const originalValue = process.env[envKey];
    process.env[envKey] = value.trim();

    try {
      // Try to make a simple API call to validate the key
      const { provider: llmProvider } = await import('../llm/client.js');
      const { resetProvider } = await import('../llm/client.js');
      resetProvider();

      // Make a minimal test call
      if (provider === 'anthropic') {
        const { AnthropicProvider } = await import('../llm/anthropicProvider.js');
        const testProvider = new AnthropicProvider();
        await testProvider.generate({ task: 'test', system: 'Test', prompt: 'Say "OK" and nothing else.', schema: z.object({ result: z.string() }) });
      } else {
        const { GeminiProvider } = await import('../llm/geminiProvider.js');
        const testProvider = new GeminiProvider();
        await testProvider.generate({ task: 'test', system: 'Test', prompt: 'Say "OK" and nothing else.', schema: z.object({ result: z.string() }) });
      }

      return { valid: true };
    } catch (error) {
      const { describeLlmError } = await import('../llm/client.js');
      return { valid: false, reason: describeLlmError(error) };
    } finally {
      // Restore original value
      if (originalValue !== undefined) {
        process.env[envKey] = originalValue;
      } else {
        delete process.env[envKey];
      }
      const { resetProvider } = await import('../llm/client.js');
      resetProvider();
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
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const body = z
      .object({
        key: z.string(),
        value: z.string(),
        verify: z.boolean().default(true),
      })
      .parse(req.body ?? {});

    // Allow-list: only known setting keys are accepted to prevent arbitrary writes
    if (!isSettingKey(body.key)) {
      return reply.code(400).send({ error: `"${body.key}" is not a setting this app uses.` });
    }
    const key = body.key;

    if (key === 'LLM_PROVIDER' && body.value.trim()) {
      const chosen = body.value.trim().toLowerCase();
      if (chosen !== 'gemini' && chosen !== 'anthropic') {
        return reply
          .code(400)
          .send({ error: 'Model provider must be "gemini", "anthropic", or blank to auto-detect.' });
      }
      await setSetting(key, chosen, profile.id);
      resetProvider();
      return { setting: await describe(key, profile.id), check: { ok: true, detail: `Using ${chosen}.` } };
    }

    const previous = PERSONAL_SETTINGS.has(key) ? await profileSecret(profile.id, key) : secret(key);
    await setSetting(key, body.value, profile.id);
    // The cached SDK client holds the old key until it is thrown away.
    resetProvider();

    if (!body.verify || !body.value.trim()) {
      return { setting: await describe(key, profile.id), check: null };
    }

    const check = key === 'EMAIL_APP_PASSWORD' ? await verifyInbox(req, body.value) : await verify(key);
    if (!check.ok) {
      // Do not leave a key in place that has just been shown not to work: the
      // next run would fail somewhere far less obvious than this page.
      if (previous) await setSetting(key, previous, profile.id);
      else await clearSetting(key, profile.id);
      resetProvider();
      return reply.code(400).send({ error: check.detail, setting: await describe(key, profile.id) });
    }

    return { setting: await describe(key, profile.id), check };
  });

  app.delete<{ Params: { key: string } }>('/api/settings/:key', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    if (!isSettingKey(req.params.key)) {
      return reply.code(400).send({ error: `"${req.params.key}" is not a setting this app uses.` });
    }
    await clearSetting(req.params.key, profile.id);
    resetProvider();
    return { setting: await describe(req.params.key, profile.id) };
  });
}

function maskedProviderState(provider: 'anthropic' | 'gemini') {
  const { activeId, keys } = namedProviderState(provider);
  return { activeId, keys: keys.map((k) => ({ id: k.id, name: k.name, preview: maskSecret(k.value), status: k.status, lastUsed: k.lastUsed })) };
}

/** Everything about a setting except the value itself. */
async function describe(key: SettingKey, profileId: string) {
  const meta = EDITABLE_SETTINGS[key];
  const value = PERSONAL_SETTINGS.has(key) ? await profileSecret(profileId, key) : secret(key, ...(key === 'GEMINI_API_KEY' ? ['GOOGLE_API_KEY'] : []));
  const origin = PERSONAL_SETTINGS.has(key) ? (value ? 'saved' : 'unset') : secretOrigin(key, ...(key === 'GEMINI_API_KEY' ? ['GOOGLE_API_KEY'] : []));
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
    preview:
      key === 'JOB_SITE_PASSWORD' ||
      key === 'EMAIL_APP_PASSWORD' ||
      key === 'APPLE_ID_PASSWORD' ||
      key === 'MICROSOFT_ACCOUNT_PASSWORD'
        ? value
          ? '••••'
          : ''
        : meta.secret
          ? maskSecret(value)
          : value,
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
async function verify(key: SettingKey): Promise<{ ok: boolean; detail: string }> {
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

    const models = await provider().listModels();
    if (!models.length) {
      return {
        ok: false,
        detail:
          'That key was rejected, or it cannot list any models. Check you copied all of it, and ' +
          'that the key is enabled for the Generative Language API.',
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
