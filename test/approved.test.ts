import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BUILT_IN_SCHEDULE, type LaneStatus, type Published } from '../src/core/models.ts';
import { doubtsAt, doubtsBetween, segmentAt, statusAt } from '../src/core/timeline.ts';
import { checkAnswer } from '../src/llm/answer.ts';
import { effectsOf, statusAt as decide, resolve, toSchedule } from '../src/timeline/resolve.ts';
import { approvedAnswer, approvedRead, DOCUMENTS, seattleTime } from './support.ts';

// Every saved page version and alert has a hand-checked answer in test/answers.
// These tests pin down what the server publishes for each one.

const NAMES = Object.keys(DOCUMENTS);
const PAGES = NAMES.filter((n) => n.startsWith('page-'));

/** What the server publishes right after reading a page version */
const publishPage = (name: string, now = DOCUMENTS[name].fetchedAt, alerts: string[] = []): Published =>
  resolve({ now, page: approvedRead(name), alerts: alerts.map((a) => approvedRead(a)) });

const at = (p: Published, s: string): LaneStatus => statusAt(p, seattleTime(s));
const titlesAt = (p: Published, s: string) => doubtsAt(p, seattleTime(s)).map((d) => d.title);

describe('approved answers', () => {
  it('exist for every saved document and nothing else', () => {
    const files = readdirSync(new URL('./answers/', import.meta.url)).map((f) => f.replace(/\.json$/, ''));
    expect(files.sort()).toEqual([...NAMES].sort());
  });

  it.each(NAMES)('%s passes the checks', (name) => {
    expect(checkAnswer(DOCUMENTS[name], approvedAnswer(name)).errors).toEqual([]);
  });
});

