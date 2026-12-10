import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as Seattle from '../src/core/seattle.ts';
import { doubtsAt, statusAt } from '../src/core/timeline.ts';
import { loadStatus, statusBody } from '../src/lambda/api.ts';
import { documentDiff, lineDiff } from '../src/lambda/diff.ts';
import { renderHtml, renderText } from '../src/lambda/render.ts';
import { EMAILS_PER_DAY } from '../src/lambda/publish.ts';
import type { ModelState, RefreshState } from '../src/lambda/state.ts';
import { getJson, KEYS } from '../src/lambda/store.ts';
import { ProviderError } from '../src/llm/providers.ts';
import { resolve } from '../src/timeline/resolve.ts';
import { numberedLines } from '../src/wsdot/simplify.ts';
import { alertFixture, cameraFeed, approvedAnswer, approvedRead, DOCUMENTS, documentHash, rawPage, seattleTime, stampTime } from './support.ts';
import { approved, type Behavior, World } from './world.ts';

// What the server does when models fail, disagree or run out, and when WSDOT goes down.
// Uses the two most recent page versions: Oct. 27, 2026 and the one up now, Nov. 27, 2026.

const MINUTE = 60_000;
const OLD = 'page-20261027205557';
const NEW = 'page-20261127230800';
const ALERT = 'alert-20261127230000-727762';
const NEW_HASH = documentHash(NEW);
/** A Tuesday with no holiday near and nothing unusual scheduled */
const QUIET = seattleTime('2026-12-01T12:00');

const pageHtml = (name: string) => rawPage(name.slice(5));

const overloaded = new ProviderError('overloaded', 'HTTP 503: model is overloaded', 503);
const only =
  (models: string[], fail: ProviderError | string): Behavior =>
  (model, doc, n) =>
    models.includes(model.id) ? fail : approved(model, doc, n);
const everyone = (fail: ProviderError | string): Behavior => () => fail;

/** Travel time readings like WSDOT's API gives, with minutes for each direction (0 means no traffic) */
function travelTimes(at: number, north: number, south: number) {
  const updated = `/Date(${at}-0800)/`;
  return [
    { TravelTimeID: 132, CurrentTime: north, TimeUpdated: updated },
    { TravelTimeID: 131, CurrentTime: north, TimeUpdated: updated },
    { TravelTimeID: 39, CurrentTime: south, TimeUpdated: updated },
    { TravelTimeID: 40, CurrentTime: south, TimeUpdated: updated },
  ];
}

/** A world that already read the Oct. 27 page, two hours before `now` */
async function afterOldPage(now: number, behavior: Behavior = approved) {
  const w = new World(now - 120 * MINUTE);
  w.html = pageHtml(OLD);
  await w.tick();
  w.emails.splice(0);
  w.calls.splice(0);
  w.behavior = behavior;
  w.html = pageHtml(NEW);
  return w;
}

const PAGE_NAME = `WSDOT's page (version ${NEW_HASH.slice(0, 8)})`;
/** override.json with a line that isn't in the text, so it fails its checks */
const badOverride = (note: string) => {
  const a = approvedAnswer(NEW);
  return JSON.stringify({ ...a, ignored: [...a.ignored, 9999], problems: [note] });
};

