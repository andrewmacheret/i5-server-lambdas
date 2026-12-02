import { describe, expect, it } from 'vitest';
import * as Seattle from '../src/core/seattle.ts';
import type { Answer, Document } from '../src/llm/answer.ts';
import { emptyAnswerFile, interpret, isDone, triesFor } from '../src/llm/chain.ts';
import { CALLS_PER_RUN, DEFAULT_CHAINS, TIME_PER_RUN, TRIES_PER_MODEL } from '../src/llm/models.ts';
import { PROMPT_VERSION } from '../src/llm/prompt.ts';
import { type CallModel, type FailureKind, type ModelConfig, ProviderError } from '../src/llm/providers.ts';
import type { AnswerFile, ModelState } from '../src/lambda/state.ts';

const FETCHED = Date.UTC(2026, 10, 27, 23, 0);
const DOC: Document = {
  kind: 'alert',
  text: 'The I-5 express lanes will close at 9 p.m. on Monday, Nov. 30.',
  fetchedAt: FETCHED,
  alert: { id: 1, category: 'Construction', start: null, end: null, link: null },
};
const GOOD: Answer = {
  schedule: null,
  changes: [
    {
      kind: 'closed',
      title: 'Closing early at 9 p.m.',
      spans: [['2026-11-30T21:00', '2026-12-01T05:00']],
      start_certainty: 'exact',
      end_certainty: 'exact',
      lines: [1],
      note: '',
    },
  ],
  ignored: [],
  problems: [],
};
/** Leaves out line 1, so it fails the checks */
const BAD: Answer = { schedule: null, changes: [], ignored: [], problems: [] };

type Behavior = 'good' | 'bad' | 'not json' | FailureKind | { delay: number; then: Behavior } | { wait: number };

/** A fake LLM that answers from a script per model, and a clock that moves with each call */
function fake(script: Record<string, Behavior[]>, callMs = 5000) {
  let now = FETCHED + 60_000;
  const calls: string[] = [];
  const call: CallModel = async (config) => {
    calls.push(config.id);
    // Let the other chain start its call at the same moment, like real network calls
    await null;
    let b: Behavior = script[config.id]?.shift() ?? 'good';
    now += callMs;
    while (typeof b === 'object') {
      if ('wait' in b) throw new ProviderError('rate-minute', `HTTP 429: try again in ${b.wait / 1000}s`, 429, b.wait);
      now += b.delay;
      b = b.then;
    }
    if (b === 'good' || b === 'bad') {
      return { text: JSON.stringify(b === 'good' ? GOOD : BAD), usage: { input: 3000, output: 300, thinking: null }, finish: 'STOP' };
    }
    if (b === 'not json') return { text: '{"schedule": nul', usage: { input: 3000, output: 9, thinking: null }, finish: 'MAX_TOKENS' };
    throw new ProviderError(b, `HTTP fake: ${b}${b === 'rate-day' ? ' per day' : ''}`);
  };
  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
    now += ms;
  };
  return { call, calls, sleeps, sleep, clock: () => now, advance: (ms: number) => (now += ms) };
}

const run = (f: ReturnType<typeof fake>, file?: AnswerFile, state: ModelState = {}, chains: ModelConfig[][] = DEFAULT_CHAINS) =>
  interpret({ doc: DOC, file: file ?? emptyAnswerFile('alert', 'abc', FETCHED), state, chains, call: f.call, clock: f.clock, sleep: f.sleep });

const [HYDROGEN, LITE] = DEFAULT_CHAINS[0].map((m) => m.id);
const [BIG, SMALL] = DEFAULT_CHAINS[1].map((m) => m.id);

