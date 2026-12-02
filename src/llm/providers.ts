import { USER_AGENT } from '../wsdot/alerts.ts';
import { ANSWER_SCHEMA, SYSTEM_PROMPT } from './prompt.ts';

// The HTTP calls to each LLM provider. Both return the model's JSON text, or throw a
// ProviderError that says whether to wait, move on, or give up.

export type ProviderName = 'gemini' | 'groq';

export interface ModelConfig {
  /** A stable name for logs and model-state.json, like "gemini-3.5-flash-lite" */
  id: string;
  provider: ProviderName;
  /** The provider's model name */
  model: string;
  /** Calls a day, kept under the free tier's limit */
  dailyCap: number;
  timeoutMs: number;
  /** Groq only: how hard gpt-oss thinks. Its thinking counts toward the reply cap. */
  reasoningEffort?: 'low' | 'medium' | 'high';
  maxTokens?: number;
}

export interface Usage {
  input: number | null;
  output: number | null;
  thinking: number | null;
}

export interface ModelReply {
  text: string;
  usage: Usage;
  finish: string | null;
}

export type FailureKind =
  /** The provider is busy (503, 500, 529). Try another model. */
  | 'overloaded'
  /** A per-minute limit. Skip this model for this run. */
  | 'rate-minute'
  /** A per-day limit. Skip this model until tomorrow. */
  | 'rate-day'
  | 'timeout'
  /** The request or key is wrong. Retrying won't help. */
  | 'rejected'
  | 'other';

export class ProviderError extends Error {
  readonly kind: FailureKind;
  readonly status: number | null;
  /** How long the provider asked us to wait, if it said */
  readonly retryAfterMs: number | null;

  constructor(kind: FailureKind, message: string, status: number | null = null, retryAfterMs: number | null = null) {
    super(message);
    this.kind = kind;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export type Fetch = typeof fetch;

export type CallModel = (config: ModelConfig, user: string) => Promise<ModelReply>;

/** Keys come from SSM in Lambda and from the environment locally */
export type KeyLookup = (provider: ProviderName) => Promise<string>;

export function classify(status: number, body: string): FailureKind {
  if (status === 429) return /per ?day|perday|daily|RPD|TPD/i.test(body) ? 'rate-day' : 'rate-minute';
  if (status === 503 || status === 500 || status === 502 || status === 504 || status === 529) return 'overloaded';
  if (status === 400 || status === 401 || status === 403 || status === 404 || status === 413) return 'rejected';
  return 'other';
}

/** The wait a 429 asks for, from wording like Groq's "try again in 6.2s" or a Retry-After header */
export function retryAfter(header: string | null, body: string): number | null {
  const m = /(?:try again|retry) in (?:(\d+)m)?(\d+(?:\.\d+)?)s/i.exec(body);
  if (m) return Math.ceil((Number(m[1] ?? 0) * 60 + Number(m[2])) * 1000);
  const seconds = Number(header);
  return header && Number.isFinite(seconds) ? seconds * 1000 : null;
}

async function post(fetchFn: Fetch, url: string, headers: Record<string, string>, body: unknown, timeoutMs: number) {
  let res: Response;
  try {
    res = await fetchFn(url, {
      method: 'POST',
      // Groq's firewall turns away requests without a user agent it recognizes
      headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT, ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const name = (e as { name?: string }).name;
    if (name === 'TimeoutError' || name === 'AbortError') throw new ProviderError('timeout', `no reply in ${timeoutMs / 1000}s`);
    throw new ProviderError('other', e instanceof Error ? e.message : String(e));
  }
  const text = await res.text();
  if (!res.ok) {
    const wait = res.status === 429 ? retryAfter(res.headers.get('retry-after'), text) : null;
    throw new ProviderError(classify(res.status, text), `HTTP ${res.status}: ${text.slice(0, 500)}`, res.status, wait);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ProviderError('other', `the reply wasn't JSON: ${text.slice(0, 200)}`, res.status);
  }
}

async function callGemini(fetchFn: Fetch, key: string, config: ModelConfig, user: string): Promise<ModelReply> {
  const r = await post(
    fetchFn,
    `https://generativelanguage.googleapis.com/v1beta/models/${config.model}:generateContent`,
    { 'x-goog-api-key': key },
    {
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
      generationConfig: { responseMimeType: 'application/json', responseJsonSchema: ANSWER_SCHEMA },
    },
    config.timeoutMs,
  );
  const candidate = r.candidates?.[0] ?? {};
  const parts: { text?: string; thought?: boolean }[] = candidate.content?.parts ?? [];
  const u = r.usageMetadata ?? {};
  return {
    text: parts.filter((p) => !p.thought).map((p) => p.text ?? '').join(''),
    usage: { input: u.promptTokenCount ?? null, output: u.candidatesTokenCount ?? null, thinking: u.thoughtsTokenCount ?? null },
    finish: candidate.finishReason ?? null,
  };
}

async function callGroq(fetchFn: Fetch, key: string, config: ModelConfig, user: string): Promise<ModelReply> {
  const r = await post(
    fetchFn,
    'https://api.groq.com/openai/v1/chat/completions',
    { Authorization: `Bearer ${key}` },
    {
      model: config.model,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: user },
      ],
      response_format: { type: 'json_schema', json_schema: { name: 'express_lanes', strict: true, schema: ANSWER_SCHEMA } },
      reasoning_effort: config.reasoningEffort ?? 'low',
      // A reply cut off by this cap fails strict mode, so leave room for the thinking
      max_completion_tokens: config.maxTokens ?? 4500,
    },
    config.timeoutMs,
  );
  const choice = r.choices?.[0] ?? {};
  const u = r.usage ?? {};
  return {
    text: choice.message?.content ?? '',
    usage: { input: u.prompt_tokens ?? null, output: u.completion_tokens ?? null, thinking: u.completion_tokens_details?.reasoning_tokens ?? null },
    finish: choice.finish_reason ?? null,
  };
}

export function modelCaller(keys: KeyLookup, fetchFn: Fetch = fetch): CallModel {
  return async (config, user) => {
    const key = await keys(config.provider);
    return config.provider === 'gemini' ? callGemini(fetchFn, key, config, user) : callGroq(fetchFn, key, config, user);
  };
}