const modelState = (w: World) => getJson<ModelState>(w.store, KEYS.modelState);
const current = async (w: World, now = w.now) => statusBody(await loadStatus(w.store), now).current;

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('model fallbacks', () => {
  it("falls back to Flash-Lite while Hydrogen is overloaded, and lets Hydrogen cool down", async () => {
    const w = await afterOldPage(QUIET, only(['gemini-4-hydrogen'], overloaded));
    await w.tick(QUIET);
    expect(w.calls.map((c) => c.model).sort()).toEqual(['gemini-3.5-flash-lite', 'gemini-4-hydrogen', 'gpt-oss-120b']);
    const p = (await w.published())!;
    expect(p.page).toMatchObject({ hash: NEW_HASH, status: 'answered', models: ['gemini-3.5-flash-lite', 'gpt-oss-120b'] });
    let h = (await modelState(w))!['gemini-4-hydrogen'];
    expect(h).toMatchObject({ coolUntil: QUIET + 30 * MINUTE, failures: 1 });

    // A new alert 10 minutes later doesn't even try Hydrogen
    w.calls.splice(0);
    w.alerts = [alertFixture(ALERT.slice(6)).alert];
    await w.tick(QUIET + 10 * MINUTE);
    expect(w.calls.map((c) => c.model).sort()).toEqual(['gemini-3.5-flash-lite', 'gpt-oss-120b']);

    // After the cooldown it tries again, and the next cooldown is twice as long
    w.calls.splice(0);
    w.alerts = [alertFixture('20250810194440-658321').alert];
    await w.tick(QUIET + 45 * MINUTE);
    expect(w.calls.map((c) => c.model)).toContain('gemini-4-hydrogen');
    h = (await modelState(w))!['gemini-4-hydrogen'];
    expect(h).toMatchObject({ coolUntil: QUIET + 105 * MINUTE, failures: 2 });

    const health = await w.get('/healthcheck');
    const models = JSON.parse(health.body).checks.find((c: { name: string }) => c.name === 'Models');
    expect(models).toMatchObject({ ok: true });
    expect(models.detail).toContain('cooling down: gemini-4-hydrogen');

    // A success resets it
    w.behavior = approved;
    w.alerts = [alertFixture('20250707162218-654631').alert];
    await w.tick(QUIET + 3 * 60 * MINUTE);
    expect((await modelState(w))!['gemini-4-hydrogen']).toMatchObject({ coolUntil: null, failures: 0 });
  });

  it('skips a model until Seattle midnight after it hits its daily limit', async () => {
    const w = await afterOldPage(QUIET, only(['gpt-oss-120b'], new ProviderError('rate-day', 'Rate limit reached: tokens per day (TPD)', 429)));
    await w.tick(QUIET);
    expect((await modelState(w))!['gpt-oss-120b'].coolUntil).toBe(seattleTime('2026-12-02T00:00'));
    expect((await w.published())!.page?.models).toEqual(['gemini-4-hydrogen', 'gpt-oss-20b']);
  });

  it('skips a model for one run after a per-minute limit', async () => {
    const w = await afterOldPage(QUIET, only(['gpt-oss-120b'], new ProviderError('rate-minute', 'Rate limit reached: requests per minute', 429)));
    await w.tick(QUIET);
    expect((await modelState(w))!['gpt-oss-120b'].coolUntil).toBeNull();
    expect((await w.published())!.page?.models).toEqual(['gemini-4-hydrogen', 'gpt-oss-20b']);
  });

  it('stops calling a model once it reaches its daily cap', async () => {
    const w = await afterOldPage(QUIET);
    const state: ModelState = {
      'gemini-4-hydrogen': { day: Seattle.day(QUIET), calls: 10, coolUntil: null, failures: 0, lastError: null },
    };
    await w.store.put(KEYS.modelState, JSON.stringify(state));
    await w.tick(QUIET);
    expect(w.calls.map((c) => c.model)).not.toContain('gemini-4-hydrogen');
    expect((await w.published())!.page?.models).toEqual(['gemini-3.5-flash-lite', 'gpt-oss-120b']);
  });

  it('uses the model list in config/models.json instead of the built-in one', async () => {
    const w = await afterOldPage(QUIET);
    const solo = [[{ id: 'test-model', provider: 'gemini', model: 'test-model', dailyCap: 5, timeoutMs: 1000 }]];
    await w.store.put(KEYS.modelConfig, JSON.stringify(solo));
    await w.tick(QUIET);
    expect(w.calls.map((c) => c.model)).toEqual(['test-model']);
    expect((await w.published())!.page?.models).toEqual(['test-model']);
  });
});

describe('two readings that disagree', () => {
  // Groq reads the Dec. 2 early closing as 10 p.m. instead of 9 p.m.
  const late = (() => {
    const a = approvedAnswer(NEW);
    const c = a.changes.find((x) => x.title.startsWith('Closing early'))!;
    c.spans = c.spans.map(([s, e]) => [s === '2026-12-02T21:00' ? '2026-12-02T22:00' : s, e]);
    return JSON.stringify(a);
  })();

  it('follow the first chain, and warn drivers only where they differ', async () => {
    const w = await afterOldPage(QUIET, (model, doc, n) => (model.provider === 'groq' && doc === NEW ? late : approved(model, doc, n)));
    await w.tick(QUIET);
    const p = (await w.published())!;
    expect(statusAt(p, seattleTime('2026-12-02T21:30'))).toBe('closed');
    const doubts = p.doubts.filter((d) => d.source === 'models');
    expect(doubts).toHaveLength(1);
    expect(doubts[0]).toMatchObject({
      start: seattleTime('2026-12-02T21:00'),
      end: seattleTime('2026-12-02T22:00'),
      title: 'Two readings of WSDOT disagree',
    });
    expect(doubtsAt(p, seattleTime('2026-12-07T21:30')).filter((d) => d.source === 'models')).toEqual([]);

    expect(w.emails).toHaveLength(1);
    const { subject, body } = w.emails[0];
    const entry = (await w.log()).at(-1)!;
    expect(subject).toBe('I-5 express lanes: The models disagree');
    expect(body).toContain(`Why you got this email\n\n  gemini-4-hydrogen and gpt-oss-120b disagree on ${PAGE_NAME}`);
    expect(body).toContain(`https://andrewmacheret.com/projects/i5/log?run=${entry.id}`);
    expect(body).toMatch(/Wed, Dec 2 9:00 PM to Wed, Dec 2 10:00 PM: closed or northbound/);
    expect(body).toContain('aws s3 cp override.json');

    expect(entry).toMatchObject({ title: 'The models disagree', alarms: [`gemini-4-hydrogen and gpt-oss-120b disagree on ${PAGE_NAME}`], emailed: true });
    const text = renderText(entry.blocks);
    expect(text).toMatch(/Wed, Dec 2 9:00 PM to Wed, Dec 2 10:00 PM: closed or northbound/);
    expect(text).not.toContain('aws s3');
  });
});

