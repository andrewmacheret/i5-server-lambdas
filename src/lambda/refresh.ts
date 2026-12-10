import type { LiveReading } from '../core/models.ts';
import * as Seattle from '../core/seattle.ts';
import type { Document } from '../llm/answer.ts';
import { emptyAnswerFile } from '../llm/chain.ts';
import { alertDocument, pageDocument, textHash } from '../llm/documents.ts';
import { type Note, notesInUse, sameNotes } from '../llm/notes.ts';
import { alertHash, isExpressLaneAlert } from '../wsdot/alerts.ts';
import { corridorCameras } from '../wsdot/cameras.ts';
import { simplify } from '../wsdot/simplify.ts';
import { liveReading, type Wsdot } from '../wsdot/sources.ts';
import { type ActiveAlert, type ActiveState, type AnswerFile, EMPTY_REFRESH, type RefreshState } from './state.ts';
import { getJson, KEYS, putJson, type Store } from './store.ts';

// The scheduled run, every 15 minutes. Reads WSDOT's page, alerts and travel times, saves any
// new page version or alert for Interpret, and writes active.json when what's up has changed.
// It never calls an LLM itself.

const MINUTE = 60_000;
/**
 * How long to wait before giving Interpret another go at a document. Under the 15 minute
 * schedule, so a run that ended a few seconds after the last refresh still gets the next one.
 */
export const RETRY_AFTER = 10 * MINUTE;
/** Stop retrying a document this long after it first appeared */
export const GIVE_UP_AFTER = 24 * 60 * MINUTE;
/** A document still unread this long after it appeared fails the health check and emails Andrew */
export const STUCK_AFTER = 60 * MINUTE;
/** The camera list rarely changes, so it's read once a day */
export const CAMERAS_EVERY = 24 * 60 * MINUTE;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Saves a document if it's new. Returns when it was first seen. */
async function saveDocument(store: Store, kind: 'page' | 'alert', hash: string, doc: Document, source: string, sourceType: string) {
  const old = await getJson<Document>(store, KEYS.document(kind, hash));
  if (old) return old.fetchedAt;
  await store.put(KEYS.source(kind, hash), source, sourceType);
  await putJson(store, KEYS.document(kind, hash), doc);
  return doc.fetchedAt;
}

/**
 * Starts Interpret again for a document that still needs answers, or right away when the notes in
 * use changed. Past GIVE_UP_AFTER from the start of the reading, marks it done instead, which
 * starts Publish so the page and the email say it couldn't be read.
 */
async function retryIfStuck(store: Store, kind: 'page' | 'alert', hash: string, firstSeen: number, notes: string[], now: number) {
  const file = await getJson<AnswerFile>(store, KEYS.answer(kind, hash));
  const restart = async () => {
    const doc = await store.get(KEYS.document(kind, hash));
    if (doc === null) return false;
    await store.put(KEYS.document(kind, hash), doc, 'application/json');
    return true;
  };
  if (file && !sameNotes(file.notes, notes)) return (await restart()) ? 'reread' : null;
  if (file?.done) return null;
  if (now - Math.max(firstSeen, file?.startedAt ?? 0) > GIVE_UP_AFTER) {
    await putJson(store, KEYS.answer(kind, hash), { ...(file ?? emptyAnswerFile(kind, hash, now)), done: true, updatedAt: now });
    return 'gave up';
  }
  const last = file ? Math.max(file.updatedAt, ...file.attempts.map((a) => a.at)) : firstSeen;
  if (now - last < RETRY_AFTER) return null;
  return (await restart()) ? 'retried' : null;
}

export interface RefreshResult {
  refresh: RefreshState;
  active: ActiveState;
  live: LiveReading | null;
  retried: string[];
  gaveUp: string[];
  /** Read again because the notes changed */
  reread: string[];
}

