import { describe, expect, it } from 'vitest';
import type { LaneStatus, Published } from '../src/core/models.ts';
import * as Seattle from '../src/core/seattle.ts';
import { statusAt } from '../src/core/timeline.ts';
import type { Answer, AnswerChange } from '../src/llm/answer.ts';
import { differences, HORIZON_DAYS, type ReadDocument, resolve } from '../src/timeline/resolve.ts';

const SCHEDULE: Answer['schedule'] = {
  weekday: [
    { direction: 'southbound', start: '05:00', end: '11:00' },
    { direction: 'northbound', start: '11:15', end: '23:00' },
  ],
  weekend: [
    { direction: 'southbound', start: '08:00', end: '13:30' },
    { direction: 'northbound', start: '13:45', end: '23:00' },
  ],
};

/** Seattle wall time to epoch ms */
const t = (s: string) => Seattle.instant(s.slice(0, 10), Number(s.slice(11, 13)) * 60 + Number(s.slice(14, 16)));
const NOW = t('2026-11-18T12:00'); // a Wednesday

const change = (kind: AnswerChange['kind'], spans: AnswerChange['spans'], extra: Partial<AnswerChange> = {}): AnswerChange => ({
  kind,
  title: `${kind} notice`,
  spans,
  start_certainty: 'exact',
  end_certainty: 'exact',
  lines: [1],
  note: '',
  ...extra,
});

const answer = (changes: AnswerChange[], schedule: Answer['schedule'] = SCHEDULE): Answer => ({ schedule, changes, ignored: [], problems: [] });

const doc = (a: Answer | null, extra: Partial<ReadDocument> = {}): ReadDocument => ({
  kind: 'page',
  hash: 'page1',
  firstSeen: NOW - 60 * 60_000,
  link: 'https://wsdot.wa.gov/travel/roads-bridges/express-lanes',
  text: 'Line one says something.\nLine two says more.',
  status: a ? 'answered' : 'pending',
  answers: a ? [{ model: 'model-a', answer: a }] : [],
  ...extra,
});

const at = (p: Published, s: string): LaneStatus => statusAt(p, t(s));

function expectWellFormed(p: Published) {
  expect(p.segments[0].start).toBe(p.horizon.start);
  expect(p.segments.at(-1)!.end).toBe(p.horizon.end);
  for (let i = 0; i < p.segments.length; i++) {
    const s = p.segments[i];
    expect(s.end).toBeGreaterThan(s.start);
    if (i > 0) {
      expect(s.start).toBe(p.segments[i - 1].end);
      expect(s.status).not.toBe(p.segments[i - 1].status);
    }
  }
  for (const d of p.doubts) {
    expect(d.end).toBeGreaterThan(d.start);
    expect(d.start).toBeGreaterThanOrEqual(p.horizon.start);
    expect(d.end).toBeLessThanOrEqual(p.horizon.end);
  }
}

