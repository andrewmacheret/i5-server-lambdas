import { describe, expect, it } from 'vitest';
import * as Format from '../src/core/format.ts';
import { holidays, holidaysBetween } from '../src/core/holidays.ts';
import type { Doubt, LiveReading, Published, Segment, ServerStatus } from '../src/core/models.ts';
import * as Seattle from '../src/core/seattle.ts';
import { makeSnapshot, nextText } from '../src/core/snapshot.ts';
import { daySegments, doubtsAt, lastChange, statusAt, upcomingChanges } from '../src/core/timeline.ts';
import { assess, liveConcerns, liveReadingStatus, MAX_AGE, shown } from '../src/core/trust.ts';

const t = (s: string) => Seattle.instant(s.slice(0, 10), Number(s.slice(11, 13)) * 60 + Number(s.slice(14, 16)));
const seg = (start: string, end: string, status: Segment['status']): Segment => ({ start: t(start), end: t(end), status });

/** A small published timeline around Wed, Nov 18, 2026 */
function published(extra: Partial<Published> = {}): Published {
  return {
    publishedAt: t('2026-11-18T08:00'),
    horizon: { start: t('2026-11-17T00:00'), end: t('2026-11-20T00:00') },
    schedule: null,
    segments: [
      seg('2026-11-17T00:00', '2026-11-17T05:00', 'closed'),
      seg('2026-11-17T05:00', '2026-11-17T11:00', 'southbound'),
      seg('2026-11-17T11:00', '2026-11-17T11:15', 'closed'),
      seg('2026-11-17T11:15', '2026-11-17T23:00', 'northbound'),
      seg('2026-11-17T23:00', '2026-11-18T05:00', 'closed'),
      seg('2026-11-18T05:00', '2026-11-18T11:00', 'southbound'),
      seg('2026-11-18T11:00', '2026-11-18T11:15', 'closed'),
      seg('2026-11-18T11:15', '2026-11-18T21:00', 'northbound'),
      seg('2026-11-18T21:00', '2026-11-19T05:00', 'closed'),
      seg('2026-11-19T05:00', '2026-11-20T00:00', 'southbound'),
    ],
    doubts: [],
    notices: [],
    page: { kind: 'page', hash: 'abc', firstSeen: t('2026-11-18T07:00'), models: ['m'], status: 'answered', link: null },
    alerts: [],
    ...extra,
  };
}

const status = (now: number, extra: Partial<ServerStatus> = {}): ServerStatus => ({
  published: published(),
  fetchedAt: now - 5 * 60_000,
  checkedAt: now - 5 * 60_000,
  error: null,
  live: null,
  ...extra,
});

const doubt = (start: string, end: string, extra: Partial<Doubt> = {}): Doubt => ({
  start: t(start),
  end: t(end),
  title: 'A doubt',
  detail: 'Why',
  link: null,
  source: 'page',
  ...extra,
});

describe('times in words', () => {
  const now = t('2026-11-18T12:00'); // a Wednesday

  it('say the day only when it is not today', () => {
    expect(Format.when(t('2026-11-18T21:00'), now)).toBe('9:00 PM');
    expect(Format.when(t('2026-11-19T05:00'), now)).toBe('5:00 AM tomorrow');
    expect(Format.when(t('2026-11-24T08:00'), now)).toBe('8:00 AM Tue');
  });

  it('give the date once it is a week or more away, so "Fri" is never ambiguous', () => {
    expect(Format.when(t('2026-11-25T08:00'), now)).toBe('8:00 AM Wed, Nov 25');
    expect(Format.when(t('2027-01-01T00:00'), now)).toBe('12:00 AM Fri, Jan 1');
    expect(Format.when(t('2026-11-10T08:00'), now)).toBe('8:00 AM Tue, Nov 10');
  });
});

