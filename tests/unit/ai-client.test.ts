// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * src/lib/ai/client.ts is the only module that talks to a model. These pin the
 * env contract (one key, OPENAI_API_KEY fallback, optional base URL / models)
 * and that GPT-5-only parameters never reach a model that would 400 on them.
 */

const created = vi.hoisted(() => ({
  options: [] as Array<Record<string, unknown>>,
  create: vi.fn(),
}));

vi.mock('openai', () => ({
  default: class FakeOpenAI {
    chat = { completions: { create: created.create } };
    constructor(options: Record<string, unknown>) {
      created.options.push(options);
    }
  },
}));

const metrics = vi.hoisted(() => ({ recordLlmSpend: vi.fn(), recordExternalApiError: vi.fn() }));
vi.mock('@/lib/metrics', () => metrics);

import {
  DEFAULT_CHAT_MODEL,
  DEFAULT_EMBED_MODEL,
  __resetAIClientForTests,
  aiApiKey,
  chat,
  chatModel,
  embedModel,
  getAIClient,
} from '@/lib/ai/client';

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('AI_API_KEY', '');
  vi.stubEnv('OPENAI_API_KEY', '');
  vi.stubEnv('AI_BASE_URL', '');
  vi.stubEnv('AI_CHAT_MODEL', '');
  vi.stubEnv('AI_EMBED_MODEL', '');
  __resetAIClientForTests();
  created.options.length = 0;
  created.create.mockReset();
  created.create.mockResolvedValue({ choices: [{ message: { content: 'ok' } }], usage: { total_tokens: 7 } });
  metrics.recordLlmSpend.mockReset();
  metrics.recordExternalApiError.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('AI client configuration', () => {
  it('prefers AI_API_KEY and falls back to OPENAI_API_KEY', () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-openai');
    expect(aiApiKey()).toBe('sk-openai');
    vi.stubEnv('AI_API_KEY', 'sk-generic');
    expect(aiApiKey()).toBe('sk-generic');
  });

  it('strips whitespace from a mangled key paste', () => {
    vi.stubEnv('AI_API_KEY', ' sk-abc\n');
    expect(aiApiKey()).toBe('sk-abc');
  });

  it('throws a clear error when no key is configured', () => {
    expect(() => getAIClient()).toThrow(/AI_API_KEY/);
  });

  it('defaults to OpenAI models and honours overrides', () => {
    expect(chatModel()).toBe(DEFAULT_CHAT_MODEL);
    expect(embedModel()).toBe(DEFAULT_EMBED_MODEL);
    vi.stubEnv('AI_CHAT_MODEL', 'gemini-2.5-flash');
    vi.stubEnv('AI_EMBED_MODEL', 'gemini-embedding-001');
    expect(chatModel()).toBe('gemini-2.5-flash');
    expect(embedModel()).toBe('gemini-embedding-001');
  });

  it('passes AI_BASE_URL through, and leaves it unset for OpenAI', () => {
    vi.stubEnv('AI_API_KEY', 'k');
    getAIClient();
    expect(created.options[0].baseURL).toBeUndefined();

    __resetAIClientForTests();
    vi.stubEnv('AI_BASE_URL', 'https://example.test/v1/');
    getAIClient();
    expect(created.options[1].baseURL).toBe('https://example.test/v1/');
  });
});

describe('chat()', () => {
  beforeEach(() => {
    vi.stubEnv('AI_API_KEY', 'k');
  });

  it('sends GPT-5 effort/verbosity/json to a GPT-5 model and records spend', async () => {
    await chat({ operation: 'studio.answer', messages: [{ role: 'user', content: 'hi' }], json: true, effort: 'medium', verbosity: 'high' });

    expect(created.create).toHaveBeenCalledWith(
      expect.objectContaining({
        model: DEFAULT_CHAT_MODEL,
        response_format: { type: 'json_object' },
        reasoning_effort: 'medium',
        verbosity: 'high',
      })
    );
    expect(metrics.recordLlmSpend).toHaveBeenCalledWith('system', 'studio.answer', 7);
  });

  it('drops GPT-5-only parameters for other models', async () => {
    vi.stubEnv('AI_CHAT_MODEL', 'gemini-2.5-flash');
    await chat({ operation: 'search.rank', messages: [{ role: 'user', content: 'hi' }], effort: 'low', verbosity: 'medium' });

    const request = created.create.mock.calls[0][0];
    expect(request.model).toBe('gemini-2.5-flash');
    expect(request).not.toHaveProperty('reasoning_effort');
    expect(request).not.toHaveProperty('verbosity');
  });

  it('logs the failure and rethrows it to the caller', async () => {
    const err = Object.assign(new Error('quota'), { status: 429 });
    created.create.mockRejectedValueOnce(err);

    await expect(chat({ operation: 'brief.multi', messages: [] })).rejects.toBe(err);
    expect(metrics.recordExternalApiError).toHaveBeenCalledWith('brief.multi', err);
    expect(metrics.recordLlmSpend).not.toHaveBeenCalled();
  });
});
