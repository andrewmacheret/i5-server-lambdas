import { holidaysBetween } from '../core/holidays.ts';
import {
  BUILT_IN_SCHEDULE,
  type DocumentInfo,
  type Doubt,
  type Incident,
  type LaneStatus,
  type Notice,
  type Published,
  type Segment,
  TITLES,
  type WeeklySchedule,
} from '../core/models.ts';
import * as Seattle from '../core/seattle.ts';
import { type Answer, type AnswerChange, minutesOf, momentMs } from '../llm/answer.ts';
import { numberedLines } from '../wsdot/simplify.ts';

// Turns the weekly schedule and every notice into one timeline the page can draw,
// plus the stretches the server can't vouch for (doubts) and the notices to list.

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
export const HORIZON_DAYS = 60;
/** How far either side of an approximate time to warn */
const APPROXIMATE = 2 * HOUR;
/** How long to warn after a change that could last longer than its end */
const MIGHT_LAST_LONGER = 3 * DAY;
/** Warn about a holiday with no notice once it's this close */
const HOLIDAY_WARNING = 2 * DAY;

/** A page version or alert, with whatever the models made of it */
export interface ReadDocument {
  kind: 'page' | 'alert';
  hash: string;
  firstSeen: number;
  link: string | null;
  /** The simplified text, for quoting in notices */
  text: string;
  status: 'answered' | 'pending' | 'failed';
  /** Answers that passed the checks, best first. An answer a person wrote comes alone, as "reviewed". */
  answers: { model: string; answer: Answer }[];
  /** For alerts, when WSDOT shows it */
  window?: { start: number | null; end: number | null };
  /** For alerts, WSDOT's category, like "Collision" or "Construction" */
  category?: string | null;
}

export interface ResolveInput {
  now: number;
  /** The page version WSDOT has up now, or null if the server has never read the page */
  page: ReadDocument | null;
  /** The last page version that was answered, used while the current one is pending or failed */
  previousPage?: ReadDocument | null;
  alerts: ReadDocument[];
}

const CHANGES_LANES = new Set(['northbound', 'southbound', 'closed', 'weekday_schedule', 'weekend_schedule']);

/** A notice span that changes the lanes */
export interface Effect {
  kind: 'northbound' | 'southbound' | 'closed' | 'weekday_schedule' | 'weekend_schedule';
  start: number;
  end: number;
  /** Breaks ties between spans of the same length. Newer documents win. */
  rank: number;
}

export const toSchedule = (s: NonNullable<Answer['schedule']>): WeeklySchedule => ({
  weekday: s.weekday.map((w) => ({ status: w.direction, start: minutesOf(w.start), end: minutesOf(w.end) })),
  weekend: s.weekend.map((w) => ({ status: w.direction, start: minutesOf(w.start), end: minutesOf(w.end) })),
});

export function effectsOf(answer: Answer, rank: number): Effect[] {
  const out: Effect[] = [];
  for (const c of answer.changes) {
    if (!CHANGES_LANES.has(c.kind)) continue;
    for (const [s, e] of c.spans) {
      if (s === null) continue;
      out.push({ kind: c.kind as Effect['kind'], start: momentMs(s), end: e === null ? Infinity : momentMs(e), rank });
    }
  }
  return out;
}

/**
 * WSDOT sometimes moves a time on its page but not in an alert, like a 9 p.m. closure
 * becoming 10 p.m. Where a newer document has the same kind of change over mostly the
 * same hours (more than half of each span), the older span is dropped so the new times win.
 */
export function dropSuperseded(effects: Effect[]): Effect[] {
  const overlap = (a: Effect, b: Effect) => Math.min(a.end, b.end) - Math.max(a.start, b.start);
  return effects.filter(
    (old) =>
      !effects.some(
        (e) => e.rank > old.rank && e.kind === old.kind && 2 * overlap(e, old) > old.end - old.start && 2 * overlap(e, old) > e.end - e.start,
      ),
  );
}

/** Which effect decides a moment: the shortest span covering it, or none */
function deciding(t: number, effects: Effect[]): Effect | null {
  let best: Effect | null = null;
  for (const e of effects) {
    if (e.start > t || t >= e.end) continue;
    const len = e.end - e.start;
    const bestLen = best ? best.end - best.start : Infinity;
    if (!best || len < bestLen || (len === bestLen && e.rank > best.rank)) best = e;
  }
  return best;
}

