import * as Seattle from '../core/seattle.ts';
import { type AnswerFile, passing } from '../lambda/state.ts';
import { textHash } from './documents.ts';

// Notes Andrew writes for the models in config/notes.json, like "WSDOT wrote Thursday, Dec. 25,
// but means Friday, Dec. 25". Every model gets the ones in use ahead of the text it reads.
// When the notes in use change, the refresh has the documents up now read again.

export interface Note {
  text: string;
  /** Last Seattle day the note is used, "YYYY-MM-DD", or null to keep it until it's removed */
  until: string | null;
  /** When it was added, in epoch ms */
  added: number;
}

/** The texts of the notes in use at `now` */
export const notesInUse = (notes: Note[] | null, now: number): string[] =>
  (notes ?? []).filter((n) => n.until === null || Seattle.day(now) <= n.until).map((n) => n.text);

export const sameNotes = (a: string[] | undefined, b: string[] | undefined) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);

/** For event keys, so a reading with other notes is logged again */
export const notesTag = (notes: string[]) => (notes.length ? `:notes@${textHash(JSON.stringify(notes)).slice(0, 8)}` : '');

/** A new reading with `notes`, keeping the last passing answers to show until it has its own */
export function startOver(file: AnswerFile, notes: string[], now: number): AnswerFile {
  const good = passing(file);
  const earlier = good.length ? { notes: file.notes ?? [], results: good } : file.earlier;
  return { kind: file.kind, hash: file.hash, updatedAt: now, done: false, results: [], attempts: [], notes, startedAt: now, ...(earlier ? { earlier } : {}) };
}