describe('resolve', () => {
  it("doesn't split a segment where a notice agrees with the regular hours", () => {
    const p = resolve({ now: NOW, page: doc(answer([change('northbound', [['2026-11-19T12:00', '2026-11-19T14:00']])])), alerts: [] });
    expectWellFormed(p);
    const thursday = p.segments.filter((s) => s.start >= t('2026-11-19T00:00') && s.start < t('2026-11-20T00:00'));
    expect(thursday.map((s) => s.status)).toEqual(['southbound', 'closed', 'northbound', 'closed']);
  });

  it('covers yesterday through 60 days out, from midnight to midnight', () => {
    const p = resolve({ now: NOW, page: doc(answer([])), alerts: [] });
    expectWellFormed(p);
    expect(p.horizon.start).toBe(t('2026-11-17T00:00'));
    expect(p.horizon.end).toBe(Seattle.startOfDay(Seattle.addDays('2026-11-18', HORIZON_DAYS + 1)));
    expect(p.publishedAt).toBe(NOW);
  });

  it('follows the weekly schedule', () => {
    const p = resolve({ now: NOW, page: doc(answer([])), alerts: [] });
    expect(at(p, '2026-11-18T04:59')).toBe('closed');
    expect(at(p, '2026-11-18T05:00')).toBe('southbound');
    expect(at(p, '2026-11-18T11:05')).toBe('closed');
    expect(at(p, '2026-11-18T11:15')).toBe('northbound');
    expect(at(p, '2026-11-18T23:00')).toBe('closed');
    expect(at(p, '2026-11-21T07:59')).toBe('closed');
    expect(at(p, '2026-11-21T08:00')).toBe('southbound');
    expect(at(p, '2026-11-21T13:40')).toBe('closed');
    expect(at(p, '2026-11-22T14:00')).toBe('northbound');
    expect(p.schedule?.weekday[1]).toEqual({ status: 'northbound', start: 11 * 60 + 15, end: 23 * 60 });
    expect(p.doubts).toEqual([]);
  });

  it('applies an early closure', () => {
    const p = resolve({ now: NOW, page: doc(answer([change('closed', [['2026-11-30T21:00', '2026-12-01T05:00']])])), alerts: [] });
    expect(at(p, '2026-11-30T20:59')).toBe('northbound');
    expect(at(p, '2026-11-30T21:00')).toBe('closed');
    expect(at(p, '2026-12-01T05:00')).toBe('southbound');
    expect(at(p, '2026-12-01T22:00')).toBe('northbound');
  });

  it('lets the shorter span win where notices overlap', () => {
    const p = resolve({
      now: NOW,
      page: doc(
        answer([
          change('northbound', [['2026-11-20T11:15', '2026-12-10T05:00']]),
          change('closed', [['2026-11-28T23:00', '2026-11-30T05:00']]),
        ]),
      ),
      alerts: [],
    });
    expect(at(p, '2026-11-21T03:00')).toBe('northbound');
    expect(at(p, '2026-11-29T12:00')).toBe('closed');
    expect(at(p, '2026-11-30T05:00')).toBe('northbound');
    expect(at(p, '2026-12-10T05:00')).toBe('southbound');
  });

  it('lets the newer document win a tie', () => {
    const span: AnswerChange['spans'] = [['2026-11-25T21:00', '2026-11-26T05:00']];
    const page = doc(answer([change('closed', span)]));
    const alert = doc(answer([change('northbound', span)], null), { kind: 'alert', hash: 'alert1', firstSeen: NOW });
    const p = resolve({ now: NOW, page, alerts: [alert] });
    expect(at(p, '2026-11-25T22:00')).toBe('northbound');
  });

  it("uses a newer document's times when it moves an older document's closure", () => {
    // WSDOT's alert says 9 p.m. Its page, changed later, says 10 p.m. for the same night
    const alert = doc(answer([change('closed', [['2026-11-30T21:00', '2026-12-01T05:00'], ['2026-12-02T21:00', '2026-12-03T05:00']])], null), {
      kind: 'alert',
      hash: 'alert1',
      firstSeen: NOW - 2 * 60 * 60_000,
    });
    const page = doc(answer([change('closed', [['2026-12-02T22:00', '2026-12-03T05:00']])]));
    const p = resolve({ now: NOW, page, alerts: [alert] });
    expectWellFormed(p);
    expect(at(p, '2026-12-02T21:30')).toBe('northbound');
    expect(at(p, '2026-12-02T22:00')).toBe('closed');
    // The night only the alert mentions still counts
    expect(at(p, '2026-11-30T21:30')).toBe('closed');
    // An older document still wins where it came later
    const older = { ...page, firstSeen: NOW - 3 * 60 * 60_000 };
    expect(at(resolve({ now: NOW, page: older, alerts: [alert] }), '2026-12-02T21:30')).toBe('closed');
  });

  it("keeps an older document's long closure when a newer one only overlaps part of it", () => {
    const page = doc(answer([change('closed', [['2026-11-27T23:00', '2026-11-30T04:00']])]), { firstSeen: NOW - 2 * 60 * 60_000 });
    const alert = doc(answer([change('closed', [['2026-11-29T21:00', '2026-11-30T05:00']])], null), { kind: 'alert', hash: 'alert1', firstSeen: NOW });
    const p = resolve({ now: NOW, page, alerts: [alert] });
    expect(at(p, '2026-11-28T12:00')).toBe('closed');
    expect(at(p, '2026-11-30T04:30')).toBe('closed');
  });

  it('swaps in the weekend schedule for a holiday', () => {
    const p = resolve({ now: NOW, page: doc(answer([change('weekend_schedule', [['2026-11-26T00:00', '2026-11-28T00:00']])])), alerts: [] });
    expect(at(p, '2026-11-26T06:00')).toBe('closed');
    expect(at(p, '2026-11-26T09:00')).toBe('southbound');
    expect(at(p, '2026-11-27T13:00')).toBe('southbound');
    expect(at(p, '2026-11-27T13:40')).toBe('closed');
    expect(at(p, '2026-11-30T06:00')).toBe('southbound');
  });

  it('runs a notice with no end to the end of the timeline', () => {
    const p = resolve({ now: NOW, page: doc(answer([change('northbound', [['2026-11-18T11:15', null]], { end_certainty: 'unknown' })])), alerts: [] });
    expect(at(p, '2027-01-10T03:00')).toBe('northbound');
    expect(p.segments.at(-1)!.status).toBe('northbound');
    expect(p.segments.filter((s) => s.end > t('2026-11-18T11:15') && s.status !== 'northbound')).toEqual([]);
  });

  it('keeps notices that are over out of the list, but keeps current and coming ones', () => {
    const p = resolve({
      now: NOW,
      page: doc(
        answer([
          change('closed', [['2026-11-02T21:00', '2026-11-03T05:00']], { title: 'Old' }),
          change('closed', [['2026-11-30T21:00', '2026-12-01T05:00']], { title: 'Coming' }),
          change('other', [[null, null]], { title: 'Some day', start_certainty: 'unknown', end_certainty: 'unknown' }),
        ]),
      ),
      alerts: [],
    });
    expect(p.notices.map((n) => n.title)).toEqual(['Coming', 'Some day']);
    expect(p.notices[0]).toMatchObject({ detail: 'Line one says something.', source: 'page', spans: [{ start: t('2026-11-30T21:00'), end: t('2026-12-01T05:00') }] });
  });

  it('uses links from the cited lines', () => {
    const page = doc(answer([change('closed', [['2026-11-30T21:00', '2026-12-01T05:00']], { lines: [2] })]), {
      text: 'Intro.\nSee [the project](/construction/revive) for details.',
    });
    const p = resolve({ now: NOW, page, alerts: [] });
    expect(p.notices[0].link).toBe('https://wsdot.wa.gov/construction/revive');
    expect(p.notices[0].detail).toBe('See the project for details.');
  });

  it("combines an alert's notice with the page's when the page has all its times, using the alert's link", () => {
    const nights: AnswerChange['spans'] = [
      ['2026-11-30T21:00', '2026-12-01T05:00'],
      ['2026-12-02T21:00', '2026-12-03T05:00'],
      ['2026-12-07T21:00', '2026-12-08T05:00'],
    ];
    const page = doc(answer([change('closed', nights, { title: 'Closing early' })]));
    const alertLink = 'https://wsdot.com/Travel/Real-time/Map/?featureid=727762&featuretype=alert';
    const alert = doc(
      answer(
        [
          change('other', [['2026-11-30T19:00', '2026-12-01T05:00']], { title: 'Two lanes' }),
          change('closed', nights.slice(0, 2), { title: 'Closing early' }),
        ],
        null,
      ),
      { kind: 'alert', hash: 'alert1', link: alertLink },
    );
    const p = resolve({ now: NOW, page, alerts: [alert] });
    expect(p.notices.map((n) => [n.title, n.source, n.spans.length])).toEqual([
      ['Closing early', 'page', 3],
      ['Two lanes', 'alert', 1],
    ]);
    expect(p.notices[0].link).toBe(alertLink);
  });

  it('keeps both notices when their times differ', () => {
    const page = doc(answer([change('closed', [['2026-11-30T21:00', '2026-12-01T05:00']])]));
    const alert = doc(answer([change('closed', [['2026-11-30T20:00', '2026-12-01T05:00']])], null), { kind: 'alert', hash: 'alert1' });
    const p = resolve({ now: NOW, page, alerts: [alert] });
    expect(p.notices.map((n) => n.source)).toEqual(['page', 'alert']);
  });

  it('lists closures first, then other lane changes, then the rest', () => {
    const p = resolve({
      now: NOW,
      page: doc(
        answer([
          change('other', [['2026-11-20T19:00', '2026-11-21T05:00']]),
          change('northbound', [['2026-11-25T11:15', '2026-11-26T05:00']]),
          change('closed', [['2026-11-30T21:00', '2026-12-01T05:00']]),
        ]),
      ),
      alerts: [],
    });
    expect(p.notices.map((n) => n.kind)).toEqual(['closed', 'northbound', 'other']);
  });

  describe('incidents', () => {
    const link = 'https://wsdot.com/Travel/Real-time/Map/?featureid=728094&featuretype=alert';
    const collision = (text: string, category = 'Collision') =>
      doc(answer([change('other', [['2026-11-18T08:38', null]], { title: 'Collision', end_certainty: 'unknown' })], null), {
        kind: 'alert',
        hash: 'alert1',
        link,
        text,
        category,
        window: { start: t('2026-11-18T08:38'), end: null },
      });

    it('lists a collision as an incident instead of a notice', () => {
      const text = 'Update 8:39 AM : On the I-5 southbound express lanes just north of Mercer St (MP 168) there is a collision blocking the left lane.';
      const p = resolve({ now: NOW, page: doc(answer([])), alerts: [collision(text)] });
      expect(p.incidents).toEqual([
        {
          title: 'Collision',
          detail: 'On the I-5 southbound express lanes just north of Mercer St (MP 168) there is a collision blocking the left lane.',
          start: t('2026-11-18T08:38'),
          link,
        },
      ]);
      expect(p.notices).toEqual([]);
    });

    it('lists one while it is still being read', () => {
      const pending = { ...collision('A collision in the express lanes.'), status: 'pending' as const, answers: [] };
      const p = resolve({ now: NOW, page: doc(answer([])), alerts: [pending] });
      expect(p.incidents?.map((i) => i.detail)).toEqual(['A collision in the express lanes.']);
    });

    it('drops one WSDOT has marked cleared', () => {
      const p = resolve({ now: NOW, page: doc(answer([])), alerts: [collision('Cleared 9:08 AM : A collision in the express lanes.')] });
      expect(p.incidents).toEqual([]);
      expect(p.notices).toEqual([]);
    });

    it('leaves planned work as notices', () => {
      const p = resolve({ now: NOW, page: doc(answer([])), alerts: [collision('Two lanes at night in the express lanes.', 'Construction')] });
      expect(p.incidents).toEqual([]);
      expect(p.notices.map((n) => n.source)).toEqual(['alert']);
    });
  });

  it('handles daylight saving days', () => {
    // Nov. 1, 2026 falls back, so 1 a.m. happens twice
    const p = resolve({ now: t('2026-10-30T12:00'), page: doc(answer([])), alerts: [] });
    expectWellFormed(p);
    expect(at(p, '2026-11-01T07:59')).toBe('closed');
    expect(at(p, '2026-11-01T08:00')).toBe('southbound');
    // Spring forward, March 8, 2027
    const q = resolve({ now: t('2027-03-05T12:00'), page: doc(answer([])), alerts: [] });
    expectWellFormed(q);
    expect(at(q, '2027-03-08T05:00')).toBe('southbound');
    expect(at(q, '2027-03-14T13:50')).toBe('northbound');
  });

  describe('doubts', () => {
    it('warns during an unclear notice, to the end of the timeline if it has no end', () => {
      const p = resolve({
        now: NOW,
        page: doc(answer([change('unclear', [['2026-12-01T00:00', null]], { start_certainty: 'unknown', end_certainty: 'unknown', title: 'Southbound only in 2027', note: 'No start date.' })])),
        alerts: [],
      });
      expect(p.doubts).toEqual([
        expect.objectContaining({ start: t('2026-12-01T00:00'), end: p.horizon.end, title: 'Southbound only in 2027', source: 'page', detail: expect.stringContaining('No start date.') }),
      ]);
      // An unclear notice doesn't change the lanes
      expect(at(p, '2026-12-02T06:00')).toBe('southbound');
    });

    it('warns 2 hours either side of an approximate time', () => {
      const p = resolve({
        now: NOW,
        page: doc(answer([change('closed', [['2026-12-04T23:00', '2026-12-07T05:00']], { start_certainty: 'approximate', end_certainty: 'approximate' })])),
        alerts: [],
      });
      expect(p.doubts.map((d) => [d.start, d.end])).toEqual([
        [t('2026-12-04T21:00'), t('2026-12-05T01:00')],
        [t('2026-12-07T03:00'), t('2026-12-07T07:00')],
      ]);
      expect(p.doubts[0].title).toMatch(/start time is approximate/);
    });

    it('warns for 3 days after a change that might last longer', () => {
      const p = resolve({
        now: NOW,
        page: doc(answer([change('northbound', [['2026-11-18T11:15', '2026-12-01T05:00']], { end_certainty: 'unknown' })])),
        alerts: [],
      });
      expect(p.doubts).toEqual([expect.objectContaining({ start: t('2026-12-01T05:00'), end: t('2026-12-04T05:00'), title: expect.stringMatching(/might last longer/) })]);
    });

    it("doesn't warn about rough times on notices that don't change the lanes", () => {
      const p = resolve({
        now: NOW,
        page: doc(answer([change('other', [['2026-11-30T19:00', '2026-12-04T05:00']], { start_certainty: 'approximate', end_certainty: 'unknown' })])),
        alerts: [],
      });
      expect(p.doubts).toEqual([]);
    });

    it('fills in the built-in schedule with a warning when the page lists none, but not where a notice decides', () => {
      const p = resolve({
        now: NOW,
        page: doc(answer([change('northbound', [['2026-11-18T11:15', '2026-11-25T05:00']])], null)),
        alerts: [],
      });
      expect(p.schedule).toBeNull();
      expect(at(p, '2026-11-26T06:00')).toBe('southbound');
      const unlisted = p.doubts.filter((d) => d.title === 'Usual hours not listed');
      expect(unlisted[0].start).toBe(p.horizon.start);
      expect(unlisted.some((d) => d.start <= t('2026-11-20T12:00') && d.end > t('2026-11-20T12:00'))).toBe(false);
      expect(unlisted.some((d) => d.start <= t('2026-11-26T12:00') && d.end > t('2026-11-26T12:00'))).toBe(true);
    });

    it("warns about the whole timeline when the page has never been read", () => {
      const p = resolve({ now: NOW, page: null, alerts: [] });
      expect(p.doubts).toEqual([expect.objectContaining({ start: p.horizon.start, end: p.horizon.end, title: "Couldn't read WSDOT's page" })]);
      expect(at(p, '2026-11-18T12:00')).toBe('northbound');
    });

    it("keeps the last page's notices while a new version is being read, and says so", () => {
      const previous = doc(answer([change('closed', [['2026-11-30T21:00', '2026-12-01T05:00']])]), { hash: 'old' });
      const current = doc(null, { hash: 'new', firstSeen: NOW - 5 * 60_000 });
      const p = resolve({ now: NOW, page: current, previousPage: previous, alerts: [] });
      expect(at(p, '2026-11-30T22:00')).toBe('closed');
      expect(p.doubts).toEqual([expect.objectContaining({ start: NOW - 5 * 60_000, end: p.horizon.end, checking: true, title: "Checking WSDOT's latest update" })]);
      expect(p.page).toMatchObject({ hash: 'new', status: 'pending', models: [] });
      expect(p.notices).toHaveLength(1);
    });

    it("says it couldn't read a page version that failed, without checking", () => {
      const previous = doc(answer([]), { hash: 'old' });
      const current = doc(null, { hash: 'new', status: 'failed', firstSeen: NOW - 3 * 24 * 60 * 60_000 });
      const p = resolve({ now: NOW, page: current, previousPage: previous, alerts: [] });
      expect(p.doubts).toEqual([expect.objectContaining({ start: NOW - 24 * 60 * 60_000, title: "Couldn't read WSDOT's latest update" })]);
      expect(p.doubts[0].checking).toBeUndefined();
    });

    it("warns during a pending or failed alert's window", () => {
      const pending = doc(null, { kind: 'alert', hash: 'a1', window: { start: t('2026-11-30T19:00'), end: t('2026-12-04T05:00') } });
      const failed = doc(null, { kind: 'alert', hash: 'a2', status: 'failed', window: { start: null, end: null } });
      const p = resolve({ now: NOW, page: doc(answer([])), alerts: [pending, failed] });
      expect(p.doubts).toEqual([
        expect.objectContaining({ start: failed.firstSeen, end: p.horizon.end, title: "Couldn't read a WSDOT alert", source: 'alert' }),
        expect.objectContaining({ start: t('2026-11-30T19:00'), end: t('2026-12-04T05:00'), checking: true, source: 'alert' }),
      ]);
      expect(p.alerts.map((a) => a.status)).toEqual(['pending', 'failed']);
    });

    it('warns where two models read a document differently, naming both', () => {
      const a = answer([change('closed', [['2026-11-30T21:00', '2026-12-01T05:00']])]);
      const b = answer([change('closed', [['2026-11-30T22:00', '2026-12-01T05:00']])]);
      const p = resolve({ now: NOW, page: doc(a, { answers: [{ model: 'model-a', answer: a }, { model: 'model-b', answer: b }] }), alerts: [] });
      expect(at(p, '2026-11-30T21:30')).toBe('closed');
      expect(p.doubts).toEqual([
        expect.objectContaining({
          start: t('2026-11-30T21:00'),
          end: t('2026-11-30T22:00'),
          source: 'models',
          detail: "model-a read WSDOT's page as closed, but model-b read it as northbound.",
        }),
      ]);
      expect(p.page?.models).toEqual(['model-a', 'model-b']);
    });

    it('compares schedules too', () => {
      const a = answer([]);
      const b = answer([], { ...SCHEDULE!, weekday: [{ direction: 'southbound', start: '05:00', end: '11:00' }, { direction: 'northbound', start: '11:15', end: '24:00' }] });
      const p = resolve({ now: NOW, page: doc(a, { answers: [{ model: 'a', answer: a }, { model: 'b', answer: b }] }), alerts: [] });
      expect(p.doubts.filter((d) => d.source === 'models').length).toBeGreaterThan(30);
    });

    it("doesn't warn when two models agree", () => {
      const a = answer([change('closed', [['2026-11-30T21:00', '2026-12-01T05:00']])]);
      const b = answer([change('closed', [['2026-11-30T21:00', '2026-12-01T05:00']], { title: 'Different words' })]);
      const p = resolve({ now: NOW, page: doc(a, { answers: [{ model: 'a', answer: a }, { model: 'b', answer: b }] }), alerts: [] });
      expect(p.doubts).toEqual([]);
    });
  });

  describe('holidays', () => {
    const thanksgiving = (now: string, changes: AnswerChange[] = []) =>
      resolve({ now: t(now), page: doc(answer(changes), { firstSeen: t(now) - 60_000 }), alerts: [] }).doubts.filter((d) => d.source === 'holiday');

    it('warns from 2 days before a big holiday with no notice', () => {
      expect(thanksgiving('2026-11-23T23:59')).toEqual([]);
      expect(thanksgiving('2026-11-24T00:00')).toEqual([
        expect.objectContaining({ start: t('2026-11-26T00:00'), end: t('2026-11-28T00:00'), title: 'No word yet on Thanksgiving' }),
      ]);
      expect(thanksgiving('2026-11-27T23:00')).toHaveLength(1);
      expect(thanksgiving('2026-11-28T00:00')).toEqual([]);
    });

    it("doesn't warn once there's a notice for the day", () => {
      expect(thanksgiving('2026-11-25T12:00', [change('weekend_schedule', [['2026-11-26T00:00', '2026-11-28T00:00']])])).toEqual([]);
      // Any notice touching the day counts, even one that doesn't change the lanes
      expect(thanksgiving('2026-11-25T12:00', [change('other', [['2026-11-27T19:00', '2026-11-28T05:00']])])).toEqual([]);
    });

    it('takes a notice from an alert', () => {
      const alert = doc(answer([change('weekend_schedule', [['2026-11-26T00:00', '2026-11-28T00:00']])], null), { kind: 'alert', hash: 'a' });
      const p = resolve({ now: t('2026-11-25T12:00'), page: doc(answer([])), alerts: [alert] });
      expect(p.doubts.filter((d) => d.source === 'holiday')).toEqual([]);
    });

    it('skips smaller holidays like Veterans Day', () => {
      const p = resolve({ now: t('2026-11-10T12:00'), page: doc(answer([])), alerts: [] });
      expect(p.doubts).toEqual([]);
    });

    it('uses the observed day for a Saturday Independence Day', () => {
      // July 4, 2026 is a Saturday, so it's observed Friday, July 3
      const p = resolve({ now: t('2026-07-01T12:00'), page: doc(answer([])), alerts: [] });
      expect(p.doubts).toEqual([expect.objectContaining({ start: t('2026-07-03T00:00'), end: t('2026-07-04T00:00'), title: 'No word yet on Independence Day' })]);
    });
  });
});

describe('differences', () => {
  it('lists the stretches where two timelines differ, merging neighbors', () => {
    const a = [
      { start: 0, end: 10, status: 'closed' as const },
      { start: 10, end: 20, status: 'northbound' as const },
      { start: 20, end: 30, status: 'closed' as const },
    ];
    const b = [
      { start: 0, end: 5, status: 'closed' as const },
      { start: 5, end: 15, status: 'southbound' as const },
      { start: 15, end: 30, status: 'closed' as const },
    ];
    expect(differences(a, b)).toEqual([
      { start: 5, end: 10, a: 'closed', b: 'southbound' },
      { start: 10, end: 15, a: 'northbound', b: 'southbound' },
      { start: 15, end: 20, a: 'northbound', b: 'closed' },
    ]);
    expect(differences(a, a)).toEqual([]);
  });
});