export function statusAt(t: number, effects: Effect[], schedule: WeeklySchedule): { status: LaneStatus; by: Effect | null } {
  const by = deciding(t, effects);
  if (by && by.kind !== 'weekday_schedule' && by.kind !== 'weekend_schedule') return { status: by.kind, by };
  const day = Seattle.day(t);
  const tod = Seattle.time(t);
  const weekend = by ? by.kind === 'weekend_schedule' : Seattle.isWeekend(day);
  const window = (weekend ? schedule.weekend : schedule.weekday).find((w) => w.start <= tod && tod < w.end);
  return { status: window?.status ?? 'closed', by };
}

interface Piece extends Segment {
  /** True when the weekly schedule decided it, not a notice */
  fromSchedule: boolean;
}

/** The timeline from start to end, with no gaps, merging neighbors with the same status */
export function timeline(effects: Effect[], schedule: WeeklySchedule, start: number, end: number): Piece[] {
  const cuts = new Set<number>([start, end]);
  for (const e of effects) {
    if (e.start > start && e.start < end) cuts.add(e.start);
    if (e.end > start && e.end < end) cuts.add(e.end);
  }
  const times = new Set<number>([0]);
  for (const w of [...schedule.weekday, ...schedule.weekend]) times.add(w.start).add(w.end);
  for (let day = Seattle.addDays(Seattle.day(start), -1); Seattle.startOfDay(day) < end; day = Seattle.addDays(day, 1)) {
    for (const t of times) {
      const ms = Seattle.instant(day, t);
      if (ms > start && ms < end) cuts.add(ms);
    }
  }
  const sorted = [...cuts].sort((a, b) => a - b);
  const out: Piece[] = [];
  for (let i = 0; i + 1 < sorted.length; i++) {
    const { status, by } = statusAt(sorted[i], effects, schedule);
    const fromSchedule = by === null;
    const prev = out.at(-1);
    if (prev && prev.status === status && prev.fromSchedule === fromSchedule) prev.end = sorted[i + 1];
    else out.push({ start: sorted[i], end: sorted[i + 1], status, fromSchedule });
  }
  return out;
}

/** Stretches where two timelines differ, with each one's status */
export function differences(a: Segment[], b: Segment[]): { start: number; end: number; a: LaneStatus; b: LaneStatus }[] {
  const out: { start: number; end: number; a: LaneStatus; b: LaneStatus }[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const start = Math.max(a[i].start, b[j].start);
    const end = Math.min(a[i].end, b[j].end);
    if (end > start && a[i].status !== b[j].status) {
      const prev = out.at(-1);
      if (prev && prev.end === start && prev.a === a[i].status && prev.b === b[j].status) prev.end = end;
      else out.push({ start, end, a: a[i].status, b: b[j].status });
    }
    if (a[i].end <= b[j].end) i++;
    else j++;
  }
  return out;
}

const plain = (line: string) =>
  line
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#+\s*|^-\s+/, '')
    .replaceAll('**', '')
    .trim();

/** The text a notice came from */
export function quote(doc: ReadDocument, change: AnswerChange): string {
  const lines = numberedLines(doc.text);
  return change.lines.map((n) => plain(lines[n - 1] ?? '')).filter(Boolean).join('\n');
}

/** Links in the cited lines, falling back to the document's own link */
function linkFor(doc: ReadDocument, change: AnswerChange): string | null {
  const lines = numberedLines(doc.text);
  for (const n of change.lines) {
    const m = /\[[^\]]*\]\(([^)]+)\)/.exec(lines[n - 1] ?? '');
    if (m) return new URL(m[1], 'https://wsdot.wa.gov').toString();
  }
  return doc.link;
}

const describe = (s: LaneStatus) => TITLES[s].toLowerCase();

/** WSDOT alert categories for things that just happened, not planned work */
const INCIDENTS = new Set(['Collision', 'Incident', 'Disabled Vehicle', 'Debris', 'Fire', 'Water over Roadway', 'Hazardous Materials']);

/** "Update 8:39 AM : " or "Cleared 9:08 AM : " at the start of an alert */
const STAMP = /^(update|cleared)\s+\d{1,2}:\d{2}\s*[ap]\.?m\.?\s*:\s*/i;

const isIncident = (d: ReadDocument) => d.kind === 'alert' && INCIDENTS.has(d.category ?? '');

/** An incident alert as a card, or null once WSDOT marks it cleared */
export function incidentOf(d: ReadDocument): Incident | null {
  const stamp = STAMP.exec(d.text);
  if (stamp && /^cleared/i.test(stamp[1])) return null;
  return { title: d.category!, detail: d.text.slice(stamp?.[0].length ?? 0).trim(), start: d.window?.start ?? null, link: d.link };
}

/** Closures first, then other lane changes, then notices that don't change the lanes */
const ORDER: Record<Notice['kind'], number> = {
  closed: 0,
  northbound: 1,
  southbound: 1,
  weekday_schedule: 1,
  weekend_schedule: 1,
  unclear: 1,
  other: 2,
};

