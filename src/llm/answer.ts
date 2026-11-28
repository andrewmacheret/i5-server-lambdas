import type { Certainty, ChangeKind } from '../core/models.ts';
import { hm } from '../core/models.ts';
import * as Seattle from '../core/seattle.ts';
import { isHeading, numberedLines } from '../wsdot/simplify.ts';

// The JSON the LLM returns (see prompt.ts), and the checks every answer has to pass before it's used.

export interface AnswerWindow {
  direction: 'northbound' | 'southbound';
  /** "HH:MM", with "24:00" for the end of the day */
  start: string;
  end: string;
}

/** Seattle time, "YYYY-MM-DDTHH:MM", or null when the text doesn't say */
export type Moment = string | null;

export interface AnswerChange {
  kind: ChangeKind;
  title: string;
  spans: [Moment, Moment][];
  start_certainty: Certainty;
  end_certainty: Certainty;
  lines: number[];
  note: string;
}

export interface Answer {
  schedule: { weekday: AnswerWindow[]; weekend: AnswerWindow[] } | null;
  changes: AnswerChange[];
  ignored: number[];
  problems: string[];
}

/** A page version or an alert, as the LLM sees it */
export interface Document {
  kind: 'page' | 'alert';
  /** The simplified text, without line numbers */
  text: string;
  /** When the server first read it */
  fetchedAt: number;
  /** For alerts, WSDOT's category and when it shows the alert */
  alert?: { id: number; category: string; start: number | null; end: number | null; link: string | null };
}

export const KINDS: ChangeKind[] = ['northbound', 'southbound', 'closed', 'weekday_schedule', 'weekend_schedule', 'other', 'unclear'];
const CERTAINTIES: Certainty[] = ['exact', 'approximate', 'unknown'];
const MOMENT = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d)$/;
const TIME = /^(([01]\d|2[0-3]):[0-5]\d|24:00)$/;
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const YEAR = 365 * 24 * 60 * 60_000;

/** Headings that are only labels and don't need to be cited */
const LABELS = new Set([
  'express lanes',
  'special events schedule',
  'i-5 express lanes schedule',
  'i-5 express lanes map',
  'monday-friday',
  'saturday & sunday',
]);

