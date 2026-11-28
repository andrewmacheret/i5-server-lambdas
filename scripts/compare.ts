// Compares two sets of answers by the timelines they give, from each document's fetch time on.
//
//   node scripts/compare.ts eval/gemini-3.5-flash-lite eval/gpt-oss-120b
//   node scripts/compare.ts test/pages/answers eval/gpt-oss-120b
//
// A folder holds <document>.json files, either eval results or plain answers.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import * as Format from '../src/core/format.ts';
import { TITLES } from '../src/core/models.ts';
import type { Answer } from '../src/llm/answer.ts';
import { differences, type ReadDocument, resolve } from '../src/timeline/resolve.ts';
import { DOCUMENTS } from '../test/support.ts';

const [a, b] = process.argv.slice(2);
if (!a || !b) {
  console.error('usage: node scripts/compare.ts <folder> <folder>');
  process.exit(2);
}

function answerIn(folder: string, name: string): Answer | null {
  const file = `${folder}/${name}.json`;
  if (!existsSync(file)) return null;
  const data = JSON.parse(readFileSync(file, 'utf8'));
  if ('attempts' in data) {
    const ok = data.attempts.find((x: { errors?: string[]; answer?: Answer }) => x.answer && x.errors?.length === 0);
    return ok?.answer ?? null;
  }
  return data as Answer;
}

const at = (ms: number) => `${Format.shortDate(ms)} ${Format.clock(ms)}`;

let same = 0;
let different = 0;
const names = readdirSync(a)
  .filter((f) => f.endsWith('.json'))
  .map((f) => f.slice(0, -5))
  .filter((n) => n in DOCUMENTS)
  .sort();
for (const name of names) {
  const x = answerIn(a, name);
  const y = answerIn(b, name);
  if (!x || !y) {
    console.log(`${name}: ${!x ? a : b} has no passing answer`);
    continue;
  }
  const doc = DOCUMENTS[name];
  const read = (answer: Answer): ReadDocument => ({
    kind: doc.kind,
    hash: name,
    firstSeen: doc.fetchedAt,
    link: null,
    text: doc.text,
    status: 'answered',
    answers: [{ model: 'x', answer }],
  });
  const timelineOf = (answer: Answer) =>
    doc.kind === 'page'
      ? resolve({ now: doc.fetchedAt, page: read(answer), alerts: [] })
      : resolve({ now: doc.fetchedAt, page: null, alerts: [read(answer)] });
  const diffs = differences(timelineOf(x).segments, timelineOf(y).segments).filter((d) => d.end > doc.fetchedAt);
  if (!diffs.length) {
    same++;
    continue;
  }
  different++;
  console.log(`${name}: ${diffs.length} differences`);
  for (const d of diffs.slice(0, 6)) {
    console.log(`  ${at(d.start)} to ${at(d.end)}: ${TITLES[d.a]} vs ${TITLES[d.b]}`);
  }
}
console.log(`\n${same} same, ${different} different`);