/** True when a has the same kind as b and every one of b's times */
const covers = (a: Notice, b: Notice) =>
  a.kind === b.kind &&
  b.spans.every((s) => s.start !== null && a.spans.some((o) => o.start === s.start && o.end === s.end));

/**
 * WSDOT often posts the same change on its page and in an alert. Keep the notice with
 * more times, but use the alert's link, since it points at this change.
 */
export function combine(notices: Notice[]): Notice[] {
  const out: Notice[] = [];
  for (const n of notices) {
    const i = out.findIndex((o) => covers(o, n) || covers(n, o));
    if (i === -1) {
      out.push(n);
      continue;
    }
    const keep = covers(out[i], n) ? out[i] : n;
    const other = keep === n ? out[i] : n;
    const link = other.source === 'alert' && keep.source === 'page' && other.link ? other.link : keep.link;
    out[i] = { ...keep, link };
  }
  return out.sort((a, b) => ORDER[a.kind] - ORDER[b.kind]);
}

export function resolve(input: ResolveInput): Published {
  const { now, alerts } = input;
  const today = Seattle.day(now);
  const horizon = {
    start: Seattle.startOfDay(Seattle.addDays(today, -1)),
    end: Seattle.startOfDay(Seattle.addDays(today, HORIZON_DAYS + 1)),
  };
  const clip = (d: Doubt): Doubt | null => {
    const start = Math.max(d.start, horizon.start);
    const end = Math.min(d.end, horizon.end);
    return end > start ? { ...d, start, end } : null;
  };

  // The page whose notices count: the current one once answered, otherwise the last answered one
  const current = input.page;
  const pageForNotices = current?.answers.length ? current : input.previousPage?.answers.length ? input.previousPage : null;
  const docs = [...(pageForNotices ? [pageForNotices] : []), ...alerts.filter((a) => a.answers.length)].sort(
    (a, b) => a.firstSeen - b.firstSeen,
  );
  const rank = new Map(docs.map((d, i) => [d, i]));

  const listed = pageForNotices?.answers[0].answer.schedule;
  const schedule = listed ? toSchedule(listed) : BUILT_IN_SCHEDULE;
  const primary = dropSuperseded(docs.flatMap((d) => effectsOf(d.answers[0].answer, rank.get(d)!)));
  const pieces = timeline(primary, schedule, horizon.start, horizon.end);
  const segments: Segment[] = [];
  for (const { start, end, status } of pieces) {
    const prev = segments.at(-1);
    if (prev?.status === status) prev.end = end;
    else segments.push({ start, end, status });
  }

  const doubts: Doubt[] = [];
  const add = (d: Doubt) => {
    const c = clip(d);
    if (!c) return;
    // Back-to-back stretches with the same reason become one
    const same = doubts.find((o) => o.end === c.start && o.title === c.title && o.detail === c.detail && o.source === c.source);
    if (same) same.end = c.end;
    else doubts.push(c);
  };

  // The page itself
  if (!current) {
    add({
      start: horizon.start,
      end: horizon.end,
      title: "Couldn't read WSDOT's page",
      detail: "The server hasn't been able to read WSDOT's express lanes page, so these are the usual hours with no notices.",
      link: null,
      source: 'page',
    });
  } else if (current.status !== 'answered' || !current.answers.length) {
    const checking = current.status === 'pending';
    add({
      start: Math.max(current.firstSeen, now - DAY),
      end: horizon.end,
      title: checking ? "Checking WSDOT's latest update" : "Couldn't read WSDOT's latest update",
      detail: checking
        ? 'WSDOT just changed its express lanes page. This usually clears up within a few minutes.'
        : "WSDOT changed its express lanes page and the server couldn't make sense of the new version, so these times may be out of date.",
      link: current.link,
      source: 'page',
      ...(checking ? { checking: true } : {}),
    });
  }
  if (pageForNotices && !listed) {
    for (const p of pieces) {
      if (!p.fromSchedule) continue;
      add({
        start: p.start,
        end: p.end,
        title: 'Usual hours not listed',
        detail: "WSDOT's page doesn't list its weekly schedule right now, so these are the hours it listed in Nov. 2026.",
        link: pageForNotices.link,
        source: 'page',
      });
    }
  }

  for (const alert of alerts) {
    if (alert.status === 'answered' && alert.answers.length) continue;
    const checking = alert.status === 'pending';
    add({
      start: alert.window?.start ?? alert.firstSeen,
      end: alert.window?.end ?? horizon.end,
      title: checking ? 'Checking a new WSDOT alert' : "Couldn't read a WSDOT alert",
      detail: checking
        ? 'WSDOT just posted an alert about the express lanes. This usually clears up within a few minutes.'
        : "WSDOT posted an alert about the express lanes that the server couldn't make sense of.",
      link: alert.link,
      source: 'alert',
      ...(checking ? { checking: true } : {}),
    });
  }

  // Notices that are unclear or have rough times
  const notices: Notice[] = [];
  for (const doc of docs) {
    const source = doc.kind;
    for (const c of doc.answers[0].answer.changes) {
      const link = linkFor(doc, c);
      const detail = quote(doc, c);
      const spans = c.spans.map(([s, e]) => ({ start: s === null ? null : momentMs(s), end: e === null ? null : momentMs(e) }));
      const lastEnd = Math.max(...spans.map((s) => s.end ?? Infinity));
      // An incident gets its own card instead
      if (lastEnd >= horizon.start && !isIncident(doc)) {
        notices.push({ title: c.title, detail, link, kind: c.kind, spans, startCertainty: c.start_certainty, endCertainty: c.end_certainty, source });
      }
      const why = c.note ? ` ${c.note}` : '';
      for (const { start, end } of spans) {
        if (c.kind === 'unclear') {
          add({
            start: start ?? doc.firstSeen,
            end: end ?? horizon.end,
            title: c.title,
            detail: `WSDOT posted a notice the server couldn't pin down.${why}`,
            link,
            source,
          });
          continue;
        }
        if (!CHANGES_LANES.has(c.kind) || start === null) continue;
        if (c.start_certainty === 'approximate') {
          add({ start: start - APPROXIMATE, end: start + APPROXIMATE, title: `${c.title}: start time is approximate`, detail: `WSDOT doesn't give an exact time.${why}`, link, source });
        }
        if (end !== null && c.end_certainty === 'approximate') {
          add({ start: end - APPROXIMATE, end: end + APPROXIMATE, title: `${c.title}: end time is approximate`, detail: `WSDOT doesn't give an exact time.${why}`, link, source });
        }
        if (end !== null && c.end_certainty === 'unknown') {
          add({ start: end, end: end + MIGHT_LAST_LONGER, title: `${c.title}: might last longer`, detail: `WSDOT doesn't say exactly when this ends.${why}`, link, source });
        }
      }
    }
  }

  // Where a second model read a document differently
  for (const doc of docs) {
    if (doc.answers.length < 2) continue;
    const alt = doc.answers[1];
    const altEffects = dropSuperseded(docs.flatMap((d) => effectsOf(d === doc ? alt.answer : d.answers[0].answer, rank.get(d)!)));
    const altSchedule = doc === pageForNotices && alt.answer.schedule ? toSchedule(alt.answer.schedule) : schedule;
    const other = timeline(altEffects, altSchedule, horizon.start, horizon.end);
    for (const d of differences(segments, other)) {
      add({
        start: d.start,
        end: d.end,
        title: 'Two readings of WSDOT disagree',
        detail: `${doc.answers[0].model} read WSDOT's ${doc.kind === 'page' ? 'page' : 'alert'} as ${describe(d.a)}, but ${alt.model} read it as ${describe(d.b)}.`,
        link: doc.link,
        source: 'models',
      });
    }
  }

  // Big holidays with no notice yet
  for (const h of holidaysBetween(today, Seattle.day(horizon.end - 1))) {
    const start = Seattle.startOfDay(h.days[0]);
    const end = Seattle.startOfDay(Seattle.addDays(h.days.at(-1)!, 1));
    if (now < start - HOLIDAY_WARNING || now >= end) continue;
    const mentioned = docs.some((d) =>
      d.answers[0].answer.changes.some((c) =>
        c.spans.some(([s, e]) => s !== null && momentMs(s) < end && (e === null || momentMs(e) > start)),
      ),
    );
    if (mentioned) continue;
    add({
      start,
      end,
      title: `No word yet on ${h.name}`,
      detail: `WSDOT has run the express lanes on its weekend schedule for ${h.name} in past years, but hasn't posted anything this year. The usual hours are shown.`,
      link: current?.link ?? null,
      source: 'holiday',
    });
  }

  doubts.sort((a, b) => a.start - b.start || a.end - b.end);
  const info = (d: ReadDocument): DocumentInfo => ({
    kind: d.kind,
    hash: d.hash,
    firstSeen: d.firstSeen,
    models: d.answers.map((a) => a.model),
    status: d.status,
    link: d.link,
  });
  return {
    publishedAt: now,
    horizon,
    schedule: listed ? schedule : null,
    segments,
    doubts,
    notices: combine(notices),
    incidents: alerts.filter(isIncident).flatMap((a) => incidentOf(a) ?? []),
    page: current ? info(current) : null,
    alerts: alerts.map(info),
  };
}