describe('notes for the models', () => {
  const NOTE = 'The early closing on Dec. 2 is at 9 p.m.';
  const late = (() => {
    const a = approvedAnswer(NEW);
    const c = a.changes.find((x) => x.title.startsWith('Closing early'))!;
    c.spans = c.spans.map(([s, e]) => [s === '2026-12-02T21:00' ? '2026-12-02T22:00' : s, e]);
    return JSON.stringify(a);
  })();
  // Groq reads Dec. 2 wrong unless it has the note
  const needsNote: Behavior = (model, doc, n, user) =>
    model.provider === 'groq' && doc === NEW && !user?.includes(NOTE) ? late : approved(model, doc, n, user);
  const addNote = (w: World, until: string | null) => w.store.put(KEYS.notes, JSON.stringify([{ text: NOTE, until, added: w.now }]));

  it('are read with the page up now, which is logged again, until they expire', async () => {
    const w = await afterOldPage(QUIET, needsNote);
    await w.tick(QUIET);
    expect(w.emails.map((e) => e.subject)).toEqual(['I-5 express lanes: The models disagree']);
    expect(w.emails[0].body).toContain('npm run note -- add');
    const calls = w.calls.length;

    await addNote(w, '2026-12-02');
    await w.tick(QUIET + 15 * MINUTE);
    const reread = w.calls.slice(calls);
    expect(reread.map((c) => c.document)).toEqual([NEW, NEW]);
    expect(reread[0].user).toContain(`Notes from the person who runs this program:\n- ${NOTE}\n\n<text>`);
    const p = (await w.published())!;
    expect(p.page).toMatchObject({ status: 'answered', models: ['gemini-4-hydrogen', 'gpt-oss-120b'] });
    expect(p.doubts.filter((d) => d.source === 'models')).toEqual([]);
    expect(w.emails).toHaveLength(1);
    expect(renderText((await w.log()).at(-1)!.blocks)).toContain(`With your notes:\n\n  ${NOTE}`);

    // Once a day later, without reading it again in between
    await w.tick(QUIET + 30 * MINUTE);
    expect(w.calls.length).toBe(calls + 2);
    await w.tick(seattleTime('2026-12-03T00:15'));
    expect(w.calls.slice(calls + 2).map((c) => c.user.includes(NOTE))).toEqual([false, false]);
    expect((await w.answerFile('page', NEW_HASH))!.notes).toEqual([]);
  });

  it("keep the last reading until the new one has answers, timing it from when the notes changed", async () => {
    const w = await afterOldPage(QUIET);
    await w.tick(QUIET);
    w.behavior = everyone(overloaded);

    const later = QUIET + 23 * 60 * MINUTE;
    w.now = later;
    await addNote(w, null);
    await w.tick(later);
    const p = (await w.published())!;
    expect(p.page).toMatchObject({ status: 'answered', models: ['gemini-4-hydrogen', 'gpt-oss-120b'] });
    expect(p.segments).toEqual(resolve({ now: later, page: approvedRead(NEW), alerts: [] }).segments);

    // A day after the page appeared isn't a day after the notes changed
    await w.tick(QUIET + 24 * 60 * MINUTE + 15 * MINUTE);
    const file = (await w.answerFile('page', NEW_HASH))!;
    expect(file).toMatchObject({ done: false, notes: [NOTE], startedAt: later });
    expect(file.earlier?.notes).toEqual([]);
    expect(w.emails).toEqual([]);

    // Once the models are back from their cooldowns
    w.behavior = approved;
    for (let t = later + 2 * 60 * MINUTE; !(await w.answerFile('page', NEW_HASH))!.done && t < later + 12 * 60 * MINUTE; t += 15 * MINUTE) await w.tick(t);
    expect((await w.answerFile('page', NEW_HASH))!).toMatchObject({ done: true, notes: [NOTE] });
    expect(renderText((await w.log()).at(-1)!.blocks)).toContain(`With your notes:\n\n  ${NOTE}`);
  });
});

