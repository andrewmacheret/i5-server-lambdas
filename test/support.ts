import { readdirSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { SOURCES } from '../src/core/models.ts';
import * as Seattle from '../src/core/seattle.ts';
import type { Answer, Document } from '../src/llm/answer.ts';
import { alertDocument, pageDocument, textHash } from '../src/llm/documents.ts';
import type { ReadDocument } from '../src/timeline/resolve.ts';
import { alertHash, type WsdotAlert } from '../src/wsdot/alerts.ts';
import type { WsdotCamera } from '../src/wsdot/cameras.ts';

const dir = (path: string) => new URL(path, import.meta.url);

/** Every Wayback copy of WSDOT's page, by capture time like "20261027205557" (UTC) */
export const RAW_STAMPS = readdirSync(dir('./pages/raw/'))
  .filter((f) => f.endsWith('.html.gz'))
  .map((f) => f.slice(0, 14))
  .sort();

export const rawPage = (stamp: string) => gunzipSync(readFileSync(dir(`./pages/raw/${stamp}.html.gz`))).toString('utf8');

/** Which simplified version each capture has. Many captures share one. */
export const MANIFEST: Record<string, string> = JSON.parse(readFileSync(dir('./pages/manifest.json'), 'utf8'));

/** One capture per distinct simplified page, oldest first */
export const PAGE_STAMPS = [...new Set(Object.values(MANIFEST))].sort();

export const simplifiedPage = (stamp: string) => readFileSync(dir(`./pages/simplified/${stamp}.txt`), 'utf8').replace(/\n+$/, '');

/** When a capture was made, in epoch ms */
export const stampTime = (stamp: string) =>
  Date.UTC(+stamp.slice(0, 4), +stamp.slice(4, 6) - 1, +stamp.slice(6, 8), +stamp.slice(8, 10), +stamp.slice(10, 12), +stamp.slice(12, 14));

export interface AlertFixture {
  fetchedAt: number;
  source: string;
  alert: WsdotAlert;
}

/** Saved express lane alerts, by name like "20250810194440-658321" */
export const ALERT_NAMES = readdirSync(dir('./alerts/'))
  .filter((f) => f.endsWith('.json'))
  .map((f) => f.slice(0, -5))
  .sort();

/** Every I-5 camera from milepost 150 to 180 on Nov. 27, 2026, from WSDOT's Highway Cameras API */
export const cameraFeed = (): WsdotCamera[] =>
  JSON.parse(gunzipSync(readFileSync(dir('./feeds/cameras-20261128024622.json.gz'))).toString('utf8'));

export const alertFixture = (name: string): AlertFixture => JSON.parse(readFileSync(dir(`./alerts/${name}.json`), 'utf8'));

/** Every saved page version and alert as the LLM sees it, by name like "page-20221012180148" */
export const DOCUMENTS: Record<string, Document> = Object.fromEntries([
  ...PAGE_STAMPS.map((s) => [`page-${s}`, pageDocument(simplifiedPage(s), stampTime(s))] as const),
  ...ALERT_NAMES.map((n) => {
    const f = alertFixture(n);
    return [`alert-${n}`, alertDocument(f.alert, f.fetchedAt)] as const;
  }),
]);

/** The hash the server files a document under: alerts use their ID, category and text */
export const documentHash = (name: string) =>
  name.startsWith('alert-') ? alertHash(alertFixture(name.slice(6)).alert) : textHash(DOCUMENTS[name].text);

/** The hand-checked answer for a document in DOCUMENTS */
export const approvedAnswer = (name: string): Answer => JSON.parse(readFileSync(dir(`./answers/${name}.json`), 'utf8'));

/** A document as publish would load it once both chains returned the approved answer */
export function approvedRead(name: string, extra: Partial<ReadDocument> = {}): ReadDocument {
  const doc = DOCUMENTS[name];
  const answer = approvedAnswer(name);
  return {
    kind: doc.kind,
    hash: documentHash(name),
    firstSeen: doc.fetchedAt,
    link: doc.alert?.link ?? SOURCES.expressLanes,
    text: doc.text,
    status: 'answered',
    answers: [
      { model: 'model-a', answer },
      { model: 'model-b', answer },
    ],
    window: doc.alert ? { start: doc.alert.start, end: doc.alert.end } : undefined,
    ...extra,
  };
}

/** Seattle wall time like "2026-11-30T21:30" to epoch ms */
export const seattleTime = (s: string) => Seattle.instant(s.slice(0, 10), Number(s.slice(11, 13)) * 60 + Number(s.slice(14, 16)));
