// Runs a model on the saved page versions and alerts, and checks each answer.
// Use it to test a prompt change or a new model before it goes in models.ts.
//
//   export GEMINI_API_KEY=... GROQ_API_KEY=...
//   node scripts/eval.ts gemini-3.5-flash-lite [--only page-2025,alert-] [--tries 3] [--gap 7] [--out eval/name]
//   node scripts/eval.ts gemini-3.5-flash-lite --recheck   (checks saved answers again, after a change to answer.ts)
//
// The model is an id from models.ts, or "gemini:<model>" or "groq:<model>". Results go in
// eval/<id>/<document>.json, and documents that already have a result are skipped, so a run
// that hits a daily limit can carry on tomorrow.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { checkAnswer } from '../src/llm/answer.ts';
import { DEFAULT_CHAINS } from '../src/llm/models.ts';
import { PROMPT_VERSION, userMessage } from '../src/llm/prompt.ts';
import { modelCaller, ProviderError, type ModelConfig } from '../src/llm/providers.ts';
import { DOCUMENTS } from '../test/support.ts';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    only: { type: 'string' },
    tries: { type: 'string', default: '1' },
    gap: { type: 'string', default: '0' },
    out: { type: 'string' },
    effort: { type: 'string' },
    recheck: { type: 'boolean', default: false },
  },
});

const name = positionals[0];
if (!name) {
  console.error('usage: node scripts/eval.ts <model> [--only prefix,prefix] [--tries n] [--gap seconds] [--out dir]');
  process.exit(2);
}
let config: ModelConfig | undefined = DEFAULT_CHAINS.flat().find((m) => m.id === name);
if (!config && /^(gemini|groq):/.test(name)) {
  const [provider, model] = name.split(/:(.*)/s) as ['gemini' | 'groq', string];
  config = { id: model.replace(/^.*\//, ''), provider, model, dailyCap: Infinity, timeoutMs: 120_000 };
}
if (!config) throw new Error(`unknown model ${name}`);
if (values.effort) config = { ...config, reasoningEffort: values.effort as 'low' | 'medium' | 'high' };

const call = modelCaller(async (provider) => {
  const key = process.env[provider === 'gemini' ? 'GEMINI_API_KEY' : 'GROQ_API_KEY'];
  if (!key) throw new Error(`set ${provider === 'gemini' ? 'GEMINI_API_KEY' : 'GROQ_API_KEY'}`);
  return key;
});

const out = values.out ?? `eval/${config.id}`;
mkdirSync(out, { recursive: true });
const prefixes = values.only?.split(',') ?? [''];
const names = Object.keys(DOCUMENTS).filter((n) => prefixes.some((p) => n.startsWith(p)));
const tries = Number(values.tries);
const gap = Number(values.gap) * 1000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
for (const doc of names) {
  const file = `${out}/${doc}.json`;
  if (existsSync(file)) {
    const old = JSON.parse(readFileSync(file, 'utf8'));
    if (values.recheck) {
      for (const a of old.attempts) {
        if (a.answer) ({ errors: a.errors, warnings: a.warnings } = checkAnswer(DOCUMENTS[doc], a.answer));
      }
      const was = old.passed;
      old.passed = old.attempts.some((a: { answer?: unknown; errors?: string[] }) => a.answer && a.errors?.length === 0);
      writeFileSync(file, JSON.stringify(old, null, 1));
      if (was !== old.passed) console.log(`${old.passed ? 'now passes' : 'NOW FAILS'} ${doc}`);
      if (!old.passed) for (const p of old.attempts.at(-1).errors ?? []) console.log(`     ${p}`);
    }
    old.passed ? passed++ : failed++;
    continue;
  }
  if (values.recheck) continue;
  const document = DOCUMENTS[doc];
  const attempts = [];
  let ok = false;
  for (let attempt = 0; attempt < tries && !ok; attempt++) {
    let waits = 0;
    for (;;) {
      const started = Date.now();
      try {
        const reply = await call(config, userMessage(document));
        const seconds = (Date.now() - started) / 1000;
        let answer: unknown = null;
        let errors: string[];
        let warnings: string[] = [];
        try {
          answer = JSON.parse(reply.text);
          ({ errors, warnings } = checkAnswer(document, answer));
        } catch {
          errors = [`the reply isn't JSON (finish: ${reply.finish})`];
        }
        ok = errors.length === 0;
        attempts.push({ seconds, usage: reply.usage, finish: reply.finish, answer, errors, warnings, text: answer ? undefined : reply.text });
        break;
      } catch (e) {
        if (!(e instanceof ProviderError)) throw e;
        if (e.kind === 'rate-day') {
          console.log(`${doc}: daily limit reached, stopping. ${e.message.slice(0, 200)}`);
          process.exit(1);
        }
        if ((e.kind === 'rate-minute' || e.kind === 'overloaded' || e.kind === 'timeout') && waits++ < 5) {
          console.log(`  ${doc}: ${e.kind}, waiting`);
          await sleep(e.kind === 'rate-minute' ? 61_000 : 20_000);
          continue;
        }
        attempts.push({ seconds: (Date.now() - started) / 1000, error: `${e.kind}: ${e.message.slice(0, 300)}` });
        break;
      }
    }
    if (gap) await sleep(gap);
  }
  ok ? passed++ : failed++;
  writeFileSync(file, JSON.stringify({ document: doc, model: config.id, promptVersion: PROMPT_VERSION, passed: ok, attempts }, null, 1));
  const last = attempts.at(-1) as { errors?: string[]; error?: string; seconds: number };
  const problems = last.error ? [last.error] : (last.errors ?? []);
  console.log(`${ok ? 'pass' : 'FAIL'} ${doc} (${attempts.length} ${attempts.length === 1 ? 'try' : 'tries'}, ${last.seconds.toFixed(1)}s)`);
  for (const p of problems.slice(0, 4)) console.log(`     ${p}`);
}
console.log(`\n${passed} passed, ${failed} failed, prompt ${PROMPT_VERSION}`);