describe('a page version no model can read', () => {
  it('retries every 15 minutes until every model has had 3 tries, then gives up and says so', async () => {
    const w = await afterOldPage(QUIET, (model, doc, n) => (doc === NEW ? '{"schedule": "not this"}' : approved(model, doc, n)));
    const oldTimeline = resolve({ now: QUIET, page: approvedRead(OLD), alerts: [] }).segments;

    await w.tick(QUIET);
    let p = (await w.published())!;
    expect(p.page).toMatchObject({ hash: NEW_HASH, status: 'pending' });
    // The Oct. 27 notices still count while the new version is being read. That version lists no usual hours.
    expect(p.segments).toEqual(oldTimeline);
    expect(doubtsAt(p, QUIET).map((d) => d.title).sort()).toEqual(["Checking WSDOT's latest update", 'Usual hours not listed']);
    expect(w.emails).toEqual([]);

    // A tick 5 minutes later is too soon to retry
    await w.tick(QUIET + 5 * MINUTE);
    expect(w.calls).toHaveLength(4);

    for (let i = 1; i <= 8; i++) await w.tick(QUIET + i * 15 * MINUTE);
    expect(w.calls).toHaveLength(12);
    for (const model of ['gemini-4-hydrogen', 'gemini-3.5-flash-lite', 'gpt-oss-120b', 'gpt-oss-20b']) {
      expect(w.calls.filter((c) => c.model === model), model).toHaveLength(3);
    }
    const file = (await w.answerFile('page', NEW_HASH))!;
    expect(file.done).toBe(true);
    expect(file.results.every((r) => r.errors.length > 0)).toBe(true);

    p = (await w.published())!;
    expect(p.page).toMatchObject({ status: 'failed', models: [] });
    expect(p.segments).toEqual(oldTimeline);
    expect(doubtsAt(p, QUIET + 3 * 60 * MINUTE).map((d) => d.title).sort()).toEqual(["Couldn't read WSDOT's latest update", 'Usual hours not listed']);
    expect(await current(w)).toMatchObject({ verdict: 'uncertain', shown: null });

    expect(w.emails).toHaveLength(1);
    expect(w.emails[0].subject).toBe("I-5 express lanes: Couldn't read WSDOT's update");
    expect(w.emails[0].body).toContain(`No model could read ${PAGE_NAME}`);
    expect(w.emails[0].body).toContain('gpt-oss-20b, call 3: failed checks');

    const health = JSON.parse((await w.get('/healthcheck')).body);
    expect(health.checks.find((c: { name: string }) => c.name === 'LLM reading')).toMatchObject({
      ok: false,
      detail: `couldn't read page ${NEW_HASH.slice(0, 8)}`,
    });
  });

  it('uses a correction written to override.json', async () => {
    const w = await afterOldPage(QUIET, (model, doc, n) => (doc === NEW ? 'not json' : approved(model, doc, n)));
    for (let i = 0; i <= 3; i++) await w.tick(QUIET + i * 15 * MINUTE);
    expect((await w.published())!.page?.status).toBe('failed');
    w.emails.splice(0);

    await w.store.put(KEYS.override('page', NEW_HASH), JSON.stringify(approvedAnswer(NEW)));
    await w.settle();
    const p = (await w.published())!;
    expect(p.page).toMatchObject({ status: 'answered', models: ['reviewed'] });
    expect(p.segments).toEqual(resolve({ now: w.now, page: approvedRead(NEW), alerts: [] }).segments);
    expect(p.doubts.map((d) => d.title).filter((t) => t.includes('latest update') || t === 'Usual hours not listed')).toEqual([]);
    // A correction that passes its checks goes on the log without an email
    expect(w.emails).toEqual([]);
    const entry = (await w.log()).at(-1)!;
    expect(entry.alarms).toEqual([]);
    expect(renderText(entry.blocks)).toContain('Using your correction (override.json).');
  });

  it('emails when a correction fails its checks, and logs each new upload', async () => {
    const w = await afterOldPage(QUIET, (model, doc, n) => (doc === NEW ? 'not json' : approved(model, doc, n)));
    for (let i = 0; i <= 3; i++) await w.tick(QUIET + i * 15 * MINUTE);
    w.emails.splice(0);
    const logged = (await w.log()).length;

    await w.store.put(KEYS.override('page', NEW_HASH), badOverride('first try'));
    await w.settle();
    expect(w.emails.map((e) => e.subject)).toEqual(['I-5 express lanes: Your correction fails its checks']);
    expect(w.emails[0].body).toContain('Check failed: ignored: line 9999 is not in the text');

    // Uploading the same file again isn't news. A fixed one is, and isn't emailed.
    await w.store.put(KEYS.override('page', NEW_HASH), badOverride('first try'));
    await w.settle();
    await w.store.put(KEYS.override('page', NEW_HASH), JSON.stringify(approvedAnswer(NEW)));
    await w.settle();
    expect(w.emails).toHaveLength(1);
    expect((await w.log()).slice(logged).map((e) => e.alarms.length)).toEqual([1, 0]);
  });
});