describe('interpret', () => {
  it('asks the first model of each chain and stops when both pass', async () => {
    const f = fake({});
    const { file, state } = await run(f);
    expect(f.calls.sort()).toEqual([BIG, HYDROGEN].sort());
    expect(file.done).toBe(true);
    expect(file.results.map((r) => [r.model, r.errors])).toEqual(
      expect.arrayContaining([
        [HYDROGEN, []],
        [BIG, []],
      ]),
    );
    expect(file.results.every((r) => r.promptVersion === PROMPT_VERSION)).toBe(true);
    expect(state[HYDROGEN].calls).toBe(1);
    expect(file.attempts.map((a) => a.outcome)).toEqual(['passed', 'passed']);
  });

  it('moves to the next model right away when one is overloaded, and cools it down', async () => {
    const f = fake({ [HYDROGEN]: ['overloaded'] });
    const { file, state } = await run(f);
    expect(f.calls.filter((c) => DEFAULT_CHAINS[0].some((m) => m.id === c))).toEqual([HYDROGEN, LITE]);
    expect(file.results.find((r) => r.chain === 0)?.model).toBe(LITE);
    expect(state[HYDROGEN].coolUntil).toBeGreaterThan(f.clock());
    expect(state[HYDROGEN].coolUntil! - f.clock()).toBeLessThanOrEqual(30 * 60_000);
    expect(state[HYDROGEN].failures).toBe(1);
    expect(file.done).toBe(true);
  });

  it('doubles the cooldown for each overload in a row, up to a day, and resets after a success', async () => {
    const chains = [DEFAULT_CHAINS[0]];
    let state: ModelState = {};
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      const f = fake({ [HYDROGEN]: ['overloaded'] });
      f.advance(i * 2 * 24 * 60 * 60_000);
      ({ state } = await run(f, undefined, state, chains));
      waits.push(Math.round((state[HYDROGEN].coolUntil! - f.clock()) / 60_000));
    }
    expect(waits).toEqual([30, 60, 120, 240, 480, 960, 1440, 1440]);
    const f = fake({});
    f.advance(30 * 24 * 60 * 60_000);
    ({ state } = await run(f, undefined, state, chains));
    expect(state[HYDROGEN]).toMatchObject({ failures: 0, coolUntil: null });
  });

  it('skips a model that is cooling down', async () => {
    const f = fake({});
    const state: ModelState = { [HYDROGEN]: { day: Seattle.day(f.clock()), calls: 0, coolUntil: f.clock() + 60_000, failures: 1, lastError: null } };
    const { file } = await run(f, undefined, state);
    expect(f.calls).not.toContain(HYDROGEN);
    expect(file.results.find((r) => r.chain === 0)?.model).toBe(LITE);
  });

  it('treats a timeout like an overload', async () => {
    const f = fake({ [BIG]: ['timeout'] });
    const { file, state } = await run(f);
    expect(state[BIG].coolUntil).not.toBeNull();
    expect(file.results.find((r) => r.chain === 1)?.model).toBe(SMALL);
  });

  it('stops using a model until Seattle midnight after a daily limit', async () => {
    const f = fake({ [HYDROGEN]: ['rate-day'] });
    const { state } = await run(f);
    const midnight = Seattle.startOfDay(Seattle.addDays(Seattle.day(f.clock()), 1));
    expect(state[HYDROGEN].coolUntil).toBe(midnight);
    expect(state[HYDROGEN].failures).toBe(0);
  });

  it('skips a model for the rest of the run after a per-minute limit, without a cooldown', async () => {
    const f = fake({ [HYDROGEN]: ['rate-minute'] });
    const { file, state } = await run(f);
    expect(state[HYDROGEN].coolUntil).toBeNull();
    expect(file.results.find((r) => r.chain === 0)?.model).toBe(LITE);
    expect(triesFor(file, HYDROGEN)).toBe(0);
  });

  it('waits out a short per-minute limit and calls the same model again, without counting the refused call', async () => {
    const f = fake({ [BIG]: ['bad', { wait: 6200 }, 'good'] });
    const { file, state } = await run(f);
    expect(f.calls.filter((c) => c === BIG)).toHaveLength(3);
    expect(f.calls).not.toContain(SMALL);
    expect(f.sleeps).toEqual([6700]);
    expect(file.results.filter((r) => r.chain === 1).map((r) => [r.model, r.errors.length > 0])).toEqual([
      [BIG, true],
      [BIG, false],
    ]);
    expect(file.attempts.filter((a) => a.chain === 1).map((a) => a.outcome)).toEqual(['failed checks', 'passed']);
    expect(state[BIG].calls).toBe(2);
    expect(file.done).toBe(true);
  });

  it('waits for a per-minute limit only once per model per run, and not for long', async () => {
    for (const script of [[{ wait: 5000 }, { wait: 5000 }], [{ wait: 60_000 }]] as Behavior[][]) {
      const f = fake({ [BIG]: script });
      const { file } = await run(f);
      expect(f.sleeps.length).toBeLessThanOrEqual(1);
      expect(file.attempts.filter((a) => a.chain === 1).map((a) => [a.model, a.outcome])).toEqual([
        [BIG, 'rate-minute'],
        [SMALL, 'passed'],
      ]);
    }
  });

  it('retries a model whose answer fails the checks, then moves on after 3 tries', async () => {
    const f = fake({ [HYDROGEN]: ['bad', 'not json', 'bad'], [LITE]: ['good'] });
    const chains = [DEFAULT_CHAINS[0]];
    let { file, state } = await run(f, undefined, {}, chains);
    for (let i = 0; i < 5 && !file.done; i++) ({ file, state } = await run(f, file, state, chains));
    expect(file.results.map((r) => [r.model, r.errors.length > 0])).toEqual([
      [HYDROGEN, true],
      [HYDROGEN, true],
      [HYDROGEN, true],
      [LITE, false],
    ]);
    expect(file.results[1].errors[0]).toMatch(/isn't JSON.*MAX_TOKENS/);
    expect(file.results[1].answer).toBeNull();
    expect(file.attempts.map((a) => a.outcome)).toEqual(['failed checks', 'failed checks', 'failed checks', 'passed']);
  });

  it('counts a rejected request as a try, so a broken model is not called forever', async () => {
    const f = fake({ [HYDROGEN]: ['rejected', 'rejected', 'rejected'], [LITE]: ['rejected', 'rejected', 'rejected'] });
    const chains = [DEFAULT_CHAINS[0]];
    let { file, state } = await run(f, undefined, {}, chains);
    for (let i = 0; i < 5 && !file.done; i++) ({ file, state } = await run(f, file, state, chains));
    expect(file.done).toBe(true);
    expect(f.calls).toHaveLength(2 * TRIES_PER_MODEL);
    expect(file.results).toHaveLength(0);
  });

  it('is done once every model in a chain has used its tries, even with no answer', async () => {
    const f = fake({ [HYDROGEN]: Array(3).fill('bad'), [LITE]: Array(3).fill('bad') });
    const chains = [DEFAULT_CHAINS[0]];
    let { file, state } = await run(f, undefined, {}, chains);
    let runs = 1;
    while (!file.done && runs < 10) {
      ({ file, state } = await run(f, file, state, chains));
      runs++;
    }
    expect(file.done).toBe(true);
    expect(file.results).toHaveLength(6);
    expect(runs).toBe(Math.ceil(6 / CALLS_PER_RUN));
  });

  it("isn't done while a chain's models are only cooling down", async () => {
    const f = fake({ [BIG]: ['overloaded'], [SMALL]: ['overloaded'] });
    const { file } = await run(f);
    expect(file.done).toBe(false);
    expect(isDone(file, DEFAULT_CHAINS)).toBe(false);
  });

  it('keeps to the daily cap', async () => {
    const f = fake({});
    const day = Seattle.day(f.clock());
    const capped = DEFAULT_CHAINS[0][0];
    const state: ModelState = { [capped.id]: { day, calls: capped.dailyCap, coolUntil: null, failures: 0, lastError: null } };
    await run(f, undefined, state);
    expect(f.calls).not.toContain(capped.id);
  });

  it('resets the daily count on a new Seattle day', async () => {
    const f = fake({});
    const capped = DEFAULT_CHAINS[0][0];
    const state: ModelState = { [capped.id]: { day: '2020-01-01', calls: capped.dailyCap, coolUntil: null, failures: 0, lastError: null } };
    const { state: after } = await run(f, undefined, state);
    expect(f.calls).toContain(capped.id);
    expect(after[capped.id]).toMatchObject({ day: Seattle.day(f.clock()), calls: 1 });
  });

  it('stops a run at the time limit', async () => {
    const slow = { delay: TIME_PER_RUN, then: 'bad' as Behavior };
    const f = fake({ [HYDROGEN]: [slow, slow], [BIG]: [slow, slow] });
    const { file } = await run(f);
    // Both chains start at once, and neither starts a second call after the deadline
    expect(f.calls).toHaveLength(2);
    expect(file.done).toBe(false);
  });

  it('gives each chain a share of the calls per run', async () => {
    const f = fake({ [HYDROGEN]: Array(9).fill('bad'), [LITE]: Array(9).fill('bad'), [BIG]: ['good'] });
    await run(f);
    expect(f.calls.filter((c) => c === HYDROGEN || c === LITE)).toHaveLength(CALLS_PER_RUN / 2);
    expect(f.calls.filter((c) => c === BIG)).toHaveLength(1);
  });

  it("doesn't change the answer file or state it was given", async () => {
    const f = fake({});
    const file = emptyAnswerFile('alert', 'abc', FETCHED);
    const state: ModelState = {};
    await run(f, file, state);
    expect(file.results).toHaveLength(0);
    expect(state).toEqual({});
  });

  it('passes the shorter of the model timeout and the time left to the provider', async () => {
    const seen: number[] = [];
    let now = FETCHED;
    const call: CallModel = async (config) => {
      seen.push(config.timeoutMs);
      now += TIME_PER_RUN - 10_000;
      return { text: JSON.stringify(BAD), usage: { input: 1, output: 1, thinking: null }, finish: 'STOP' };
    };
    await interpret({ doc: DOC, file: emptyAnswerFile('alert', 'x', FETCHED), state: {}, chains: [DEFAULT_CHAINS[0]], call, clock: () => now });
    expect(seen[0]).toBe(DEFAULT_CHAINS[0][0].timeoutMs);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(10_000);
  });
});