describe('timeline lookups', () => {
  const p = published();

  it('finds the status at a moment, unknown outside the timeline', () => {
    expect(statusAt(p, t('2026-11-18T05:00'))).toBe('southbound');
    expect(statusAt(p, t('2026-11-18T04:59'))).toBe('closed');
    expect(statusAt(p, t('2026-11-18T21:00'))).toBe('closed');
    expect(statusAt(p, t('2026-11-16T12:00'))).toBe('unknown');
    expect(statusAt(p, t('2026-11-20T00:00'))).toBe('unknown');
  });

  it('lists the next changes, ending with unknown at the end of the timeline', () => {
    expect(upcomingChanges(p, t('2026-11-18T12:00'), 3)).toEqual([
      { at: t('2026-11-18T21:00'), to: 'closed' },
      { at: t('2026-11-19T05:00'), to: 'southbound' },
      { at: t('2026-11-20T00:00'), to: 'unknown' },
    ]);
    expect(upcomingChanges(p, t('2026-11-18T12:00'), 1)).toEqual([{ at: t('2026-11-18T21:00'), to: 'closed' }]);
  });

  it('finds the last change', () => {
    expect(lastChange(p, t('2026-11-18T12:00'))).toBe(t('2026-11-18T11:15'));
    expect(lastChange(p, t('2026-11-17T01:00'))).toBeNull();
  });

  it('draws a day in wall clock minutes', () => {
    expect(daySegments(p, '2026-11-18')).toEqual([
      { start: 0, end: 300, status: 'closed' },
      { start: 300, end: 660, status: 'southbound' },
      { start: 660, end: 675, status: 'closed' },
      { start: 675, end: 1260, status: 'northbound' },
      { start: 1260, end: 1440, status: 'closed' },
    ]);
    expect(daySegments(p, '2026-11-20')).toEqual([{ start: 0, end: 1440, status: 'unknown' }]);
    expect(daySegments(p, '2026-11-16')).toEqual([{ start: 0, end: 1440, status: 'unknown' }]);
  });

  it('fits fall back and spring forward days into 24 hours', () => {
    for (const day of ['2026-11-01', '2027-03-14']) {
      const q = published({
        horizon: { start: Seattle.startOfDay(day), end: Seattle.startOfDay(Seattle.addDays(day, 1)) },
        segments: [
          { start: Seattle.startOfDay(day), end: Seattle.instant(day, 8 * 60), status: 'closed' },
          { start: Seattle.instant(day, 8 * 60), end: Seattle.startOfDay(Seattle.addDays(day, 1)), status: 'southbound' },
        ],
      });
      const d = daySegments(q, day);
      expect(d[0].start).toBe(0);
      expect(d.at(-1)!.end).toBe(1440);
      expect(d).toEqual([
        { start: 0, end: 480, status: 'closed' },
        { start: 480, end: 1440, status: 'southbound' },
      ]);
    }
  });

  it('finds doubts at a moment', () => {
    const q = published({ doubts: [doubt('2026-11-18T20:00', '2026-11-18T22:00')] });
    expect(doubtsAt(q, t('2026-11-18T21:00'))).toHaveLength(1);
    expect(doubtsAt(q, t('2026-11-18T22:00'))).toHaveLength(0);
  });
});

describe('assess', () => {
  const now = t('2026-11-18T12:00');

  it('is confident with fresh data and no doubts', () => {
    const a = assess(status(now), now);
    expect(a).toEqual({ verdict: 'confident', scheduled: 'northbound', concerns: [] });
    expect(shown(a)).toBe('northbound');
  });

  it("isn't confident when nothing has been published", () => {
    const a = assess(status(now, { published: null }), now);
    expect(a.verdict).toBe('uncertain');
    expect(a.scheduled).toBe('unknown');
    expect(shown(a)).toBeNull();
  });

  it("isn't confident when the page hasn't been read in 2 hours", () => {
    const a = assess(status(now, { fetchedAt: now - MAX_AGE - 60_000, error: 'WSDOT returned HTTP 503' }), now);
    expect(a.verdict).toBe('uncertain');
    expect(a.concerns[0].title).toBe('Data is 2h 1m old');
    expect(a.concerns[0].detail).toContain('WSDOT returned HTTP 503');
  });

  it('notices a device clock that is behind', () => {
    const a = assess(status(now, { fetchedAt: now + 10 * 60_000 }), now);
    expect(a.concerns.map((c) => c.title)).toContain("This device's clock is off");
  });

  it("isn't confident outside the timeline", () => {
    const later = t('2026-11-20T12:00');
    const a = assess(status(later), later);
    expect(a.verdict).toBe('uncertain');
    expect(a.concerns.map((c) => c.title)).toContain('No schedule for today');
  });

  it('shows the server doubts that apply now', () => {
    const p = published({ doubts: [doubt('2026-11-18T11:00', '2026-11-18T13:00', { title: 'Approximate' })] });
    const a = assess(status(now, { published: p }), now);
    expect(a.verdict).toBe('uncertain');
    expect(a.concerns).toEqual([expect.objectContaining({ title: 'Approximate', checking: false })]);
  });

  it('says checking when the only doubts are a document being read', () => {
    const p = published({ doubts: [doubt('2026-11-18T11:00', '2026-11-20T00:00', { checking: true })] });
    expect(assess(status(now, { published: p }), now).verdict).toBe('checking');
    const q = published({ doubts: [doubt('2026-11-18T11:00', '2026-11-20T00:00', { checking: true }), doubt('2026-11-18T11:00', '2026-11-18T13:00')] });
    expect(assess(status(now, { published: q }), now).verdict).toBe('uncertain');
  });
});