describe('every model overloaded', () => {
  it('shows "checking" on a first read, then gives up after 24 hours', async () => {
    const w = new World(QUIET);
    w.html = pageHtml(NEW);
    w.behavior = everyone(overloaded);
    await w.tick();
    let p = (await w.published())!;
    expect(p.page?.status).toBe('pending');
    expect(p.doubts.map((d) => d.title)).toEqual(["Checking WSDOT's latest update"]);
    expect(await current(w)).toMatchObject({ verdict: 'checking', shown: null });

    for (let t = QUIET + 15 * MINUTE; t <= QUIET + 24 * 60 * MINUTE; t += 15 * MINUTE) await w.tick(t);
    expect((await w.published())!.page?.status).toBe('pending');
    const calls = w.calls.length;
    await w.tick(QUIET + 24 * 60 * MINUTE + 15 * MINUTE);
    expect(w.calls.length).toBe(calls);
    p = (await w.published())!;
    expect(p.page?.status).toBe('failed');
    // Once when it's been an hour, once more when it gives up
    expect(w.emails.map((e) => [e.subject, e.at - QUIET])).toEqual([
      ["I-5 express lanes: WSDOT's update still isn't read", 75 * MINUTE],
      ["I-5 express lanes: Couldn't read WSDOT's update", 24 * 60 * MINUTE + 15 * MINUTE],
    ]);
    expect(w.emails[0].body).toContain(`${PAGE_NAME} is still unread 75 minutes after it appeared`);
    expect(w.emails[0].body).toContain('Not read yet, 75 minutes after it appeared.');
    // Cooldowns double, so a day of outage costs each model only a handful of calls
    for (const model of ['gemini-4-hydrogen', 'gpt-oss-120b']) {
      const n = w.calls.filter((c) => c.model === model).length;
      expect(n, model).toBeGreaterThan(2);
      expect(n, model).toBeLessThan(10);
    }
  });
});

describe('emails', () => {
  it('only go out when something needs a look', async () => {
    const w = await afterOldPage(QUIET);
    await w.tick(QUIET);
    expect((await w.published())!.page?.status).toBe('answered');
    expect(w.emails).toEqual([]);
    expect((await w.log()).at(-1)).toMatchObject({ title: '18 changes for drivers', alarms: [], emailed: false });
  });

  it(`stop after ${EMAILS_PER_DAY} a day, and say so in the last one`, async () => {
    const w = await afterOldPage(QUIET, (model, doc, n) => (doc === NEW ? 'not json' : approved(model, doc, n)));
    for (let i = 0; i <= 3; i++) await w.tick(QUIET + i * 15 * MINUTE);
    // Couldn't read it: the first email of the day
    expect(w.emails).toHaveLength(1);
    for (let i = 0; i < 20; i++) {
      await w.store.put(KEYS.override('page', NEW_HASH), badOverride(`try ${i}`));
      await w.settle();
    }
    expect(w.emails).toHaveLength(EMAILS_PER_DAY);
    expect((await w.publishState())!.emailsToday).toBe(EMAILS_PER_DAY);
    expect(w.emails.at(-1)!.body).toContain('This is the last email today.');
    expect(w.emails.slice(0, -1).some((e) => e.body.includes('last email'))).toBe(false);
    // Every try is still on the log
    const log = (await w.log()).filter((e) => e.title === 'Your correction fails its checks');
    expect(log.map((e) => e.emailed)).toEqual([...Array(EMAILS_PER_DAY - 1).fill(true), ...Array(20 - EMAILS_PER_DAY + 1).fill(false)]);

    w.now = seattleTime('2026-12-02T08:00');
    await w.store.put(KEYS.override('page', NEW_HASH), badOverride('next day'));
    await w.settle();
    expect(w.emails).toHaveLength(EMAILS_PER_DAY + 1);
  });

  it('keep account IDs from model errors off the public log', async () => {
    const limited = new ProviderError('rate-minute', 'HTTP 429: Rate limit reached for model in organization org_01abcdef on tokens per minute', 429);
    const w = await afterOldPage(QUIET, (model, doc, n) => (model.id === 'gpt-oss-120b' ? limited : approved(model, doc, n)));
    await w.tick(QUIET);
    const text = renderText((await w.log()).at(-1)!.blocks);
    expect(text).toContain('organization org_… on tokens');
    expect(text).not.toContain('org_01abcdef');
  });

  it('show the whole page with line numbers, marking what changed since the last version', async () => {
    const first = new World(QUIET - 120 * MINUTE);
    first.html = pageHtml(OLD);
    await first.tick();
    expect(renderText((await first.log())[0].blocks)).toContain('The whole page\n\nThe server has no earlier version to compare.');

    const w = await afterOldPage(QUIET);
    await w.tick(QUIET);
    const { blocks } = (await w.log()).at(-1)!;
    const [body, html] = [renderText(blocks), renderHtml(blocks)];
    expect(body).toContain(`What changed since the last version (${documentHash(OLD).slice(0, 8)})`);
    const lines = numberedLines(DOCUMENTS[NEW].text);
    // Every line of the new version is there with its number, then a summary
    lines.forEach((text, i) => expect(body).toMatch(new RegExp(`^ +(\\d+ +)?${i + 1} [ +] ${escape(text)}$`, 'm')));
    expect(body).toMatch(/^ {2}Lines added: (none|[\d, -]+)$/m);
    expect(body).toMatch(/^ {2}Lines removed: (none|[\d, -]+ \(old line numbers\))$/m);
    expect(body).toMatch(/^ {2}Lines modified: (none|\d.*)$/m);
    expect(html).toContain('Lines modified:</span>');
    // What the models read and left out are collapsed in mail apps that support it
    expect(html).toMatch(/<details[^>]*><summary[^>]*>What the models read \(weekly schedule, \d+ notices?\)<\/summary>/);
    expect(html).toMatch(/<details[^>]*><summary[^>]*>Lines the models left out \(\d+\)<\/summary>/);
    expect(html).not.toMatch(/<details[^>]* open/);
    // Each model call on its own line, under the run it was in
    expect(body).toMatch(/^Run at Tue, Dec 1 12:00 PM$/m);
  });
});

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

