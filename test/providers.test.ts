import { describe, expect, it } from 'vitest';
import { emptyAnswerFile, interpret } from '../src/llm/chain.ts';
import { DEFAULT_CHAINS } from '../src/llm/models.ts';
import { ANSWER_SCHEMA, SYSTEM_PROMPT, userMessage } from '../src/llm/prompt.ts';
import { classify, type Fetch, type FailureKind, modelCaller, ProviderError, retryAfter } from '../src/llm/providers.ts';
import { USER_AGENT } from '../src/wsdot/alerts.ts';
import { approvedAnswer, DOCUMENTS } from './support.ts';

// The HTTP side of the model calls, against fake Gemini and Groq servers.

const [HYDROGEN] = DEFAULT_CHAINS[0];
const [GPT_OSS] = DEFAULT_CHAINS[1];
const keys = async (provider: string) => `${provider}-test-key`;

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function fakeServer(respond: (sent: Sent) => Response | Error) {
  const sent: Sent[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const s = { url: String(url), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) };
    sent.push(s);
    const r = respond(s);
    if (r instanceof Error) throw r;
    return r;
  }) as Fetch;
  return { sent, fetchFn };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const geminiReply = (text: string) =>
  json({
    candidates: [{ content: { parts: [{ text: 'thinking about it', thought: true }, { text }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 4100, candidatesTokenCount: 700, thoughtsTokenCount: 1200 },
  });

const groqReply = (text: string) =>
  json({
    choices: [{ message: { content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 4000, completion_tokens: 1500, completion_tokens_details: { reasoning_tokens: 800 } },
  });

describe('Gemini', () => {
  it('gets the prompt, the schema and the key in a header', async () => {
    const { sent, fetchFn } = fakeServer(() => geminiReply('{}'));
    await modelCaller(keys, fetchFn)(HYDROGEN, 'the user message');
    const [s] = sent;
    expect(s.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent');
    expect(s.url).not.toContain('key=');
    expect(s.headers['x-goog-api-key']).toBe('gemini-test-key');
    expect(s.headers['User-Agent']).toBe(USER_AGENT);
    expect(s.body).toEqual({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [{ role: 'user', parts: [{ text: 'the user message' }] }],
      generationConfig: { responseMimeType: 'application/json', responseJsonSchema: ANSWER_SCHEMA },
    });
  });

  it('returns the answer without the thinking, plus token counts', async () => {
    const { fetchFn } = fakeServer(() => geminiReply('{"answer": 1}'));
    expect(await modelCaller(keys, fetchFn)(HYDROGEN, 'x')).toEqual({
      text: '{"answer": 1}',
      usage: { input: 4100, output: 700, thinking: 1200 },
      finish: 'STOP',
    });
  });
});

describe('Groq', () => {
  it('gets strict JSON schema mode, low reasoning and room for thinking', async () => {
    const { sent, fetchFn } = fakeServer(() => groqReply('{}'));
    await modelCaller(keys, fetchFn)(GPT_OSS, 'the user message');
    const [s] = sent;
    expect(s.url).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect(s.headers.Authorization).toBe('Bearer groq-test-key');
    expect(s.headers['User-Agent']).toBe(USER_AGENT);
    expect(s.body).toEqual({
      model: 'openai/gpt-oss-120b',
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: 'the user message' },
      ],
      response_format: { type: 'json_schema', json_schema: { name: 'express_lanes', strict: true, schema: ANSWER_SCHEMA } },
      reasoning_effort: 'low',
      max_completion_tokens: 4500,
    });
  });

  it('returns the answer and token counts', async () => {
    const { fetchFn } = fakeServer(() => groqReply('{"answer": 2}'));
    expect(await modelCaller(keys, fetchFn)(GPT_OSS, 'x')).toEqual({
      text: '{"answer": 2}',
      usage: { input: 4000, output: 1500, thinking: 800 },
      finish: 'stop',
    });
  });
});

describe('failures', () => {
  const failure = async (respond: () => Response | Error): Promise<ProviderError> => {
    const { fetchFn } = fakeServer(respond);
    try {
      await modelCaller(keys, fetchFn)(GPT_OSS, 'x');
    } catch (e) {
      return e as ProviderError;
    }
    throw new Error('expected a failure');
  };

  it.each<[string, Response | Error, FailureKind]>([
    ['Gemini out of daily requests', json({ error: { message: 'Quota exceeded for metric: GenerateRequestsPerDayPerProjectPerModel' } }, 429), 'rate-day'],
    ['Groq out of daily tokens', json({ error: { message: 'Rate limit reached on tokens per day (TPD): Limit 200000' } }, 429), 'rate-day'],
    ['Groq per-minute limit', json({ error: { message: 'Rate limit reached on requests per minute (RPM)' } }, 429), 'rate-minute'],
    ['Gemini overloaded', json({ error: { message: 'The model is overloaded. Please try again later.' } }, 503), 'overloaded'],
    ['Anthropic-style overloaded', json({}, 529), 'overloaded'],
    ['a bad key', json({ error: { message: 'Invalid API Key' } }, 401), 'rejected'],
    ['a model that went away', json({ error: { message: 'model not found' } }, 404), 'rejected'],
    ['a strange status', json({}, 418), 'other'],
    ['no reply in time', Object.assign(new Error('timed out'), { name: 'TimeoutError' }), 'timeout'],
    ['a network error', new TypeError('fetch failed'), 'other'],
    ['a reply that isn’t JSON', new Response('<html>gateway</html>', { status: 200 }), 'other'],
  ])('%s', async (_name, response, kind) => {
    const e = await failure(() => response);
    expect(e).toBeInstanceOf(ProviderError);
    expect(e.kind).toBe(kind);
  });

  it('keeps the start of the error body for the email', async () => {
    const e = await failure(() => json({ error: { message: 'Invalid API Key' } }, 401));
    expect(e.message).toBe('HTTP 401: {"error":{"message":"Invalid API Key"}}');
    expect(e.status).toBe(401);
  });

  it('reads how long a per-minute limit asks to wait', async () => {
    const groq =
      'Rate limit reached for model `openai/gpt-oss-120b` on tokens per minute (TPM): Limit 8000, Used 5366, Requested 3461. Please try again in 6.2025s.';
    const e = await failure(() => json({ error: { message: groq } }, 429));
    expect(e.kind).toBe('rate-minute');
    expect(e.retryAfterMs).toBe(6203);
    expect(retryAfter(null, 'Please try again in 1m2.5s')).toBe(62_500);
    expect(retryAfter(null, 'Please retry in 41.2s.')).toBe(41_200);
    expect(retryAfter('7', 'slow down')).toBe(7000);
    expect(retryAfter(null, 'slow down')).toBeNull();
    expect((await failure(() => json({}, 503))).retryAfterMs).toBeNull();
  });

  it('classifies by status and wording', () => {
    expect(classify(429, 'RPD limit')).toBe('rate-day');
    expect(classify(429, 'daily limit')).toBe('rate-day');
    expect(classify(429, 'slow down')).toBe('rate-minute');
    expect(classify(502, '')).toBe('overloaded');
    expect(classify(413, 'too big')).toBe('rejected');
  });
});

describe('a full read through the HTTP code', () => {
  const name = 'page-20261127230800';
  const doc = DOCUMENTS[name];
  const answer = JSON.stringify(approvedAnswer(name));

  it('falls back from overloaded Hydrogen to Flash-Lite, and gets both chains’ answers', async () => {
    const { sent, fetchFn } = fakeServer((s) => {
      if (s.url.includes('gemini-4-hydrogen')) return json({ error: { message: 'overloaded' } }, 503);
      return s.url.includes('googleapis') ? geminiReply(answer) : groqReply(answer);
    });
    let now = Date.UTC(2026, 10, 27, 23, 10);
    const { file, state } = await interpret({
      doc,
      file: emptyAnswerFile('page', 'abc', now),
      state: {},
      chains: DEFAULT_CHAINS,
      call: modelCaller(keys, fetchFn),
      clock: () => (now += 1000),
    });
    expect(sent.map((s) => new URL(s.url).pathname.split('/').pop())).toEqual([
      'gemini-4-hydrogen:generateContent',
      'completions',
      'gemini-3.5-flash-lite:generateContent',
    ]);
    expect(file.done).toBe(true);
    expect(file.results.map((r) => [r.model, r.errors])).toEqual([
      ['gpt-oss-120b', []],
      ['gemini-3.5-flash-lite', []],
    ]);
    expect(file.attempts.map((a) => [a.model, a.outcome])).toEqual([
      ['gemini-4-hydrogen', 'overloaded'],
      ['gpt-oss-120b', 'passed'],
      ['gemini-3.5-flash-lite', 'passed'],
    ]);
    expect(state['gemini-4-hydrogen'].lastError).toMatch(/^overloaded: HTTP 503/);
    // Each model got the same user message, built from the page
    const user = userMessage(doc);
    expect((sent[1].body.messages as { content: string }[])[1].content).toBe(user);
    expect((sent[2].body.contents as { parts: { text: string }[] }[])[0].parts[0].text).toBe(user);
  });
});
