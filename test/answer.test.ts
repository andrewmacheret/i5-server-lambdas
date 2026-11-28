import { describe, expect, it } from 'vitest';
import { type Answer, type AnswerChange, checkAnswer, type Document, momentMs } from '../src/llm/answer.ts';

const FETCHED = Date.UTC(2026, 10, 20, 20, 0); // Fri, Nov 20, 2026, noon in Seattle

const PAGE: Document = {
  kind: 'page',
  fetchedAt: FETCHED,
  text: [
    '# Express lanes',
    'Find schedule information and view a map of the I-5 express lanes.',
    '## I-5 Express Lanes schedule',
    '### Monday-Friday',
    '- Southbound - 5 a.m. to 11 a.m.',
    '- Northbound - 11:15 a.m. to 11 p.m.',
    '- Closed: 11 p.m. - 5 a.m.',
    '### Saturday & Sunday',
    '- Southbound - 8 a.m. to 1:30 p.m.',
    '- Northbound - 1:45 p.m. to 11 p.m.',
    '- Closed: 11 p.m. - 8 a.m.',
    '## Special events schedule',
    '### Closing early at 9 p.m.',
    'The express lanes will close at 9 p.m. nightly on Monday, Nov. 30, and Tuesday, Dec. 1.',
    'Travelers should plan for extra time in the southbound direction.',
    '## I-5 express lanes map',
  ].join('\n'),
};
// Numbered lines: 1 heading, 2 intro, 3-4 headings, 5-7 schedule, 8 heading, 9-11 schedule,
// 12-13 headings, 14 notice, 15 advice, 16 heading

const CLOSE: AnswerChange = {
  kind: 'closed',
  title: 'Closing early at 9 p.m.',
  spans: [
    ['2026-11-30T21:00', '2026-12-01T05:00'],
    ['2026-12-01T21:00', '2026-12-02T05:00'],
  ],
  start_certainty: 'exact',
  end_certainty: 'exact',
  lines: [13, 14],
  note: '',
};

const GOOD: Answer = {
  schedule: {
    weekday: [
      { direction: 'southbound', start: '05:00', end: '11:00' },
      { direction: 'northbound', start: '11:15', end: '23:00' },
    ],
    weekend: [
      { direction: 'southbound', start: '08:00', end: '13:30' },
      { direction: 'northbound', start: '13:45', end: '23:00' },
    ],
  },
  changes: [CLOSE],
  ignored: [2, 15],
  problems: [],
};

const ALERT: Document = {
  kind: 'alert',
  fetchedAt: FETCHED,
  text: 'The express lanes will close at 9 p.m. on Monday, Nov. 30.',
  alert: { id: 1, category: 'Construction', start: null, end: null, link: null },
};

const ALERT_ANSWER: Answer = {
  schedule: null,
  changes: [{ ...CLOSE, spans: [CLOSE.spans[0]], lines: [1] }],
  ignored: [],
  problems: [],
};

const check = (patch: Partial<Answer> | ((a: Answer) => void), doc = PAGE, base = GOOD) => {
  const a = structuredClone(base);
  if (typeof patch === 'function') patch(a);
  else Object.assign(a, patch);
  return checkAnswer(doc, a);
};
const withChange = (c: Partial<AnswerChange>, doc = PAGE, base = GOOD) =>
  check((a) => Object.assign(a.changes[0], c), doc, base);