export async function refresh(store: Store, wsdot: Wsdot, now: number): Promise<RefreshResult> {
  const old = (await getJson<ActiveState>(store, KEYS.active)) ?? { day: '', page: null, alerts: [] };
  const state: RefreshState = { ...EMPTY_REFRESH, ...(await getJson<RefreshState>(store, KEYS.refresh)), checkedAt: now };
  const active: ActiveState = { day: Seattle.day(now), page: old.page, alerts: old.alerts };

  // The express lanes page
  try {
    const html = await wsdot.page();
    const { text, complete } = simplify(html);
    if (!complete || !text.trim()) {
      await store.put('unreadable.html', html, 'text/html; charset=utf-8');
      throw new Error("WSDOT's page doesn't have the parts it used to, so it may have moved");
    }
    const hash = textHash(text);
    const firstSeen = await saveDocument(store, 'page', hash, pageDocument(text, now), html, 'text/html; charset=utf-8');
    active.page = { hash, firstSeen };
    state.fetchedAt = now;
    state.error = null;
  } catch (e) {
    state.error = message(e);
  }

  // Highway alerts about the express lanes
  try {
    const alerts = (await wsdot.alerts()).filter(isExpressLaneAlert);
    const list: ActiveAlert[] = [];
    for (const alert of alerts) {
      const hash = alertHash(alert);
      if (list.some((a) => a.hash === hash)) continue;
      const doc = alertDocument(alert, now);
      const firstSeen = await saveDocument(store, 'alert', hash, doc, JSON.stringify(alert), 'application/json');
      list.push({ hash, id: alert.AlertID, firstSeen, start: doc.alert!.start, end: doc.alert!.end });
    }
    active.alerts = list.sort((a, b) => a.firstSeen - b.firstSeen || a.id - b.id);
    state.alertsCheckedAt = now;
    state.alertsError = null;
  } catch (e) {
    state.alertsError = message(e);
  }

  // Travel times, which show which way the lanes are really open
  let live: LiveReading | null = null;
  try {
    live = liveReading(await wsdot.travelTimes());
    if (!live) throw new Error('No express lane travel times in the response');
    await putJson(store, KEYS.live, live);
    const key = KEYS.sensorHistory(Seattle.day(live.at));
    const history = (await getJson<LiveReading[]>(store, key)) ?? [];
    if (!history.some((r) => r.at === live!.at)) await putJson(store, key, [...history, live]);
    state.liveCheckedAt = now;
    state.liveError = null;
  } catch (e) {
    state.liveError = message(e);
  }

  // Cameras along the express lanes. A failure tries again on the next run.
  if (state.camerasCheckedAt === null || now - state.camerasCheckedAt >= CAMERAS_EVERY) {
    try {
      const cameras = corridorCameras(await wsdot.cameras());
      if (!cameras.length) throw new Error('No express lane cameras in the response');
      await putJson(store, KEYS.cameras, cameras);
      state.camerasCheckedAt = now;
      state.camerasError = null;
    } catch (e) {
      state.camerasError = message(e);
    }
  }

  const retried: string[] = [];
  const gaveUp: string[] = [];
  const reread: string[] = [];
  const notes = notesInUse(await getJson<Note[]>(store, KEYS.notes), now);
  const docs = [...(active.page ? [{ kind: 'page' as const, ...active.page }] : []), ...active.alerts.map((a) => ({ kind: 'alert' as const, ...a }))];
  for (const d of docs) {
    const outcome = await retryIfStuck(store, d.kind, d.hash, d.firstSeen, notes, now);
    if (outcome === 'retried') retried.push(d.hash);
    if (outcome === 'gave up') gaveUp.push(d.hash);
    if (outcome === 'reread') reread.push(d.hash);
  }

  if (JSON.stringify(active) !== JSON.stringify(old)) await putJson(store, KEYS.active, active);
  await putJson(store, KEYS.refresh, state);
  return { refresh: state, active, live, retried, gaveUp, reread };
}
