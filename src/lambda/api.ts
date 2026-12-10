import { createHash } from 'node:crypto';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { iconSvg } from '../core/icon.ts';
import type { Camera, LiveReading, Published, ServerStatus } from '../core/models.ts';
import { makeSnapshot, nextText } from '../core/snapshot.ts';
import { shown } from '../core/trust.ts';
import { httpWsdot, type Wsdot } from '../wsdot/sources.ts';
import { badge, type BadgeStyle, DEFAULT_LABEL } from './badge.ts';
import { readLog } from './log.ts';
import { refresh, STUCK_AFTER } from './refresh.ts';
import { type ActiveState, EMPTY_REFRESH, type ModelState, type RefreshState } from './state.ts';
import { getJson, KEYS, S3Store, type Store } from './store.ts';

/** The parts of an API Gateway HTTP API event this uses */
export interface HttpEvent {
  rawPath?: string;
  queryStringParameters?: Record<string, string | undefined>;
  headers?: Record<string, string | undefined>;
  requestContext?: { http?: { method?: string } };
  /** Sent by the EventBridge schedule. API Gateway events never have it. */
  refresh?: boolean;
}

export interface HttpResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

export const PAGE_URL = 'https://andrewmacheret.com/projects/i5/';

// How long a warm Lambda keeps what it read from S3 before reading it again
const STATE_TTL = 60_000;
const MINUTE = 60_000;

const CORS = { 'Access-Control-Allow-Origin': '*' };
// Keeps Google from listing the API in search results
const NOINDEX = { 'X-Robots-Tag': 'noindex' };

// The schedule reads WSDOT every 15 minutes, so this means it missed a few
const HEALTHCHECK_MAX_AGE = 45 * MINUTE;
// active.json changes every day, so Publish runs at least daily
const PUBLISH_MAX_AGE = 26 * 60 * MINUTE;

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

const ago = (at: number, now: number) => `${Math.round((now - at) / MINUTE)} minutes ago`;

export async function loadStatus(store: Store): Promise<ServerStatus> {
  const [published, state, live, cameras] = await Promise.all([
    getJson<Published>(store, KEYS.published),
    getJson<RefreshState>(store, KEYS.refresh),
    getJson<LiveReading>(store, KEYS.live),
    getJson<Camera[]>(store, KEYS.cameras),
  ]);
  const r = { ...EMPTY_REFRESH, ...state };
  return { published, fetchedAt: r.fetchedAt, checkedAt: r.checkedAt, error: r.error, live, cameras };
}

/** GET /healthcheck, for the daily canary (github.com/andrewmacheret/canary) */
export async function healthcheckBody(store: Store, now: number) {
  const [published, state, active, models, cameras] = await Promise.all([
    getJson<Published>(store, KEYS.published),
    getJson<RefreshState>(store, KEYS.refresh),
    getJson<ActiveState>(store, KEYS.active),
    getJson<ModelState>(store, KEYS.modelState),
    getJson<Camera[]>(store, KEYS.cameras),
  ]);
  const r = { ...EMPTY_REFRESH, ...state };
  const fresh = (name: string, at: number | null, error: string | null, what: string, maxAge = HEALTHCHECK_MAX_AGE): Check =>
    error
      ? { name, ok: false, detail: error }
      : at === null
        ? { name, ok: false, detail: `never ${what}` }
        : now - at > maxAge
          ? { name, ok: false, detail: `last ${what} ${ago(at, now)}` }
          : { name, ok: true, detail: `${what} ${ago(at, now)}` };
  const checks: Check[] = [
    fresh('Refresh schedule', r.checkedAt, null, 'ran'),
    fresh("WSDOT's page", r.fetchedAt, r.error, 'read'),
    fresh('WSDOT alerts', r.alertsCheckedAt, r.alertsError, 'read'),
    fresh('WSDOT travel times', r.liveCheckedAt, r.liveError, 'read'),
    // Read once a day, so give it a couple of extra hours
    cameras?.length
      ? fresh('WSDOT cameras', r.camerasCheckedAt, r.camerasError, `${cameras.length} read`, 26 * 60 * MINUTE)
      : { name: 'WSDOT cameras', ok: false, detail: r.camerasError ?? 'no cameras saved yet' },
  ];
  checks.push(
    !published
      ? { name: 'Timeline', ok: false, detail: 'never published' }
      : now - published.publishedAt > PUBLISH_MAX_AGE
        ? { name: 'Timeline', ok: false, detail: `last published ${ago(published.publishedAt, now)}` }
        : { name: 'Timeline', ok: true, detail: `published ${ago(published.publishedAt, now)}` },
  );
  const docs = [...(published?.page ? [published.page] : []), ...(published?.alerts ?? [])];
  const failed = docs.filter((d) => d.status === 'failed');
  const stuck = docs.filter((d) => d.status === 'pending' && now - d.firstSeen > STUCK_AFTER);
  checks.push(
    failed.length || stuck.length
      ? {
          name: 'LLM reading',
          ok: false,
          detail: [
            ...failed.map((d) => `couldn't read ${d.kind} ${d.hash.slice(0, 8)}`),
            ...stuck.map((d) => `still reading ${d.kind} ${d.hash.slice(0, 8)} after ${ago(d.firstSeen, now)}`),
          ].join(', '),
        }
      : { name: 'LLM reading', ok: true, detail: `${docs.length} ${docs.length === 1 ? 'document' : 'documents'} read` },
  );
  // A model in a long cooldown isn't a failure, since the other models cover for it
  const cooling = Object.entries(models ?? {})
    .filter(([, h]) => h.coolUntil !== null && h.coolUntil > now)
    .map(([id, h]) => `${id} until ${new Date(h.coolUntil!).toISOString()}`);
  checks.push({ name: 'Models', ok: true, detail: cooling.length ? `cooling down: ${cooling.join(', ')}` : 'all available' });
  if (!active?.page) checks.push({ name: 'Page version', ok: false, detail: 'no page version saved yet' });
  const ok = checks.every((c) => c.ok);
  return { ok, body: { status: ok ? 'ok' : 'fail', checks } };
}