describe('answers real models got wrong', () => {
  const dir = new URL('./bad-answers/', import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith('.json'));

  it('cover each kind of mistake the checks catch', () => {
    const errors = files.flatMap((f) => JSON.parse(readFileSync(new URL(f, dir), 'utf8')).errors as string[]).join('\n');
    expect(errors).toMatch(/in no entry and not ignored/);
    expect(errors).toMatch(/can't be ignored/);
    expect(errors).toMatch(/more than a year from the fetch date/);
    expect(errors).toMatch(/rule 8/);
  });

  it.each(files)('%s still fails with the same errors', (f) => {
    const bad = JSON.parse(readFileSync(new URL(f, dir), 'utf8'));
    expect(checkAnswer(DOCUMENTS[bad.document], bad.answer).errors).toEqual(bad.errors);
  });
});

describe('timelines from every page version', () => {
  it.each(PAGES)('%s is well formed and matches the notices', (name) => {
    const p = publishPage(name);
    expect(p.segments[0].start).toBe(p.horizon.start);
    expect(p.segments.at(-1)!.end).toBe(p.horizon.end);
    for (let i = 1; i < p.segments.length; i++) {
      expect(p.segments[i].start).toBe(p.segments[i - 1].end);
      expect(p.segments[i].status).not.toBe(p.segments[i - 1].status);
    }
    expect(p.segments.some((s) => s.status === 'unknown')).toBe(false);
    for (const d of p.doubts) {
      expect(d.end).toBeGreaterThan(d.start);
      expect(d.title).not.toBe('');
    }
    expect(p.page?.status).toBe('answered');
    expect(p.page?.models).toEqual(['model-a', 'model-b']);
    expect(p.doubts.filter((d) => d.source === 'models')).toEqual([]);

    // Every 15 minutes, the merged segments agree with the notice that decides that moment
    const answer = approvedAnswer(name);
    const schedule = answer.schedule ? toSchedule(answer.schedule) : BUILT_IN_SCHEDULE;
    const effects = effectsOf(answer, 0);
    for (let t = p.horizon.start + 7 * 60_000; t < p.horizon.end; t += 15 * 60_000) {
      expect(segmentAt(p, t)?.status, new Date(t).toISOString()).toBe(decide(t, effects, schedule).status);
    }
  });
});

describe('spot checks against what WSDOT announced', () => {
  it('Seattle Marathon and Thanksgiving 2021', () => {
    const p = publishPage('page-20211128105750', seattleTime('2021-11-25T12:00'));
    expect(at(p, '2021-11-26T06:00')).toBe('closed'); // Friday on weekend hours
    expect(at(p, '2021-11-26T09:00')).toBe('southbound');
    expect(at(p, '2021-11-28T09:00')).toBe('closed'); // marathon delays the 8 a.m. opening
    expect(at(p, '2021-11-28T10:30')).toBe('southbound');
    expect(at(p, '2021-11-28T14:00')).toBe('northbound');
    expect(at(p, '2021-11-29T19:30')).toBe('northbound');
    expect(at(p, '2021-11-29T20:30')).toBe('closed'); // 8 p.m. early closing
    expect(at(p, '2021-11-30T20:30')).toBe('northbound'); // Nov. 30 isn't listed
  });

  it('early closings through Thanksgiving 2022', () => {
    const p = publishPage('page-20221112215623');
    expect(at(p, '2022-11-17T20:30')).toBe('closed');
    expect(at(p, '2022-11-18T20:30')).toBe('northbound');
    expect(at(p, '2022-11-24T06:00')).toBe('closed');
    expect(at(p, '2022-11-24T09:00')).toBe('southbound');
    expect(at(p, '2022-11-24T15:00')).toBe('northbound');
  });

  it('winter weather in Dec. 2022, with no set end', () => {
    const p = publishPage('page-20221203161020');
    expect(at(p, '2022-12-04T03:00')).toBe('southbound'); // overnight, normally closed
    expect(at(p, '2022-12-05T10:30')).toBe('southbound');
    expect(at(p, '2022-12-05T12:00')).toBe('northbound');
    expect(titlesAt(p, '2022-12-05T12:00')).toContain('Southbound for winter weather: might last longer');
    expect(at(p, '2022-12-05T20:30')).toBe('closed');
  });

  it('one overnight opening, written as "April 22 - 23"', () => {
    const p = publishPage('page-20240414134656');
    expect(at(p, '2024-04-23T02:00')).toBe('northbound');
    expect(at(p, '2024-04-24T02:00')).toBe('closed');
    expect(at(p, '2024-04-24T22:00')).toBe('closed');
    expect(at(p, '2024-04-25T22:00')).toBe('closed');
    expect(at(p, '2024-04-26T22:00')).toBe('northbound');
  });

  it('Fourth of July 2026 and northbound around the clock from July 10', () => {
    const p = publishPage('page-20260628120052');
    expect(at(p, '2026-07-03T23:30')).toBe('closed');
    expect(at(p, '2026-07-04T23:30')).toBe('northbound'); // open until midnight
    expect(at(p, '2026-07-05T00:30')).toBe('closed');
    expect(at(p, '2026-07-08T22:00')).toBe('southbound');
    expect(at(p, '2026-07-08T23:30')).toBe('closed');
    expect(at(p, '2026-07-11T09:00')).toBe('northbound');
    expect(at(p, '2026-08-01T03:00')).toBe('northbound');
    expect(titlesAt(p, '2026-07-10T22:00')).toContain('Northbound around the clock: start time is approximate');
  });

  it('warns about a holiday with no notice only once it is 2 days away', () => {
    // July 4, 2026 is a Saturday, so the holiday is observed Friday, July 3
    const holiday = (now: string) =>
      doubtsBetween(publishPage('page-20260628120052', seattleTime(now)), seattleTime('2026-07-03T00:00'), seattleTime('2026-07-04T00:00'))
        .filter((d) => d.source === 'holiday');
    expect(holiday('2026-06-28T12:00')).toEqual([]);
    expect(holiday('2026-07-01T12:00').map((d) => d.title)).toEqual(['No word yet on Independence Day']);
  });

  it('the page up now, the day after Thanksgiving 2026', () => {
    const p = publishPage('page-20261127230800', undefined, ['alert-20261127230000-727762']);
    expect(at(p, '2026-11-30T20:30')).toBe('northbound');
    expect(at(p, '2026-11-30T21:30')).toBe('closed');
    expect(at(p, '2026-12-01T21:30')).toBe('northbound');
    expect(at(p, '2026-12-05T12:00')).toBe('closed'); // weekend-long closure
    expect(at(p, '2026-12-07T04:30')).toBe('closed');
    expect(at(p, '2026-12-07T06:00')).toBe('southbound');
    expect(at(p, '2026-12-07T21:30')).toBe('closed');
    expect(titlesAt(p, '2026-12-04T22:00')).toContain('Weekend-long full closure: start time is approximate');
    // The page says nothing about Thanksgiving weekend
    expect(doubtsAt(p, p.publishedAt).some((d) => d.source === 'holiday')).toBe(true);
    expect(p.notices.some((n) => n.source === 'alert')).toBe(true);
  });

  it('Revive I-5 ending, with no usual hours listed', () => {
    const p = publishPage('page-20261027205557');
    expect(at(p, '2026-10-28T03:00')).toBe('northbound');
    expect(at(p, '2026-11-02T03:00')).toBe('northbound');
    expect(at(p, '2026-11-03T03:00')).toBe('closed');
    expect(at(p, '2026-11-03T08:00')).toBe('southbound');
    const later = titlesAt(p, '2026-11-03T08:00');
    expect(later).toContain('Northbound around the clock: might last longer');
    expect(later).toContain('Usual hours not listed');
    // One warning from Nov. 2 on, not one per stretch of the built-in schedule
    expect(p.doubts.filter((d) => d.title === 'Usual hours not listed' && d.end > seattleTime('2026-11-02T05:00'))).toEqual([
      expect.objectContaining({ start: seattleTime('2026-11-02T05:00'), end: p.horizon.end }),
    ]);
  });

  it('northbound around the clock through June 8, 2026', () => {
    const p = publishPage('page-20260503071245');
    expect(at(p, '2026-05-10T03:00')).toBe('northbound');
    expect(at(p, '2026-06-07T09:00')).toBe('northbound');
    expect(at(p, '2026-06-09T09:00')).toBe('southbound');
  });
});
