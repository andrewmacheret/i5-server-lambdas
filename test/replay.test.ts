import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { Published } from '../src/core/models.ts';
import { driverChanges } from '../src/lambda/email.ts';
import type { LogEntry } from '../src/lambda/log.ts';
import { renderText } from '../src/lambda/render.ts';
import { textHash } from '../src/llm/documents.ts';
import { resolve } from '../src/timeline/resolve.ts';
import { simplify } from '../src/wsdot/simplify.ts';
import { ALERT_NAMES, alertFixture, approvedRead, DOCUMENTS, documentHash, RAW_STAMPS, rawPage, stampTime } from './support.ts';
import { World } from './world.ts';

// Replays every saved copy of WSDOT's page and every saved alert, in the order they appeared,
// through the real refresh, interpret and publish code. The models are fakes that give the
// approved answers, so what gets published can be checked against those answers.

const DAY = 24 * 60 * 60_000;
/** How long each saved alert stays up in the replay */
const ALERT_SHOWN = 2 * DAY;

const NAME_BY_HASH = new Map(Object.keys(DOCUMENTS).map((name) => [documentHash(name), name]));

type Event = { at: number; page?: string; alertOn?: string; alertOff?: string };

const EVENTS: Event[] = [
  ...RAW_STAMPS.map((s) => ({ at: stampTime(s), page: s })),
  ...ALERT_NAMES.flatMap((n) => {
    const at = alertFixture(n).fetchedAt;
    return [
      { at, alertOn: n },
      { at: at + ALERT_SHOWN, alertOff: n },
    ];
  }),
].sort((a, b) => a.at - b.at);

interface Step {
  event: Event;
  published: Published | null;
  expected: Published | null;
  newDocuments: string[];
  entries: LogEntry[];
}

describe('replaying every saved page and alert', () => {
  const world = new World(EVENTS[0].at);
  const steps: Step[] = [];
  const seen = new Set<string>();

  beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    world.pageError = 'Not captured yet';
    const shown = new Map<string, ReturnType<typeof alertFixture>['alert']>();
    for (const event of EVENTS) {
      if (event.page) {
        world.pageError = null;
        world.html = rawPage(event.page);
      }
      if (event.alertOn) shown.set(event.alertOn, alertFixture(event.alertOn).alert);
      if (event.alertOff) shown.delete(event.alertOff);
      world.alerts = [...shown.values()];

      const logBefore = (await world.log()).length;
      await world.tick(event.at);

      const active = (await world.active())!;
      const docs = [
        ...(active.page ? [NAME_BY_HASH.get(active.page.hash)!] : []),
        ...active.alerts.map((a) => NAME_BY_HASH.get(a.hash)!),
      ];
      const newDocuments = docs.filter((d) => !seen.has(d));
      for (const d of docs) seen.add(d);

      // What publish should make of it, worked out straight from the approved answers
      const expected = active.page
        ? resolve({
            now: event.at,
            page: approvedRead(NAME_BY_HASH.get(active.page.hash)!, { firstSeen: active.page.firstSeen }),
            alerts: active.alerts.map((a) =>
              approvedRead(NAME_BY_HASH.get(a.hash)!, { firstSeen: a.firstSeen, window: { start: a.start, end: a.end } }),
            ),
          })
        : null;
      steps.push({ event, published: await world.published(), expected, newDocuments, entries: (await world.log()).slice(logBefore) });
    }
  });

  it('goes through every capture and alert', () => {
    expect(steps.length).toBe(RAW_STAMPS.length + 2 * ALERT_NAMES.length);
    expect([...seen].sort()).toEqual(Object.keys(DOCUMENTS).sort());
  });

  it('saves each page version under the hash of its simplified text', async () => {
    for (const s of RAW_STAMPS) {
      const hash = textHash(simplify(rawPage(s)).text);
      const doc = await world.store.get(`pages/${hash}/document.json`);
      expect(doc, s).not.toBeNull();
      expect(await world.store.get(`pages/${hash}/page.html`), s).not.toBeNull();
    }
  });

  it('reads each document once per chain, with the first model in each', () => {
    const byDocument = Map.groupBy(world.calls, (c) => c.document);
    expect(byDocument.size).toBe(Object.keys(DOCUMENTS).length);
    for (const [document, calls] of byDocument) {
      expect(calls.map((c) => c.model).sort(), document).toEqual(['gemini-4-hydrogen', 'gpt-oss-120b']);
    }
  });

  it('publishes what the approved answers say, after every step', () => {
    for (const { event, published, expected } of steps) {
      if (!expected) continue;
      const when = new Date(event.at).toISOString();
      expect(published, when).not.toBeNull();
      expect(published!.segments, when).toEqual(expected.segments);
      expect(published!.doubts, when).toEqual(expected.doubts);
      expect(published!.notices, when).toEqual(expected.notices);
      expect(published!.page?.status, when).toBe('answered');
      expect(published!.page?.models, when).toEqual(['gemini-4-hydrogen', 'gpt-oss-120b']);
      for (const a of published!.alerts) expect(a.status, when).toBe('answered');
    }
  });

  it("flags that the page couldn't be read before the first capture", () => {
    const first = steps.find((s) => !s.expected && s.published)!;
    expect(first.published!.page).toBeNull();
    expect(first.published!.doubts.map((d) => d.title)).toContain("Couldn't read WSDOT's page");
  });

  it('logs each step that brings a new document or changes what drivers see, and never otherwise', () => {
    let quiet = 0;
    steps.forEach(({ event, published, newDocuments, entries }, i) => {
      const changed = driverChanges(steps[i - 1]?.published ?? null, published!, event.at).length > 0;
      const why = `${new Date(event.at).toISOString()} ${newDocuments.join(', ')}`;
      expect(entries.length > 0, why).toBe(newDocuments.length > 0 || changed);
      if (!newDocuments.length && changed) expect(renderText(entries[0].blocks), why).toContain('Why: WSDOT took down an alert');
      if (!entries.length) quiet++;
    });
    expect(quiet).toBeGreaterThan(20);
  });

  it('names every new document in the log, and emails none of them, since the models always agree', () => {
    for (const { newDocuments, entries } of steps) {
      const text = entries.map((e) => renderText(e.blocks)).join('\n');
      for (const name of newDocuments) {
        expect(text, name).toContain('Read by gemini-4-hydrogen and gpt-oss-120b.');
        expect(text, name).toContain('gemini-4-hydrogen and gpt-oss-120b agree on every time.');
      }
      expect(text).not.toContain('aws s3');
      for (const e of entries) expect(e).toMatchObject({ alarms: [], emailed: false });
    }
    expect(world.emails).toEqual([]);
  });

  it('serves the last step through the API', async () => {
    const res = await world.get('/status');
    expect(res.statusCode).toBe(200);
    expect(res.headers['X-Robots-Tag']).toBe('noindex');
    const body = JSON.parse(res.body);
    expect(body.published.segments).toEqual(steps.at(-1)!.published!.segments);
  });
});
