import { SendEmailCommand, SESv2Client } from '@aws-sdk/client-sesv2';
import { type Published, SOURCES } from '../core/models.ts';
import * as Seattle from '../core/seattle.ts';
import { type Answer, checkAnswer, type Document } from '../llm/answer.ts';
import { DEFAULT_CHAINS } from '../llm/models.ts';
import { notesTag } from '../llm/notes.ts';
import type { ModelConfig } from '../llm/providers.ts';
import { type ReadDocument, resolve } from '../timeline/resolve.ts';
import { alertLink } from '../wsdot/alerts.ts';
import { textHash } from '../llm/documents.ts';
import { composeReview, type DocumentReport } from './email.ts';
import { appendLog, logLink } from './log.ts';
import { type Block, renderHtml, renderText } from './render.ts';
import { GIVE_UP_AFTER, STUCK_AFTER } from './refresh.ts';
import { type ActiveState, type AnswerFile, EMPTY_PUBLISH, passing, type PublishState } from './state.ts';
import { getJson, KEYS, putJson, S3Store, type Store } from './store.ts';

// Runs when active.json, an answer.json or an override.json is written. Works out the timeline,
// saves published.json for the API, adds a log entry when something happened, and emails Andrew
// when it needs a look: the models disagree, a document couldn't be read or is stuck, or his
// correction fails its checks.

/** Emails a day, so a problem that keeps coming back can't flood the inbox */
export const EMAILS_PER_DAY = 12;

export type Send = (subject: string, text: string, html: string) => Promise<void>;

interface Loaded {
  read: ReadDocument;
  report: DocumentReport;
  /** Of override.json, so a new correction is a new event */
  overrideHash: string | null;
}

async function load(
  store: Store,
  kind: 'page' | 'alert',
  hash: string,
  firstSeen: number,
  now: number,
  chains: ModelConfig[][],
  window?: { start: number | null; end: number | null },
  alertId?: number,
  previousHash: string | null = null,
): Promise<Loaded | null> {
  const doc = await getJson<Document>(store, KEYS.document(kind, hash));
  if (!doc) return null;
  const previousDoc = previousHash ? await getJson<Document>(store, KEYS.document(kind, previousHash)) : null;
  const file = await getJson<AnswerFile>(store, KEYS.answer(kind, hash));
  const overrideText = await store.get(KEYS.override(kind, hash));
  const override = overrideText === null ? null : (JSON.parse(overrideText) as Answer);
  // While the models read it again with new notes, the last reading's answers count
  const fresh = passing(file);
  const earlier = !fresh.length && file?.earlier?.results.length ? file.earlier : null;
  const good = (earlier?.results ?? fresh).sort((a, b) => a.chain - b.chain || a.at - b.at);
  const since = Math.max(firstSeen, file?.startedAt ?? 0);
  // One answer per chain: the first that passed
  const answers = override
    ? [{ model: 'reviewed', answer: override }]
    : good.filter((r, i) => good.findIndex((o) => o.chain === r.chain) === i).map((r) => ({ model: r.model, answer: r.answer! }));
  const status: ReadDocument['status'] = answers.length ? 'answered' : file?.done || now - since > GIVE_UP_AFTER ? 'failed' : 'pending';
  const read: ReadDocument = {
    kind,
    hash,
    firstSeen,
    link: kind === 'page' ? SOURCES.expressLanes : alertLink(alertId ?? doc.alert?.id ?? 0),
    text: doc.text,
    status,
    answers,
    window,
    category: doc.alert?.category ?? null,
  };
  return {
    read,
    overrideHash: overrideText === null ? null : textHash(overrideText),
    report: {
      doc,
      read,
      file,
      override: override ? { answer: override, ...checkAnswer(doc, override) } : null,
      notes: earlier ? earlier.notes : (file?.notes ?? []),
      since,
      rereading: earlier !== null,
      chains: chains.map((c) => c.map((m) => m.id)),
      previous: previousDoc ? { hash: previousHash!, doc: previousDoc } : null,
    },
  };
}

function eventKey({ read, overrideHash, report }: Loaded) {
  const tag = notesTag(report.notes);
  if (read.status === 'pending') return `${read.hash}:stuck${tag}`;
  const models = read.answers.map((a) => (a.model === 'reviewed' && overrideHash ? `reviewed@${overrideHash}` : a.model));
  return `${read.hash}:${read.status}:${models.join(',')}${read.answers[0]?.model === 'reviewed' ? '' : tag}`;
}