describe('documentDiff', () => {
  it('pairs removed and added lines that read alike as modified, marking the words that changed', () => {
    const before = ['# Closures', '- Friday, Dec. 4', '- Wednesday, Dec. 2', 'Visit the project page.'];
    const after = ['# Closures', '- Friday, Dec. 4', '- Friday, Dec. 11', '- Wednesday, Dec. 2 (lanes close at 10 p.m.)', '- Thursday, Dec. 3', 'See the map.'];
    const d = documentDiff(before, after);
    expect(d.modified).toEqual([{ old: 3, new: 4 }]);
    expect(d.added).toEqual([3, 5, 6]);
    expect(d.removed).toEqual([4]);
    const modified = d.rows.find((r) => r.op === '+' && r.new === 4)!;
    expect(modified.words!.filter((p) => p.changed).map((p) => p.text).join('')).toBe('(lanes close at 10 p.m.)');
    expect(d.rows.find((r) => r.op === '-' && r.old === 3)!.words!.some((p) => p.changed)).toBe(false);
    expect(d.rows.map((r) => [r.op, r.old, r.new])).toEqual([
      [' ', 1, 1],
      [' ', 2, 2],
      ['-', 3, null],
      ['-', 4, null],
      ['+', null, 3],
      ['+', null, 4],
      ['+', null, 5],
      ['+', null, 6],
    ]);
  });

  it('keeps every line, numbering the new version, with removals before additions', () => {
    expect(lineDiff(['a', 'b', 'c', 'd'], ['a', 'B', 'c', 'd', 'e'])).toEqual([
      { op: ' ', text: 'a', n: 1 },
      { op: '-', text: 'b', n: null },
      { op: '+', text: 'B', n: 2 },
      { op: ' ', text: 'c', n: 3 },
      { op: ' ', text: 'd', n: 4 },
      { op: '+', text: 'e', n: 5 },
    ]);
    expect(lineDiff([], ['x'])).toEqual([{ op: '+', text: 'x', n: 1 }]);
    expect(lineDiff(['x'], [])).toEqual([{ op: '-', text: 'x', n: null }]);
  });
});

