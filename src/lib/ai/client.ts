import OpenAI from 'openai';
import type { ChatCompletion, ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { recordExternalApiError, recordLlmSpend } from '@/lib/metrics';

/**
 * The one AI provider. Categorization, briefs, search re-rank, Studio answers
 * and embeddings all go through this module — one key, one bill, one outage.
 *
 * It speaks the OpenAI API. To move to another vendor with an
 * OpenAI-compatible endpoint, set AI_BASE_URL (+ AI_CHAT_MODEL /
 * AI_EMBED_MODEL); no code changes.
 *
 * Env:
 *   AI_API_KEY      required (OPENAI_API_KEY is accepted as a fallback)
 *   AI_BASE_URL     optional, defaults to OpenAI
 *   AI_CHAT_MODEL   optional, defaults to DEFAULT_CHAT_MODEL
 *   AI_EMBED_MODEL  optional, defaults to DEFAULT_EMBED_MODEL. Must accept a
 *                   `dimensions` parameter: vectors are stored as vector(768).
 */

export const DEFAULT_CHAT_MODEL = 'gpt-5.6-luna';
export const DEFAULT_EMBED_MODEL = 'text-embedding-3-small';

/** A mangled paste (trailing newline, spaces) otherwise fails every request with "invalid header value". */
function clean(value: string | undefined): string | undefined {
  const v = value?.replace(/\s+/g, '');
  return v ? v : undefined;
}

export function aiApiKey(): string | undefined {
  return clean(process.env.AI_API_KEY) ?? clean(process.env.OPENAI_API_KEY);
}

export function chatModel(): string {
  return process.env.AI_CHAT_MODEL?.trim() || DEFAULT_CHAT_MODEL;
}

export function embedModel(): string {
  return process.env.AI_EMBED_MODEL?.trim() || DEFAULT_EMBED_MODEL;
}

let client: OpenAI | null = null;

export function getAIClient(): OpenAI {
  if (!client) {
    const apiKey = aiApiKey();
    if (!apiKey) {
      throw new Error('AI_API_KEY is not set (OPENAI_API_KEY is also accepted).');
    }
    client = new OpenAI({ apiKey, baseURL: process.env.AI_BASE_URL?.trim() || undefined });
  }
  return client;
}

/**
 * GPT-5 / o-series parameters. Other models (and most OpenAI-compatible
 * endpoints) reject them with a 400, so they are only sent where they apply.
 */
const takesReasoningEffort = (model: string) => /^(gpt-5|o\d)/i.test(model);
const takesVerbosity = (model: string) => /^gpt-5/i.test(model);

export interface ChatOptions {
  /** Metrics tag, e.g. 'categorize.cluster'. */
  operation: string;
  messages: ChatCompletionMessageParam[];
  /** Ask for a JSON object back. */
  json?: boolean;
  /** Reasoning effort; dropped for models that don't take it. */
  effort?: 'low' | 'medium';
  /** Answer length; dropped for models that don't take it. */
  verbosity?: 'low' | 'medium' | 'high';
  /** Cap on completion tokens (reasoning tokens count toward it). */
  maxTokens?: number;
  /** Attributed in the spend log line. */
  userId?: string;
}

/**
 * One chat completion against the configured model. Records spend on success
 * and an `external_api_error` line on failure, then rethrows — callers decide
 * whether a failure is fatal.
 */
export async function chat(opts: ChatOptions): Promise<ChatCompletion> {
  const model = chatModel();
  let response: ChatCompletion;
  try {
    response = await getAIClient().chat.completions.create({
      model,
      messages: opts.messages,
      ...(opts.json ? { response_format: { type: 'json_object' as const } } : {}),
      ...(opts.effort && takesReasoningEffort(model) ? { reasoning_effort: opts.effort } : {}),
      ...(opts.verbosity && takesVerbosity(model) ? { verbosity: opts.verbosity } : {}),
      ...(opts.maxTokens ? { max_completion_tokens: opts.maxTokens } : {}),
    });
  } catch (err) {
    recordExternalApiError(opts.operation, err);
    throw err;
  }
  recordLlmSpend(opts.userId ?? 'system', opts.operation, response.usage?.total_tokens);
  return response;
}

/**
 * The same completion, streamed: yields text deltas as they arrive. Spend is
 * recorded from the final usage chunk once the stream ends; a failure
 * (opening or mid-stream) records an `external_api_error` line and rethrows.
 */
export async function* chatStream(opts: Omit<ChatOptions, 'json'>): AsyncGenerator<string, void, undefined> {
  const model = chatModel();
  let totalTokens: number | undefined;
  try {
    const stream = await getAIClient().chat.completions.create({
      model,
      messages: opts.messages,
      stream: true,
      stream_options: { include_usage: true },
      ...(opts.effort && takesReasoningEffort(model) ? { reasoning_effort: opts.effort } : {}),
      ...(opts.verbosity && takesVerbosity(model) ? { verbosity: opts.verbosity } : {}),
      ...(opts.maxTokens ? { max_completion_tokens: opts.maxTokens } : {}),
    });
    for await (const chunk of stream) {
      const text = chunk.choices[0]?.delta?.content;
      if (text) yield text;
      if (chunk.usage) totalTokens = chunk.usage.total_tokens;
    }
  } catch (err) {
    recordExternalApiError(opts.operation, err);
    throw err;
  }
  recordLlmSpend(opts.userId ?? 'system', opts.operation, totalTokens);
}

/** Test-only: forget the memoised client so a test that stubs env vars gets a fresh read. */
export function __resetAIClientForTests(): void {
  client = null;
}