/** A date or a clock time, which a driver would care about */
const DATED = /\b(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?\s+\d{1,2}\b|\b\d{1,2}(:\d\d)?\s*(a\.m\.|p\.m\.|am|pm)\b|\b(noon|midnight)\b/i;
/** Direction words, which also show up in travel advice */
const DIRECTION = /\b(northbound|southbound|closed?|closure|reopens?|reverse)\b/i;

/** The epoch ms for a Seattle "YYYY-MM-DDTHH:MM" */
export function momentMs(m: string): number {
  const [, y, mo, d, h, mi] = MOMENT.exec(m)!;
  return Seattle.instant(Seattle.dayKey(+y, +mo, +d), hm(+h, +mi));
}

export const minutesOf = (t: string) => +t.slice(0, 2) * 60 + +t.slice(3, 5);

const plain = (line: string) =>
  line
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#+\s*|^-\s+/, '')
    .replaceAll('**', '')
    .replace(/\s+/g, ' ')
    .trim();

const isScheduleLine = (line: string) => /^(South|North)bound\b|^Closed\b/i.test(plain(line));

export interface CheckResult {
  errors: string[];
  warnings: string[];
}

/** Checks an answer against the text it came from. Any error means the answer isn't used. */
export function checkAnswer(doc: Document, raw: unknown): CheckResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const err = (s: string) => errors.push(s);
  const lines = numberedLines(doc.text);
  const a = raw as Answer;

  if (!a || typeof a !== 'object') return { errors: ['the answer is not a JSON object'], warnings };
  for (const key of ['schedule', 'changes', 'ignored', 'problems'] as const) {
    if (!(key in a)) err(`missing field ${key}`);
  }
  if (!Array.isArray(a.changes) || !Array.isArray(a.ignored) || !Array.isArray(a.problems)) {
    return { errors: [...errors, 'changes, ignored and problems must be lists'], warnings };
  }

  // The weekly schedule
  const hasScheduleLines = doc.kind === 'page' && lines.some((l) => /^(South|North)bound\b/i.test(plain(l)));
  if (doc.kind === 'alert' && a.schedule !== null) err('an alert has no weekly schedule, so schedule must be null');
  if (a.schedule === null && hasScheduleLines) err('the page lists a weekly schedule but schedule is null');
  if (a.schedule) {
    if (!hasScheduleLines) err('schedule is filled in but the page lists no weekly schedule');
    for (const part of ['weekday', 'weekend'] as const) {
      const list = a.schedule[part];
      if (!Array.isArray(list) || list.length === 0) {
        err(`schedule.${part} is empty`);
        continue;
      }
      for (const w of list) {
        if (w.direction !== 'northbound' && w.direction !== 'southbound') err(`schedule.${part}: bad direction ${w.direction}`);
        if (!TIME.test(w.start) || !TIME.test(w.end)) err(`schedule.${part}: bad time ${w.start}-${w.end}`);
        else if (minutesOf(w.start) >= minutesOf(w.end)) err(`schedule.${part}: ${w.start}-${w.end} ends before it starts`);
      }
      const sorted = [...list].filter((w) => TIME.test(w.start) && TIME.test(w.end)).sort((x, y) => minutesOf(x.start) - minutesOf(y.start));
      for (let i = 1; i < sorted.length; i++) {
        if (minutesOf(sorted[i - 1].end) > minutesOf(sorted[i].start)) err(`schedule.${part}: two time ranges overlap`);
      }
    }
  }

  const cited = new Set<number>();
  const validLine = (n: unknown, label: string) => {
    if (!Number.isInteger(n) || (n as number) < 1 || (n as number) > lines.length) {
      err(`${label}: line ${JSON.stringify(n)} is not in the text`);
      return false;
    }
    return true;
  };

  a.changes.forEach((c, i) => {
    const label = `change ${i + 1} (${JSON.stringify(c?.title)})`;
    if (!c || typeof c !== 'object') return err(`${label}: not an object`);
    if (!KINDS.includes(c.kind)) err(`${label}: bad kind ${c.kind}`);
    if (typeof c.title !== 'string' || !c.title.trim()) err(`${label}: no title`);
    if (typeof c.note !== 'string') err(`${label}: note must be a string`);
    if (!CERTAINTIES.includes(c.start_certainty) || !CERTAINTIES.includes(c.end_certainty)) err(`${label}: bad certainty`);
    if (!Array.isArray(c.lines) || c.lines.length === 0) err(`${label}: cites no lines`);
    for (const n of c.lines ?? []) if (validLine(n, label)) cited.add(n);
    if (!Array.isArray(c.spans) || c.spans.length === 0) return err(`${label}: no spans`);

    const changesLanes = c.kind !== 'other' && c.kind !== 'unclear';
    if (changesLanes && c.start_certainty === 'unknown') err(`${label}: ${c.kind} with an unknown start should be unclear (rule 8)`);
    const text = (c.lines ?? []).map((n) => lines[n - 1] ?? '').join(' ');

    for (const span of c.spans) {
      if (!Array.isArray(span) || span.length !== 2) {
        err(`${label}: a span must be [start, end]`);
        continue;
      }
      const [s, e] = span;
      for (const [name, v] of [['start', s], ['end', e]] as const) {
        if (v !== null && (typeof v !== 'string' || !MOMENT.test(v))) err(`${label}: bad ${name} ${JSON.stringify(v)}`);
      }
      if (s === null && changesLanes) err(`${label}: only other or unclear may have no start`);
      if (s === null && c.start_certainty !== 'unknown') err(`${label}: start is null but start_certainty is ${c.start_certainty}`);
      if (e === null && c.end_certainty !== 'unknown') err(`${label}: end is null but end_certainty is ${c.end_certainty}`);
      const sOk = typeof s === 'string' && MOMENT.test(s);
      const eOk = typeof e === 'string' && MOMENT.test(e);
      if (sOk && Math.abs(momentMs(s) - doc.fetchedAt) > 1.1 * YEAR) err(`${label}: start ${s} is more than a year from the fetch date`);
      if (sOk && eOk && momentMs(e) <= momentMs(s)) err(`${label}: end ${e} is not after start ${s}`);
      // Part of a day still works, since the other hours come from other entries
      if ((c.kind === 'weekday_schedule' || c.kind === 'weekend_schedule') && ((sOk && !s.endsWith('T00:00')) || (eOk && !e.endsWith('T00:00')))) {
        warnings.push(`${label}: a schedule swap that doesn't cover whole days`);
      }
      if (changesLanes && sOk && eOk && momentMs(e) - momentMs(s) > 24 * 60 * 60_000 && /\bnightly\b|\beach night\b/i.test(text)) {
        err(`${label}: ${s} to ${e} is over 24 hours, but the text says nightly, so it should be one span per night`);
      }
    }
    weekdayWarnings(text, doc.fetchedAt, label, warnings);
  });

  for (const n of a.ignored) {
    if (!validLine(n, 'ignored')) continue;
    cited.add(n);
    const line = plain(lines[n - 1]);
    if (/^(South|North)bound\b|^Closed\b/i.test(line)) continue;
    // Alerts often add news about the main lanes, which is fine to leave out
    const aboutLanes = doc.kind === 'page' || /express|reversible/i.test(line);
    if (DATED.test(line) && aboutLanes) err(`line ${n} gives a date or time, so it can't be ignored: ${JSON.stringify(line.slice(0, 120))}`);
    else if (DATED.test(line) || DIRECTION.test(line)) {
      warnings.push(`line ${n} was left out but mentions a date, time or direction: ${JSON.stringify(line.slice(0, 120))}`);
    }
  }
  if (!a.problems.every((p) => typeof p === 'string')) err('problems must be strings');

  // Every line has to be cited or ignored, except headings and the weekly schedule
  lines.forEach((line, i) => {
    const n = i + 1;
    if (cited.has(n) || isHeading(line) || LABELS.has(plain(line).toLowerCase())) return;
    if (a.schedule && isScheduleLine(line)) return;
    if (plain(line).replace(/\W/g, '').length <= 3) return;
    err(`line ${n} is in no entry and not ignored: ${JSON.stringify(plain(line).slice(0, 120))}`);
  });

  return { errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
}

/** WSDOT sometimes writes the wrong weekday for a date. Worth a look, but not the model's fault. */
function weekdayWarnings(text: string, fetchedAt: number, label: string, out: string[]) {
  const fetchedDay = Seattle.day(fetchedAt);
  const { year } = Seattle.splitDay(fetchedDay);
  for (const m of text.matchAll(/\b(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+([A-Z][a-z]{2,8})\.?\s+(\d{1,2})\b/g)) {
    const month = MONTHS.indexOf(m[2].slice(0, 3).toLowerCase());
    if (month < 0) continue;
    const options = [year - 1, year, year + 1]
      .map((y) => Seattle.validDay(y, month + 1, +m[3]))
      .filter((d): d is string => d !== null);
    if (!options.length) continue;
    const day = options.reduce((best, d) =>
      Math.abs(Seattle.daysBetween(fetchedDay, d)) < Math.abs(Seattle.daysBetween(fetchedDay, best)) ? d : best,
    );
    const actual = DAYS[Seattle.weekday(day)];
    if (actual !== m[1].toLowerCase()) {
      out.push(`${label}: WSDOT wrote "${m[0]}", but ${day} is a ${actual[0].toUpperCase()}${actual.slice(1)}`);
    }
  }
}