describe('renderHtml', () => {
  it("escapes text, makes links clickable, and leaves text and page colors to the mail app's own theme", () => {
    const html = renderHtml([
      { kind: 'para', line: ['a <b> & ', { text: 'https://example.com/?a=1&b=2', link: 'https://example.com/?a=1&b=2' }] },
      { kind: 'diff', diff: documentDiff(['one'], ['one', 'two']), compared: true },
    ]);
    expect(html).toContain('a &lt;b&gt; &amp; <a href="https://example.com/?a=1&amp;b=2">');
    expect(html).toContain('<meta name="color-scheme" content="light dark">');
    expect(html).not.toMatch(/[^-]color: #(fff|000)|background(-color)?: #/i);
    expect(html).toContain('rgba(46, 160, 67, 0.16)');
  });
});

describe('WSDOT outages', () => {
  it("keeps the last timeline when WSDOT's page is down, and warns once it's 2 hours old", async () => {
    const w = await afterOldPage(QUIET);
    w.travelTimes = travelTimes(QUIET, 18, 0);
    await w.tick(QUIET);
    const before = (await w.published())!;
    expect((await w.get('/healthcheck')).statusCode).toBe(200);

    w.pageError = "WSDOT's page returned HTTP 503";
    await w.tick(QUIET + 15 * MINUTE);
    expect((await w.published())!.segments).toEqual(before.segments);
    const health = await w.get('/healthcheck');
    expect(health.statusCode).toBe(503);
    expect(JSON.parse(health.body).checks.find((c: { name: string }) => c.name === "WSDOT's page")).toMatchObject({
      ok: false,
      detail: "WSDOT's page returned HTTP 503",
    });
    expect((await current(w, QUIET + 100 * MINUTE)).concerns).toEqual([]);
    const late = await current(w, QUIET + 130 * MINUTE);
    expect(late.verdict).toBe('uncertain');
    expect(late.concerns[0].title).toBe('Data is 2h 10m old');
    expect(late.concerns[0].detail).toContain("WSDOT's page returned HTTP 503");
  });

  it("saves a page that's lost its usual parts, instead of reading it", async () => {
    const w = await afterOldPage(QUIET);
    w.html = '<html><body><h1>We moved!</h1></body></html>';
    await w.tick(QUIET);
    expect(await w.store.get('unreadable.html')).toContain('We moved!');
    expect(w.calls).toEqual([]);
    expect((await w.active())!.page?.hash).toBe(documentHash(OLD));
  });
});

describe("WSDOT's travel time sensors", () => {
  const at = seattleTime('2026-12-01T15:00'); // should be northbound

  it('agree with the timeline', async () => {
    const w = await afterOldPage(at);
    w.travelTimes = travelTimes(at, 18, 0);
    await w.tick(at);
    expect(await current(w)).toMatchObject({ verdict: 'confident', shown: 'northbound', concerns: [] });
  });

  it('show the other direction', async () => {
    const w = await afterOldPage(at);
    w.travelTimes = travelTimes(at, 0, 22);
    await w.tick(at);
    const c = await current(w);
    expect(c.verdict).toBe('uncertain');
    expect(c.concerns.map((x: { title: string }) => x.title)).toEqual(["WSDOT's sensors show southbound traffic"]);
  });

  it('measure nothing while the lanes should be open', async () => {
    const w = await afterOldPage(at);
    w.travelTimes = travelTimes(at, 0, 0);
    await w.tick(at);
    expect((await current(w)).concerns.map((x: { title: string }) => x.title)).toEqual(['No traffic measured']);
  });

  it('are ignored for half an hour after a switch', async () => {
    const switched = seattleTime('2026-12-01T11:20'); // southbound until 11, northbound from 11:15
    const w = await afterOldPage(switched);
    w.travelTimes = travelTimes(switched, 0, 22);
    await w.tick(switched);
    expect(await current(w)).toMatchObject({ verdict: 'confident', shown: 'northbound' });
  });

  it('keep a day of readings', async () => {
    const w = await afterOldPage(at);
    for (let i = 0; i < 3; i++) {
      w.travelTimes = travelTimes(at + i * 15 * MINUTE, 18, 0);
      await w.tick(at + i * 15 * MINUTE);
    }
    await w.tick(at + 40 * MINUTE); // same reading again
    const history = await getJson<unknown[]>(w.store, KEYS.sensorHistory('2026-12-01'));
    expect(history).toHaveLength(3);
  });
});

describe('cameras', () => {
  const FEED = cameraFeed();

  it('are read once a day and served with the status', async () => {
    const w = await afterOldPage(QUIET);
    let reads = 0;
    const fetchCameras = w.wsdot.cameras;
    w.wsdot.cameras = async () => {
      reads++;
      return fetchCameras();
    };
    // The first read was two hours before QUIET
    await w.tick(QUIET);
    await w.tick(QUIET + 15 * MINUTE);
    await w.tick(QUIET + 21 * 60 * MINUTE);
    expect(reads).toBe(0);
    await w.tick(QUIET + 22 * 60 * MINUTE);
    expect(reads).toBe(1);
    const status = JSON.parse(String(((await w.get('/status')) as { body: string }).body));
    expect(status.cameras).toHaveLength(52);
    expect(status.cameras[0].name).toBe('Yesler Way');
  });

  it('keep the last list and try again next run when WSDOT has none', async () => {
    const w = await afterOldPage(QUIET);
    await w.tick(QUIET);
    w.cameras = [];
    await w.tick(QUIET + 24 * 60 * MINUTE);
    const state = await getJson<RefreshState>(w.store, KEYS.refresh);
    expect(state?.camerasError).toBe('No express lane cameras in the response');
    expect(await getJson<unknown[]>(w.store, KEYS.cameras)).toHaveLength(52);
    w.cameras = FEED;
    await w.tick(QUIET + 24 * 60 * MINUTE + 15 * MINUTE);
    expect((await getJson<RefreshState>(w.store, KEYS.refresh))?.camerasError).toBeNull();
  });

  it('fail the health check when the list is a day and a half old', async () => {
    const w = await afterOldPage(QUIET);
    await w.tick(QUIET);
    w.cameras = [];
    for (let t = QUIET + 24 * 60 * MINUTE; t <= QUIET + 36 * 60 * MINUTE; t += 60 * MINUTE) await w.tick(t);
    const health = JSON.parse((await w.get('/healthcheck')).body);
    expect(health.checks.find((c: { name: string }) => c.name === 'WSDOT cameras')).toEqual({
      name: 'WSDOT cameras',
      ok: false,
      detail: 'No express lane cameras in the response',
    });
  });
});

describe('the API', () => {
  let w: World;
  beforeEach(async () => {
    w = await afterOldPage(QUIET);
    w.travelTimes = travelTimes(QUIET, 18, 0);
    await w.tick(QUIET);
  });

  it.each(['/status', '/log', '/healthcheck', '/badge.svg', '/icon.svg', '/nope'])('%s is open to any site and kept out of search results', async (path) => {
    const res = await w.get(path);
    expect(res.headers['Access-Control-Allow-Origin']).toBe('*');
    expect(res.headers['X-Robots-Tag']).toBe('noindex');
  });

  it('redirects / to the page', async () => {
    const res = await w.get('/');
    expect(res.statusCode).toBe(302);
    expect(res.headers.Location).toBe('https://andrewmacheret.com/projects/i5/');
  });

  it('serves /status with the timeline and what it means right now', async () => {
    const res = await w.get('/status');
    expect(res.statusCode).toBe(200);
    expect(res.headers['Cache-Control']).toBe('public, max-age=60');
    const body = JSON.parse(res.body);
    expect(body.published.page.hash).toBe(NEW_HASH);
    expect(body.current).toMatchObject({ verdict: 'confident', shown: 'northbound', nextText: 'Closes at 11:00 PM' });
    expect(body.live).toMatchObject({ northbound: 18, southbound: 0 });
  });

  it('serves /healthcheck uncached', async () => {
    const res = await w.get('/healthcheck');
    expect(res.statusCode).toBe(200);
    expect(res.headers['Cache-Control']).toBe('no-store');
    const body = JSON.parse(res.body);
    expect(body.status).toBe('ok');
    expect(body.checks.map((c: { name: string }) => c.name)).toEqual([
      'Refresh schedule',
      "WSDOT's page",
      'WSDOT alerts',
      'WSDOT travel times',
      'WSDOT cameras',
      'Timeline',
      'LLM reading',
      'Models',
    ]);
  });

  it('serves badges with an ETag, and 304 when nothing changed', async () => {
    const res = await w.get('/badge.svg');
    expect(res.statusCode).toBe(200);
    expect(res.headers['Content-Type']).toBe('image/svg+xml; charset=utf-8');
    expect(res.body).toContain('aria-label="I-5 express lanes: northbound until 11 PM"');
    const again = await w.get('/badge.svg', { 'if-none-match': res.headers.ETag });
    expect(again.statusCode).toBe(304);
    expect(again.body).toBe('');
    const square = await w.get('/badge.svg', {}, { style: 'flat-square', label: 'I-5', time: 'false' });
    expect(square.headers.ETag).not.toBe(res.headers.ETag);
  });

  it('serves icons in sizes from 12 to 256', async () => {
    expect((await w.get('/icon.svg', {}, { size: '1000' })).body).toContain('height="256"');
    expect((await w.get('/icon.svg', {}, { size: '1' })).body).toContain('height="12"');
  });

  it('answers preflights and refuses writes', async () => {
    const pre = (await w.api({ rawPath: '/status', requestContext: { http: { method: 'OPTIONS' } } })) as { statusCode: number };
    expect(pre.statusCode).toBe(204);
    const post = (await w.api({ rawPath: '/status', requestContext: { http: { method: 'POST' } } })) as { statusCode: number };
    expect(post.statusCode).toBe(405);
  });

  it('serves 404 for anything else', async () => {
    expect((await w.get('/nope')).statusCode).toBe(404);
    expect((await w.get('/log/1234567890123')).statusCode).toBe(404);
  });

  it('serves the latest log entry at /log, and each one at /log/<id> with the ones before and after', async () => {
    const log = await w.log();
    expect(log.length).toBeGreaterThan(1);
    const latest = await w.get('/log');
    expect(latest.statusCode).toBe(200);
    expect(latest.headers['Cache-Control']).toBe('public, max-age=60');
    const body = JSON.parse(latest.body);
    expect(body.entry.id).toBe(log.at(-1)!.id);
    expect(body).toMatchObject({ next: null, previous: { id: log.at(-2)!.id }, latest: { id: log.at(-1)!.id } });

    const first = JSON.parse((await w.get(`/log/${log[0].id}`)).body);
    expect(first.entry).toEqual(log[0]);
    expect(first).toMatchObject({ previous: null, next: { id: log[1].id, title: log[1].title }, latest: { id: log.at(-1)!.id } });
  });
});