describe('live sensors', () => {
  const reading = (at: string, northbound: number | null, southbound: number | null): LiveReading => ({ at: t(at), northbound, southbound });
  const concerns = (now: string, live: LiveReading) => liveConcerns(status(t(now), { live }), t(now));

  it('reads which way traffic is moving', () => {
    expect(liveReadingStatus(reading('2026-11-18T12:00', 23, 0))).toBe('northbound');
    expect(liveReadingStatus(reading('2026-11-18T12:00', 0, 19))).toBe('southbound');
    expect(liveReadingStatus(reading('2026-11-18T12:00', null, 0))).toBe('none');
    expect(liveReadingStatus(reading('2026-11-18T12:00', 23, 19))).toBe('both');
  });

  it('agrees quietly with the timeline', () => {
    expect(concerns('2026-11-18T14:00', reading('2026-11-18T13:55', 23, 0))).toEqual([]);
  });

  it('flags traffic going the other way', () => {
    const c = concerns('2026-11-18T14:00', reading('2026-11-18T13:55', 0, 19));
    expect(c).toEqual([expect.objectContaining({ title: "WSDOT's sensors show southbound traffic", checking: false })]);
    expect(c[0].detail).toContain('should be northbound');
    expect(assess(status(t('2026-11-18T14:00'), { live: reading('2026-11-18T13:55', 0, 19) }), t('2026-11-18T14:00')).verdict).toBe('uncertain');
  });

  it('flags no traffic while the lanes should be open', () => {
    expect(concerns('2026-11-18T14:00', reading('2026-11-18T13:55', 0, 0))).toEqual([expect.objectContaining({ title: 'No traffic measured' })]);
  });

  it('flags traffic while the lanes should be closed', () => {
    expect(concerns('2026-11-19T02:00', reading('2026-11-19T01:55', 21, 0))).toEqual([
      expect.objectContaining({ title: "WSDOT's sensors show northbound traffic" }),
    ]);
    expect(concerns('2026-11-19T02:00', reading('2026-11-19T01:55', 0, 0))).toEqual([]);
  });

  it('ignores readings soon after a switch, since the sensors lag', () => {
    // The lanes closed early at 9 p.m., and the sensors still see the last northbound trips
    expect(concerns('2026-11-18T21:20', reading('2026-11-18T21:15', 23, 0))).toEqual([]);
    expect(concerns('2026-11-18T21:40', reading('2026-11-18T21:35', 23, 0))).toHaveLength(1);
  });

  it('ignores old readings, readings from the future, and "both"', () => {
    expect(concerns('2026-11-18T14:00', reading('2026-11-18T13:00', 0, 19))).toEqual([]);
    expect(concerns('2026-11-18T14:00', reading('2026-11-18T14:20', 0, 19))).toEqual([]);
    expect(concerns('2026-11-18T14:00', reading('2026-11-18T13:55', 23, 19))).toEqual([]);
  });
});

describe('snapshot', () => {
  it('works out the next change and doubtful days', () => {
    const now = t('2026-11-18T12:00');
    const p = published({ doubts: [doubt('2026-11-19T06:00', '2026-11-19T07:00')] });
    const s = makeSnapshot(status(now, { published: p }), now);
    expect(s.next).toEqual({ at: t('2026-11-18T21:00'), to: 'closed' });
    expect(nextText(s)).toBe('Closes at 9:00 PM');
    expect([...s.doubtfulDays]).toEqual(['2026-11-19']);
    expect(s.tomorrowDoubts).toHaveLength(1);
    expect(s.todaySegments.at(-2)).toEqual({ start: 675, end: 1260, status: 'northbound' });
  });

  it('copes with nothing published', () => {
    const now = t('2026-11-18T12:00');
    const s = makeSnapshot(status(now, { published: null }), now);
    expect(s.next).toBeNull();
    expect(nextText(s)).toBe('No changes coming up');
    expect(s.todaySegments).toEqual([{ start: 0, end: 1440, status: 'unknown' }]);
  });
});

describe('holidays', () => {
  it('lists the 7 big holidays', () => {
    expect(holidays(2026).map((h) => [h.name, h.days])).toEqual([
      ["New Year's Day", ['2026-01-01']],
      ['Martin Luther King Jr. Day', ['2026-01-19']],
      ['Memorial Day', ['2026-05-25']],
      ['Independence Day', ['2026-07-03']],
      ['Labor Day', ['2026-09-07']],
      ['Thanksgiving', ['2026-11-26', '2026-11-27']],
      ['Christmas', ['2026-12-25']],
    ]);
  });

  it('moves weekend holidays to the nearest weekday', () => {
    expect(holidays(2022).find((h) => h.name === 'Christmas')!.days).toEqual(['2022-12-26']);
    // Jan. 1, 2028 is a Saturday, so it's observed on Friday, Dec. 31, 2027
    expect(holidays(2028)[0].days).toEqual(['2027-12-31']);
    expect(holidaysBetween('2027-12-20', '2027-12-31').map((h) => h.name)).toEqual(['Christmas', "New Year's Day"]);
  });

  it('finds holidays in a range without repeats', () => {
    expect(holidaysBetween('2026-11-20', '2027-01-20').map((h) => h.name)).toEqual([
      'Thanksgiving',
      'Christmas',
      "New Year's Day",
      'Martin Luther King Jr. Day',
    ]);
  });
});
