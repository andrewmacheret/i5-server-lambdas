// Prints a saved document's numbered text and the answers in one or more folders, for review.
//
//   node scripts/show.ts page-20221112215623 eval/gemini-3.5-flash-lite eval/gpt-oss-120b

import { existsSync, readFileSync } from 'node:fs';
import type { Answer } from '../src/llm/answer.ts';
import { seattleDateTime, userMessage } from '../src/llm/prompt.ts';
import { DOCUMENTS } from '../test/support.ts';

const [name, ...folders] = process.argv.slice(2);
const doc = DOCUMENTS[name];
if (!doc) throw new Error(`no document ${name}`);
console.log(`${name}, fetched ${seattleDateTime(doc.fetchedAt)}`);
console.log(userMessage(doc).split('<text>\n')[1].replace('\n</text>\n', ''));

for (const folder of folders) {
  const file = `${folder}/${name}.json`;
  if (!existsSync(file)) {
    console.log(`\n== ${folder}: none`);
    continue;
  }
  const data = JSON.parse(readFileSync(file, 'utf8'));
  const answers: { answer: Answer | null; errors?: string[] }[] = 'attempts' in data ? data.attempts : [{ answer: data }];
  answers.forEach((x, i) => {
    console.log(`\n== ${folder}${answers.length > 1 ? ` try ${i + 1}` : ''}${x.errors?.length ? ` FAILED: ${x.errors.join('; ')}` : ''}`);
    const a = x.answer;
    if (!a) return;
    if (a.schedule) {
      for (const part of ['weekday', 'weekend'] as const) {
        console.log(`  ${part}: ${a.schedule[part].map((w) => `${w.direction[0].toUpperCase()} ${w.start}-${w.end}`).join(', ')}`);
      }
    } else console.log('  schedule: none');
    for (const c of a.changes) {
      console.log(`  ${c.kind} "${c.title}" ${c.start_certainty}/${c.end_certainty} lines ${c.lines.join(',')}${c.note ? ` | ${c.note}` : ''}`);
      for (const [s, e] of c.spans) console.log(`      ${s ?? '-'} to ${e ?? '-'}`);
    }
    console.log(`  ignored ${a.ignored.join(',')}${a.problems.length ? ` | problems: ${a.problems.join(' / ')}` : ''}`);
  });
}
