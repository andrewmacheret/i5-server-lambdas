import * as Seattle from '../core/seattle.ts';
import type { AnswerFile, Attempt, ModelHealth, ModelResult, ModelState } from '../lambda/state.ts';
import { checkAnswer, type Document } from './answer.ts';
import { CALLS_PER_RUN, TIME_PER_RUN, TRIES_PER_MODEL } from './models.ts';
import { PROMPT_VERSION, userMessage } from './prompt.ts';
import { type CallModel, type ModelConfig, ProviderError } from './providers.ts';

// Gets each chain's answer for one page version or alert. Each run makes a few calls and saves
// what it got. The scheduled refresh starts another run later if a chain still needs an answer.

const MINUTE = 60_000;
/** First wait after a model is overloaded. Doubles each time, up to a day. */
const COOLDOWN = 30 * MINUTE;
const MAX_COOLDOWN = 24 * 60 * MINUTE;
/** Longest wait for a per-minute limit before skipping the model for the run */
const MAX_WAIT = 20_000;

export interface InterpretInput {
  doc: Document;
  file: AnswerFile;
  state: ModelState;
  chains: ModelConfig[][];
  call: CallModel;
  clock: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

const healthOf = (state: ModelState, id: string, today: string): ModelHealth => {
  const h = state[id] ?? { day: today, calls: 0, coolUntil: null, failures: 0, lastError: null };
  if (h.day !== today) Object.assign(h, { day: today, calls: 0 });
  state[id] = h;
  return h;
};

export const triesFor = (file: AnswerFile, model: string) => file.results.filter((r) => r.model === model).length +
  file.attempts.filter((a) => a.model === model && (a.outcome === 'rejected' || a.outcome === 'other')).length;

const passedIn = (file: AnswerFile, chain: number) => file.results.some((r) => r.chain === chain && r.errors.length === 0 && r.answer !== null);

/** A chain is used up when every model in it has had all its tries on this document */
export const chainUsedUp = (file: AnswerFile, chain: ModelConfig[]) => chain.every((m) => triesFor(file, m.id) >= TRIES_PER_MODEL);

export function isDone(file: AnswerFile, chains: ModelConfig[][]): boolean {
  return chains.every((chain, i) => passedIn(file, i) || chainUsedUp(file, chain));
}

/** Midnight in Seattle after `now`, when daily limits reset (Gemini's reset at Pacific midnight) */
const nextMidnight = (now: number) => Seattle.startOfDay(Seattle.addDays(Seattle.day(now), 1));

export async function interpret(input: InterpretInput): Promise<{ file: AnswerFile; state: ModelState }> {
  const { doc, chains, call, clock, sleep = realSleep } = input;
  const file: AnswerFile = structuredClone(input.file);
  const state: ModelState = structuredClone(input.state);
  const started = clock();
  const deadline = started + TIME_PER_RUN;
  const perChain = Math.max(1, Math.floor(CALLS_PER_RUN / Math.max(1, chains.length)));
  const user = userMessage(doc, file.notes ?? []);

  const runChain = async (chain: ModelConfig[], index: number) => {
    const skipped = new Set<string>();
    const waited = new Set<string>();
    let calls = 0;
    while (!passedIn(file, index) && calls < perChain && clock() < deadline) {
      const now = clock();
      const today = Seattle.day(now);
      const model = chain.find((m) => {
        if (skipped.has(m.id) || triesFor(file, m.id) >= TRIES_PER_MODEL) return false;
        const h = healthOf(state, m.id, today);
        return h.calls < m.dailyCap && (h.coolUntil === null || h.coolUntil <= now);
      });
      if (!model) break;
      const health = healthOf(state, model.id, today);
      health.calls++;
      calls++;
      const at = clock();
      const attempt = (outcome: Attempt['outcome'], detail: string) =>
        file.attempts.push({ model: model.id, chain: index, at, outcome, detail: detail.slice(0, 500) });
      try {
        const reply = await call({ ...model, timeoutMs: Math.min(model.timeoutMs, Math.max(1000, deadline - at)) }, user);
        health.failures = 0;
        health.coolUntil = null;
        let answer = null;
        let errors: string[];
        let warnings: string[] = [];
        try {
          answer = JSON.parse(reply.text);
          ({ errors, warnings } = checkAnswer(doc, answer));
        } catch {
          errors = [`the reply isn't JSON (finish reason: ${reply.finish ?? 'none'})`];
        }
        const result: ModelResult = {
          model: model.id,
          chain: index,
          promptVersion: PROMPT_VERSION,
          answer,
          errors,
          warnings,
          at,
          seconds: (clock() - at) / 1000,
          usage: reply.usage,
        };
        file.results.push(result);
        attempt(errors.length ? 'failed checks' : 'passed', errors.slice(0, 3).join('; '));
      } catch (e) {
        if (!(e instanceof ProviderError)) throw e;
        // Groq's free tier fits about one call a minute, and asks for a few seconds' wait.
        // Wait once and call again, without counting the call it turned away.
        const wait = e.kind === 'rate-minute' && e.retryAfterMs !== null ? e.retryAfterMs + 500 : null;
        if (wait !== null && wait <= MAX_WAIT && !waited.has(model.id) && clock() + wait < deadline) {
          waited.add(model.id);
          health.calls--;
          calls--;
          await sleep(wait);
          continue;
        }
        attempt(e.kind, e.message);
        health.lastError = `${e.kind}: ${e.message.slice(0, 200)}`;
        if (e.kind === 'overloaded' || e.kind === 'timeout') {
          health.coolUntil = clock() + Math.min(MAX_COOLDOWN, COOLDOWN * 2 ** health.failures);
          health.failures++;
        } else if (e.kind === 'rate-day') {
          health.coolUntil = nextMidnight(clock());
        } else if (e.kind === 'rate-minute') {
          skipped.add(model.id);
        }
        // Rejected and other failures count as a try, so a broken model can't be called forever
      }
    }
  };

  await Promise.all(chains.map((chain, i) => runChain(chain, i)));
  file.updatedAt = clock();
  file.done = isDone(file, chains);
  return { file, state };
}

export const emptyAnswerFile = (kind: 'page' | 'alert', hash: string, now: number): AnswerFile => ({
  kind,
  hash,
  updatedAt: now,
  done: false,
  results: [],
  attempts: [],
});
