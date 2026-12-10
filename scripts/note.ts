// Notes for the models in config/notes.json, for when WSDOT's text is wrong or the models read it
// differently. Every model gets the notes in use ahead of the text it reads. Saving reads the page
// and alerts up now again, and the refresh does the same when a note expires.
//
//   npm run note -- list
//   npm run note -- add "WSDOT wrote Thursday, Dec. 25, but means Friday, Dec. 25" --until 2026-12-26
//   npm run note -- rm 1
//
// --until is the last Seattle day the note is used. It uses the AWS credentials in AWS_PROFILE
// or the default profile.

import * as Seattle from '../src/core/seattle.ts';
import { type Note, notesInUse } from '../src/llm/notes.ts';
import type { ActiveState } from '../src/lambda/state.ts';
import { getJson, KEYS, putJson, S3Store } from '../src/lambda/store.ts';

const store = new S3Store(process.env.STATE_BUCKET ?? 'andrewmacheret-i5');
const [command = 'list', ...args] = process.argv.slice(2);
const now = Date.now();
const today = Seattle.day(now);

const usage = () => {
  console.error('Usage: npm run note -- list | add "<text>" [--until YYYY-MM-DD] | rm <number>');
  process.exit(1);
};

function print(notes: Note[]) {
  if (!notes.length) console.log('No notes.');
  notes.forEach((n, i) => {
    const until = n.until === null ? 'until removed' : `through ${n.until}${n.until < today ? ' (expired)' : ''}`;
    console.log(`${i + 1}. ${n.text}\n   ${until}, added ${Seattle.day(n.added)}`);
  });
}

/** Has Interpret read the page and alerts up now again, by writing their document.json */
async function rereadActive() {
  const active = await getJson<ActiveState>(store, KEYS.active);
  const docs = [...(active?.page ? [{ kind: 'page' as const, hash: active.page.hash }] : []), ...(active?.alerts ?? []).map((a) => ({ kind: 'alert' as const, hash: a.hash }))];
  for (const d of docs) {
    const doc = await store.get(KEYS.document(d.kind, d.hash));
    if (doc !== null) await store.put(KEYS.document(d.kind, d.hash), doc, 'application/json');
  }
  console.log(`Reading ${docs.length} ${docs.length === 1 ? 'document' : 'documents'} again. The log shows the result in a few minutes.`);
}

const saved = (await getJson<Note[]>(store, KEYS.notes)) ?? [];
// Expired notes go when the list is next saved
const notes = saved.filter((n) => notesInUse([n], now).length);

if (command === 'list') {
  print(saved);
} else if (command === 'add') {
  const i = args.indexOf('--until');
  const until = i === -1 ? null : args[i + 1];
  const text = args.filter((_, j) => i === -1 || (j !== i && j !== i + 1)).join(' ').trim();
  if (!text) usage();
  if (until !== null && (!/^\d{4}-\d{2}-\d{2}$/.test(until ?? '') || until < today)) {
    console.error(`--until must be a day from ${today} on, like ${today}`);
    process.exit(1);
  }
  notes.push({ text, until, added: now });
  await putJson(store, KEYS.notes, notes);
  print(notes);
  await rereadActive();
} else if (command === 'rm') {
  const n = Number(args[0]);
  if (!Number.isInteger(n) || n < 1 || n > saved.length) usage();
  const removed = saved[n - 1];
  await putJson(store, KEYS.notes, notes.filter((x) => x !== removed));
  console.log(`Removed: ${removed.text}`);
  if (notesInUse([removed], now).length) await rereadActive();
} else usage();