export function statusBody(status: ServerStatus, now: number) {
  const snap = makeSnapshot(status, now);
  return {
    ...status,
    // Worked out by the server at `at`, for scripts that don't want to read the timeline themselves
    current: {
      at: now,
      verdict: snap.check.verdict,
      scheduled: snap.check.scheduled,
      shown: shown(snap.check),
      next: snap.next,
      nextText: nextText(snap),
      concerns: snap.check.concerns.map(({ title, detail, link }) => ({ title, detail, link })),
    },
  };
}

const flag = (v: string | undefined, fallback: boolean) =>
  v === undefined ? fallback : !['0', 'false', 'no', 'off'].includes(v.toLowerCase());

function svgResponse(svg: string, ifNoneMatch: string | undefined): HttpResponse {
  const etag = `"${createHash('sha1').update(svg).digest('hex').slice(0, 16)}"`;
  // no-cache makes GitHub's image proxy check back each time, so README badges stay current
  const headers = { ...CORS, ...NOINDEX, 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'no-cache', ETag: etag };
  if (ifNoneMatch === etag) return { statusCode: 304, headers, body: '' };
  return { statusCode: 200, headers, body: svg };
}

const json = (status: number, body: unknown, cache = 'public, max-age=60'): HttpResponse => ({
  statusCode: status,
  headers: { ...CORS, ...NOINDEX, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': cache },
  body: JSON.stringify(body),
});

export function createHandler(store: Store, wsdot: Wsdot, clock: () => number = Date.now) {
  let cached: { status: ServerStatus; loadedAt: number } | null = null;

  async function current(now: number): Promise<ServerStatus> {
    if (!cached || now - cached.loadedAt > STATE_TTL) cached = { status: await loadStatus(store), loadedAt: now };
    return cached.status;
  }

  return async (event: HttpEvent): Promise<HttpResponse | unknown> => {
    const now = clock();
    if (event.refresh) {
      const result = await refresh(store, wsdot, now);
      cached = null;
      console.log(JSON.stringify({ ...result.refresh, page: result.active.page?.hash, alerts: result.active.alerts.length, retried: result.retried, gaveUp: result.gaveUp, reread: result.reread }));
      return result.refresh;
    }

    const method = event.requestContext?.http?.method ?? 'GET';
    if (method === 'OPTIONS') {
      return { statusCode: 204, headers: { ...CORS, 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS' }, body: '' };
    }
    if (method !== 'GET' && method !== 'HEAD') return json(405, { error: 'Only GET works here' }, 'no-store');

    const path = event.rawPath ?? '/';
    const q = event.queryStringParameters ?? {};
    const headers = event.headers ?? {};
    try {
      switch (path) {
        case '/':
          return { statusCode: 302, headers: { Location: PAGE_URL, 'Cache-Control': 'public, max-age=3600' }, body: '' };
        case '/status':
          return json(200, statusBody(await current(now), now));
        case '/healthcheck': {
          const { ok, body } = await healthcheckBody(store, now);
          return json(ok ? 200 : 503, body, 'no-store');
        }
        case '/badge.svg': {
          const snap = makeSnapshot(await current(now), now);
          const style: BadgeStyle = q.style === 'flat-square' ? 'flat-square' : 'flat';
          const label = (q.label ?? DEFAULT_LABEL).slice(0, 60);
          return svgResponse(badge(snap, { style, time: flag(q.time, true), label }), headers['if-none-match']);
        }
        case '/icon.svg': {
          const snap = makeSnapshot(await current(now), now);
          const size = Math.min(256, Math.max(12, Number(q.size) || 20));
          return svgResponse(iconSvg(snap, size), headers['if-none-match']);
        }
        case '/log': {
          const page = await readLog(store, null);
          return page ? json(200, page) : json(404, { error: 'Nothing logged yet' }, 'no-store');
        }
        default: {
          const run = /^\/log\/(\d{13})$/.exec(path);
          if (run) {
            const page = await readLog(store, run[1]);
            return page ? json(200, page) : json(404, { error: `No log entry ${run[1]}` }, 'no-store');
          }
          return json(404, { error: `Not found: ${path}. Try /status, /log, /badge.svg, /icon.svg or /healthcheck` }, 'no-store');
        }
      }
    } catch (e) {
      console.error(e);
      return json(500, { error: e instanceof Error ? e.message : String(e) }, 'no-store');
    }
  };
}

const ssm = new SSMClient({});
let accessCode: string | null = null;

async function wsdotAccessCode() {
  if (!accessCode) {
    const res = await ssm.send(new GetParameterCommand({ Name: '/i5/wsdot-access-code', WithDecryption: true }));
    accessCode = res.Parameter?.Value ?? '';
    if (!accessCode) throw new Error('SSM parameter /i5/wsdot-access-code is empty');
  }
  return accessCode;
}

export const handler = createHandler(new S3Store(process.env.STATE_BUCKET ?? ''), httpWsdot(wsdotAccessCode));
