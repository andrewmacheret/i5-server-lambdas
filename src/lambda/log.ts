import type { Block } from './render.ts';
import { getJson, KEYS, putJson, type Store } from './store.ts';

// The public log: one entry per Publish run where something happened, shown at
// andrewmacheret.com/projects/i5/log. Publish writes it; the API serves it.

export const LOG_URL = 'https://andrewmacheret.com/projects/i5/log';
/** Entries the index keeps. Older entry files stay in the bucket but drop out of Older/Newer. */
export const LOG_INDEX_MAX = 1000;

export interface LogSummary {
  /** When Publish ran, in ms, as a string. Unique: bumped by 1 if two runs share a millisecond. */
  id: string;
  at: number;
  title: string;
  alarms: string[];
}

/** log/<id>.json */
export interface LogEntry extends LogSummary {
  /** Whether Andrew was emailed about it. Alarms aren't emailed past the daily cap. */
  emailed: boolean;
  blocks: Block[];
}

/** What GET /log and GET /log/<id> return */
export interface LogPage {
  entry: LogEntry;
  previous: LogSummary | null;
  next: LogSummary | null;
  latest: LogSummary;
}

export const logLink = (id: string) => `${LOG_URL}?run=${id}`;

/** Hides account IDs that model errors carry, like Groq's "org_01abc..." in rate limit replies */
export const redact = <T>(value: T): T => JSON.parse(JSON.stringify(value).replace(/\borg_[A-Za-z0-9]+/g, 'org_…')) as T;

const summary = ({ id, at, title, alarms }: LogSummary): LogSummary => ({ id, at, title, alarms });

/** Saves an entry and adds it to the index. Publish runs one at a time, so this can't race. */
export async function appendLog(store: Store, entry: Omit<LogEntry, 'id'>): Promise<LogEntry> {
  const index = (await getJson<LogSummary[]>(store, KEYS.logIndex)) ?? [];
  const last = index.at(-1);
  const id = String(last && Number(last.id) >= entry.at ? Number(last.id) + 1 : entry.at);
  const saved: LogEntry = { id, ...redact(entry) };
  await putJson(store, KEYS.log(id), saved);
  await putJson(store, KEYS.logIndex, [...index, summary(saved)].slice(-LOG_INDEX_MAX));
  return saved;
}

/** An entry with its neighbors, the latest when `id` is null. Null when there's no such entry. */
export async function readLog(store: Store, id: string | null): Promise<LogPage | null> {
  const index = (await getJson<LogSummary[]>(store, KEYS.logIndex)) ?? [];
  const latest = index.at(-1);
  if (!latest) return null;
  const want = id ?? latest.id;
  const entry = await getJson<LogEntry>(store, KEYS.log(want));
  if (!entry) return null;
  const i = index.findIndex((e) => e.id === want);
  return {
    entry,
    previous: i > 0 ? index[i - 1] : null,
    next: i >= 0 && i < index.length - 1 ? index[i + 1] : null,
    latest,
  };
}
