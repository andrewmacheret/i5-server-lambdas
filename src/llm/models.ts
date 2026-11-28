import type { ModelConfig } from './providers.ts';

// Which models read new pages and alerts. Each chain is one provider, tried in order until one
// model gives an answer that passes the checks. Two chains from different providers means two
// independent answers, and an outage or price change at one provider doesn't stop the other.
//
// A model only goes on this list after it passes scripts/eval.ts on the saved pages.
// To change the list without a deploy, put the same shape in config/models.json in the bucket.

export const DEFAULT_CHAINS: ModelConfig[][] = [
  [
    { id: 'gemini-4-hydrogen', provider: 'gemini', model: 'gemini-4-hydrogen', dailyCap: 10, timeoutMs: 60_000 },
    { id: 'gemini-3.5-flash-lite', provider: 'gemini', model: 'gemini-3.5-flash-lite', dailyCap: 50, timeoutMs: 30_000 },
  ],
  [
    {
      id: 'gpt-oss-120b',
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      dailyCap: 30,
      timeoutMs: 30_000,
      reasoningEffort: 'low',
      maxTokens: 4500,
    },
    {
      id: 'gpt-oss-20b',
      provider: 'groq',
      model: 'openai/gpt-oss-20b',
      dailyCap: 30,
      timeoutMs: 30_000,
      reasoningEffort: 'low',
      maxTokens: 4500,
    },
  ],
];

/** Answers per model for one page version or alert, counting ones that fail the checks */
export const TRIES_PER_MODEL = 3;
/** Model calls in one run of the Interpret Lambda */
export const CALLS_PER_RUN = 4;
/** Time spent waiting on models in one run, kept under the Lambda's 5 minute timeout */
export const TIME_PER_RUN = 3 * 60_000;