describe('checkAnswer', () => {
  it('passes a correct answer', () => {
    expect(checkAnswer(PAGE, GOOD)).toEqual({ errors: [], warnings: expect.any(Array) });
    expect(checkAnswer(ALERT, ALERT_ANSWER).errors).toEqual([]);
  });

  it('warns when an ignored line mentions a direction', () => {
    expect(checkAnswer(PAGE, GOOD).warnings).toEqual([expect.stringMatching(/line 15 .*mentions a date, time or direction/)]);
  });

  it('rejects things that are not answers', () => {
    expect(checkAnswer(PAGE, null).errors).toEqual(['the answer is not a JSON object']);
    expect(checkAnswer(PAGE, 'hi').errors).toEqual(['the answer is not a JSON object']);
    expect(checkAnswer(PAGE, { schedule: null }).errors).toContain('missing field changes');
    expect(checkAnswer(PAGE, { schedule: null, changes: {}, ignored: [], problems: [] }).errors).toContain(
      'changes, ignored and problems must be lists',
    );
  });

  describe('schedule', () => {
    it('must be there when the page lists one', () => {
      expect(check({ schedule: null }).errors).toContain('the page lists a weekly schedule but schedule is null');
    });

    it('must be null for alerts', () => {
      expect(check({ schedule: GOOD.schedule }, ALERT, ALERT_ANSWER).errors).toContain(
        'an alert has no weekly schedule, so schedule must be null',
      );
    });

    it("can't be made up for a page with no schedule lines", () => {
      const doc = { ...PAGE, text: PAGE.text.split('\n').filter((l) => !/bound -|Closed:/.test(l)).join('\n') };
      const r = checkAnswer(doc, { ...GOOD, changes: [], ignored: [] });
      expect(r.errors).toContain('schedule is filled in but the page lists no weekly schedule');
    });

    it('needs both parts, real times, and no overlaps', () => {
      expect(check((a) => (a.schedule!.weekend = [])).errors).toContain('schedule.weekend is empty');
      expect(check((a) => (a.schedule!.weekday[0].start = '5:00')).errors).toContain('schedule.weekday: bad time 5:00-11:00');
      expect(check((a) => (a.schedule!.weekday[0].end = '25:00')).errors).toContain('schedule.weekday: bad time 05:00-25:00');
      expect(check((a) => (a.schedule!.weekday[0].end = '04:00')).errors).toContain(
        'schedule.weekday: 05:00-04:00 ends before it starts',
      );
      expect(check((a) => (a.schedule!.weekday[0].end = '12:00')).errors).toContain('schedule.weekday: two time ranges overlap');
      expect(check((a) => ((a.schedule!.weekday[0] as { direction: string }).direction = 'closed')).errors).toContain(
        'schedule.weekday: bad direction closed',
      );
    });

    it('takes 24:00 as the end of the day', () => {
      expect(check((a) => (a.schedule!.weekend[1].end = '24:00')).errors).toEqual([]);
    });
  });

  describe('changes', () => {
    it('need a known kind, a title, certainties and a note', () => {
      expect(withChange({ kind: 'sideways' as never }).errors).toContainEqual(expect.stringMatching(/bad kind sideways/));
      expect(withChange({ title: ' ' }).errors).toContainEqual(expect.stringMatching(/no title/));
      expect(withChange({ start_certainty: 'sure' as never }).errors).toContainEqual(expect.stringMatching(/bad certainty/));
      expect(withChange({ note: null as never }).errors).toContainEqual(expect.stringMatching(/note must be a string/));
    });

    it('must cite real lines', () => {
      expect(withChange({ lines: [] }).errors).toContainEqual(expect.stringMatching(/cites no lines/));
      expect(withChange({ lines: [13, 14, 99] }).errors).toContainEqual(expect.stringMatching(/line 99 is not in the text/));
      expect(withChange({ lines: [13, 1.5] as number[] }).errors).toContainEqual(expect.stringMatching(/line 1.5 is not/));
    });

    it('need spans that are [start, end] pairs of Seattle times', () => {
      expect(withChange({ spans: [] }).errors).toContainEqual(expect.stringMatching(/no spans/));
      expect(withChange({ spans: [['2026-11-30T21:00'] as never] }).errors).toContainEqual(expect.stringMatching(/must be \[start, end\]/));
      expect(withChange({ spans: [['2026-11-30 21:00', '2026-12-01T05:00']] }).errors).toContainEqual(
        expect.stringMatching(/bad start "2026-11-30 21:00"/),
      );
      expect(withChange({ spans: [['2026-11-30T21:00', '2026-12-01T05:00Z']] }).errors).toContainEqual(expect.stringMatching(/bad end/));
      expect(withChange({ spans: [['2026-11-30T24:00', '2026-12-01T05:00']] }).errors).toContainEqual(expect.stringMatching(/bad start/));
    });

    it('need ends after starts', () => {
      expect(withChange({ spans: [['2026-11-30T21:00', '2026-11-30T21:00']] }).errors).toContainEqual(
        expect.stringMatching(/end 2026-11-30T21:00 is not after start/),
      );
    });

    it('stay within about a year of the fetch', () => {
      expect(withChange({ spans: [['2028-11-30T21:00', '2028-12-01T05:00']] }).errors).toContainEqual(
        expect.stringMatching(/more than a year from the fetch date/),
      );
      expect(withChange({ spans: [['2025-11-30T21:00', '2025-12-01T05:00']] }).errors).toEqual([]);
    });

    it('only leave out a start for other or unclear', () => {
      expect(withChange({ spans: [[null, '2026-12-01T05:00']], start_certainty: 'unknown' }).errors).toContainEqual(
        expect.stringMatching(/only other or unclear may have no start/),
      );
      expect(withChange({ kind: 'other', spans: [[null, null]], start_certainty: 'unknown', end_certainty: 'unknown' }).errors).toEqual([]);
    });

    it('match null times with unknown certainty', () => {
      expect(withChange({ kind: 'other', spans: [[null, null]], end_certainty: 'unknown' }).errors).toContainEqual(
        expect.stringMatching(/start is null but start_certainty is exact/),
      );
      expect(withChange({ spans: [['2026-11-30T21:00', null]] }).errors).toContainEqual(
        expect.stringMatching(/end is null but end_certainty is exact/),
      );
    });

    it('make a lane change with an unknown start unclear (rule 8)', () => {
      expect(withChange({ start_certainty: 'unknown' }).errors).toContainEqual(expect.stringMatching(/should be unclear \(rule 8\)/));
      expect(withChange({ kind: 'unclear', start_certainty: 'unknown' }).errors).toEqual([]);
    });

    it('split nightly notices into one span per night', () => {
      const r = withChange({ spans: [['2026-11-30T21:00', '2026-12-02T05:00']] });
      expect(r.errors).toContainEqual(expect.stringMatching(/over 24 hours, but the text says nightly/));
      // Fewer lanes at night isn't a lane change, so a long span is fine
      expect(withChange({ kind: 'other', spans: [['2026-11-30T21:00', '2026-12-02T05:00']] }).errors).toEqual([]);
    });

    it('warn about schedule swaps that are not whole days', () => {
      const r = withChange({ kind: 'weekend_schedule', spans: [['2026-11-30T05:00', '2026-12-01T00:00']] });
      expect(r.errors).toEqual([]);
      expect(r.warnings).toContainEqual(expect.stringMatching(/doesn't cover whole days/));
    });
  });

  describe('coverage', () => {
    it('needs every line in an entry or ignored', () => {
      expect(check({ ignored: [15] }).errors).toContainEqual(expect.stringMatching(/line 2 is in no entry and not ignored/));
      expect(withChange({ lines: [13] }).errors).toContainEqual(expect.stringMatching(/line 14 is in no entry/));
    });

    it('lets headings, labels and schedule lines go uncited', () => {
      expect(checkAnswer(PAGE, GOOD).errors).toEqual([]);
    });

    it("doesn't let a dated line be ignored", () => {
      const r = check({ changes: [], ignored: [2, 14, 15] });
      expect(r.errors).toContainEqual(expect.stringMatching(/line 14 gives a date or time, so it can't be ignored/));
    });

    it('rejects ignored lines that are not in the text', () => {
      expect(check({ ignored: [2, 15, 40] }).errors).toContainEqual(expect.stringMatching(/ignored: line 40 is not in the text/));
    });
  });

  it('warns when WSDOT writes the wrong weekday for a date', () => {
    const doc = { ...ALERT, text: 'The express lanes will close at 9 p.m. on Tuesday, Nov. 30.' };
    const r = checkAnswer(doc, ALERT_ANSWER);
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([expect.stringMatching(/WSDOT wrote "Tuesday, Nov. 30", but 2026-11-30 is a Monday/)]);
  });

  it('reports each problem once', () => {
    const r = withChange({ lines: [99, 99] });
    expect(r.errors.filter((e) => e.includes('line 99'))).toHaveLength(1);
  });
});

describe('momentMs', () => {
  it('reads Seattle wall time, across daylight saving', () => {
    expect(momentMs('2026-11-30T21:00')).toBe(Date.UTC(2026, 11, 1, 5, 0));
    expect(momentMs('2026-07-04T23:00')).toBe(Date.UTC(2026, 6, 5, 6, 0));
    // 2:30 a.m. doesn't exist on spring forward, so it moves an hour later
    expect(momentMs('2026-03-08T02:30')).toBe(Date.UTC(2026, 2, 8, 10, 30));
  });
});