export async function publish(store: Store, send: Send, now: number): Promise<Published | null> {
  const active = await getJson<ActiveState>(store, KEYS.active);
  if (!active) return null;
  const chains = (await getJson<ModelConfig[][]>(store, KEYS.modelConfig)) ?? DEFAULT_CHAINS;
  const saved = await getJson<PublishState & { emailed?: string[] }>(store, KEYS.publishState);
  const { emailed, ...rest } = saved ?? {};
  // publish-state.json called it "emailed" before the log
  const state: PublishState = { ...EMPTY_PUBLISH, ...rest, logged: saved?.logged ?? emailed ?? [] };
  const before = await getJson<Published>(store, KEYS.published);

  // Remember the version before each current one, so the email can show what changed
  const versions: PublishState['versions'] = {};
  const track = (key: string, hash: string, fallback: string | null = null) => {
    const old = state.versions[key];
    versions[key] = !old ? { hash, previous: fallback !== hash ? fallback : null } : old.hash === hash ? old : { hash, previous: old.hash };
    return versions[key].previous;
  };
  const previousPage = active.page ? track('page', active.page.hash, state.noticePage) : null;

  const page = active.page ? await load(store, 'page', active.page.hash, active.page.firstSeen, now, chains, undefined, undefined, previousPage) : null;
  let previous: Loaded | null = null;
  if (page && !page.read.answers.length && state.noticePage && state.noticePage !== page.read.hash) {
    const doc = await getJson<Document>(store, KEYS.document('page', state.noticePage));
    if (doc) previous = await load(store, 'page', state.noticePage, doc.fetchedAt, now, chains);
  }
  const alerts: Loaded[] = [];
  for (const a of active.alerts) {
    const previousAlert = track(`alert:${a.id}`, a.hash);
    const loaded = await load(store, 'alert', a.hash, a.firstSeen, now, chains, { start: a.start, end: a.end }, a.id, previousAlert);
    if (loaded) alerts.push(loaded);
  }
  state.versions = versions;

  const published = resolve({
    now,
    page: page?.read ?? null,
    previousPage: previous?.read ?? null,
    alerts: alerts.map((a) => a.read),
  });
  await putJson(store, KEYS.published, published);
  if (page?.read.answers.length) state.noticePage = page.read.hash;

  // Log when the timeline changes, or the first time a document is answered, fails, is overridden
  // or is still unread after an hour
  const events = [page, ...alerts]
    .filter((d): d is Loaded => d !== null && (d.read.status !== 'pending' || now - d.report.since > STUCK_AFTER))
    .map((d) => ({ d, key: eventKey(d) }));
  const fresh = events.filter((e) => !state.logged.includes(e.key));
  const input = {
    before,
    after: published,
    now,
    documents: fresh.map((e) => e.d.report),
    bucket: process.env.STATE_BUCKET ?? 'andrewmacheret-i5',
  };
  const review = composeReview(input);
  if (review) {
    let emailed = false;
    if (review.alarms.length) {
      const today = Seattle.day(now);
      if (state.emailDay !== today) Object.assign(state, { emailDay: today, emailsToday: 0 });
      if (state.emailsToday < EMAILS_PER_DAY) {
        state.emailsToday++;
        emailed = true;
      }
    }
    const entry = await appendLog(store, { at: now, title: review.title, alarms: review.alarms, emailed, blocks: review.blocks });
    if (emailed) {
      const full = composeReview({ ...input, commands: true })!;
      const blocks: Block[] = [
        { kind: 'heading', text: 'Why you got this email' },
        { kind: 'list', items: review.alarms.map((a) => ({ line: a })) },
        { kind: 'para', line: [{ text: 'On the log: ', tone: 'muted' }, { text: logLink(entry.id), link: logLink(entry.id) }] },
        ...full.blocks,
      ];
      if (state.emailsToday === EMAILS_PER_DAY) {
        blocks.push({ kind: 'para', line: [{ text: 'This is the last email today. Problems still go on the log.', bold: true }] });
      }
      await send(`I-5 express lanes: ${review.title}`, renderText(blocks), renderHtml(blocks));
    }
  }
  state.logged = [...state.logged, ...fresh.map((e) => e.key)].slice(-200);
  await putJson(store, KEYS.publishState, state);
  return published;
}

export function createHandler(store: Store, send: Send, clock: () => number = Date.now) {
  return async () => {
    const published = await publish(store, send, clock());
    if (published) {
      console.log(JSON.stringify({ segments: published.segments.length, doubts: published.doubts.length, page: published.page?.status }));
    }
  };
}

const ses = new SESv2Client({});

export const sesSend: Send = async (subject, text, html) => {
  await ses.send(
    new SendEmailCommand({
      FromEmailAddress: `I-5 Express <${process.env.REVIEW_FROM}>`,
      Destination: { ToAddresses: [process.env.REVIEW_TO ?? ''] },
      Content: {
        Simple: {
          Subject: { Data: subject, Charset: 'UTF-8' },
          Body: { Text: { Data: text, Charset: 'UTF-8' }, Html: { Data: html, Charset: 'UTF-8' } },
        },
      },
    }),
  );
};

export const handler = createHandler(new S3Store(process.env.STATE_BUCKET ?? ''), sesSend);
