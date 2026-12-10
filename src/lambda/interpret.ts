import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import type { Document } from '../llm/answer.ts';
import { emptyAnswerFile, interpret } from '../llm/chain.ts';
import { DEFAULT_CHAINS } from '../llm/models.ts';
import { type Note, notesInUse, sameNotes, startOver } from '../llm/notes.ts';
import { type CallModel, type KeyLookup, type ModelConfig, modelCaller } from '../llm/providers.ts';
import type { AnswerFile, ModelState } from './state.ts';
import { getJson, KEYS, parseDocumentKey, putJson, S3Store, type Store } from './store.ts';

// Runs when a document.json is written: a new page version or alert, or a retry from the refresh.
// When the notes in use have changed since the last reading, the reading starts over with them.

export interface S3Event {
  Records?: { s3?: { object?: { key?: string } } }[];
}

export async function interpretKey(store: Store, key: string, call: CallModel, clock: () => number = Date.now) {
  const parsed = parseDocumentKey(key);
  if (!parsed || parsed.file !== 'document.json') return null;
  const { kind, hash } = parsed;
  const doc = await getJson<Document>(store, key);
  if (!doc) return null;
  const notes = notesInUse(await getJson<Note[]>(store, KEYS.notes), clock());
  const saved = await getJson<AnswerFile>(store, KEYS.answer(kind, hash));
  const old = !saved ? { ...emptyAnswerFile(kind, hash, clock()), notes } : sameNotes(saved.notes, notes) ? saved : startOver(saved, notes, clock());
  const chains = (await getJson<ModelConfig[][]>(store, KEYS.modelConfig)) ?? DEFAULT_CHAINS;
  if (old.done) return old;
  const state = (await getJson<ModelState>(store, KEYS.modelState)) ?? {};
  const { file, state: newState } = await interpret({ doc, file: old, state, chains, call, clock });
  await putJson(store, KEYS.modelState, newState);
  // Publish runs on this write, even when nothing passed, so a failure shows up as a doubt
  await putJson(store, KEYS.answer(kind, hash), file);
  return file;
}

export function createHandler(store: Store, call: CallModel, clock: () => number = Date.now) {
  return async (event: S3Event) => {
    for (const r of event.Records ?? []) {
      const key = decodeURIComponent((r.s3?.object?.key ?? '').replace(/\+/g, ' '));
      const file = await interpretKey(store, key, call, clock);
      if (file) {
        const passed = file.results.filter((x) => x.errors.length === 0).map((x) => x.model);
        console.log(JSON.stringify({ key, done: file.done, passed, attempts: file.attempts.length }));
      }
    }
  };
}

const ssm = new SSMClient({});
const keyCache = new Map<string, string>();

export const ssmKeys: KeyLookup = async (provider) => {
  const name = `/i5/${provider}-api-key`;
  let value = keyCache.get(name);
  if (!value) {
    const res = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
    value = res.Parameter?.Value ?? '';
    if (!value) throw new Error(`SSM parameter ${name} is empty`);
    keyCache.set(name, value);
  }
  return value;
};

export const handler = createHandler(new S3Store(process.env.STATE_BUCKET ?? ''), modelCaller(ssmKeys));
