import * as Format from '../core/format.ts';
import { BUILT_IN_SCHEDULE, type LaneStatus, type Published, TITLES, timeLabel, type WeeklySchedule } from '../core/models.ts';
import type { Answer, AnswerChange, Document } from '../llm/answer.ts';
import { momentMs } from '../llm/answer.ts';
import { differences, effectsOf, quote, type ReadDocument, timeline, toSchedule } from '../timeline/resolve.ts';
import { numberedLines } from '../wsdot/simplify.ts';
import type { AnswerFile } from './state.ts';

// The review email. Written as plain text, and also sent as HTML in a fixed-width font so the diff lines up.

export interface DocumentReport {
  doc: Document;
  read: ReadDocument;
  file: AnswerFile | null;
  override: { answer: Answer; errors: string[]; warnings: string[] } | null;
  chains: string[][];
  /** The version before this one, if the server saw one */
  previous: { hash: string; doc: Document } | null;
}

export interface EmailInput {
  before: Published | null;
  after: Published;
  now: number;
  documents: DocumentReport[];
  bucket: string;
}

const PAGE_URL = 'https://andrewmacheret.com/projects/i5/';
const MAX_LINES = 25;

const lower = (s: LaneStatus) => TITLES[s].toLowerCase();
const at = (ms: number) => `${Format.shortDate(ms)} ${Format.clock(ms)}`;
const range = (start: number, end: number) => `${at(start)} to ${at(end)}`;
const indent = (text: string, by = '    ') => text.split('\n').map((l) => by + l).join('\n');

function limited(lines: string[], what: string): string[] {
  if (lines.length <= MAX_LINES) return lines;
  return [...lines.slice(0, MAX_LINES), `  ...and ${lines.length - MAX_LINES} more ${what}`];
}

/** Stretches from now on where the lanes are now shown differently */
export function driverChanges(before: Published | null, after: Published, now: number) {
  if (!before) return [];
  const start = Math.max(now, before.horizon.start, after.horizon.start);
  const end = Math.min(before.horizon.end, after.horizon.end);
  return differences(before.segments, after.segments)
    .map((d) => ({ ...d, start: Math.max(d.start, start), end: Math.min(d.end, end) }))
    .filter((d) => d.end > d.start);
}

function scheduleText(s: WeeklySchedule): string {
  const part = (list: WeeklySchedule['weekday']) =>
    list.map((w) => `${TITLES[w.status]} ${timeLabel(w.start)} to ${timeLabel(w.end)}`).join(', ');
  return `Weekdays: ${part(s.weekday)}\n  Weekends: ${part(s.weekend)}`;
}

function spanText(c: AnswerChange): string[] {
  return c.spans.map(([s, e]) => {
    if (s === null) return 'no dates';
    return e === null ? `from ${at(momentMs(s))}, no end` : range(momentMs(s), momentMs(e));
  });
}

function lineRefs(nums: number[]): string {
  const sorted = [...new Set(nums)].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < sorted.length; i++) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    parts.push(i === j ? `${sorted[i]}` : `${sorted[i]}-${sorted[j]}`);
    i = j;
  }
  return `${sorted.length === 1 ? 'line' : 'lines'} ${parts.join(', ')}`;
}

export interface DiffLine {
  op: ' ' | '-' | '+';
  text: string;
  /** The line's number in the new version, or null for a removed line */
  n: number | null;
}

/** Every line of both versions, marking the ones removed and added (a longest-common-subsequence diff) */
export function lineDiff(before: string[], after: string[]): DiffLine[] {
  const keep = Array.from({ length: before.length + 1 }, () => new Array<number>(after.length + 1).fill(0));
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      keep[i][j] = before[i] === after[j] ? keep[i + 1][j + 1] + 1 : Math.max(keep[i + 1][j], keep[i][j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && before[i] === after[j]) {
      out.push({ op: ' ', text: after[j], n: ++j });
      i++;
    } else if (i < before.length && (j === after.length || keep[i + 1][j] >= keep[i][j + 1])) {
      out.push({ op: '-', text: before[i++], n: null });
    } else {
      out.push({ op: '+', text: after[j], n: ++j });
    }
  }
  return out;
}

/** The whole document with its line numbers, marked against the last version when there is one */
function changesSection(r: DocumentReport): string[] {
  const what = r.read.kind === 'page' ? 'page' : 'alert';
  const after = numberedLines(r.doc.text);
  const before = r.previous ? numberedLines(r.previous.doc.text) : null;
  const lines = before ? lineDiff(before, after) : after.map((text, i) => ({ op: ' ' as const, text, n: i + 1 }));
  const width = String(after.length).length;
  const out = [
    before
      ? `What changed since the last version (${r.previous!.hash.slice(0, 8)}): - removed, + added`
      : `The whole ${what} (the server has no earlier version to compare)`,
  ];
  if (before && !lines.some((l) => l.op !== ' ')) out.push('  (no line changed, only blank lines or details outside the text)');
  for (const l of lines) out.push(`  ${l.n === null ? ' '.repeat(width) : String(l.n).padStart(width)} ${l.op} ${l.text}`);
  return out;
}

/** The timeline one answer alone gives, for comparing two models */
function soloTimeline(answer: Answer, published: Published) {
  const schedule = answer.schedule ? toSchedule(answer.schedule) : (published.schedule ?? BUILT_IN_SCHEDULE);
  return timeline(effectsOf(answer, 0), schedule, published.horizon.start, published.horizon.end);
}

function documentSection(r: DocumentReport, input: EmailInput): string {
  const { doc, read, file, override } = r;
  const out: string[] = [];
  const folder = `s3://${input.bucket}/${read.kind === 'page' ? 'pages' : 'alerts'}/${read.hash}`;
  const title =
    read.kind === 'page'
      ? `WSDOT's express lanes page changed (version ${read.hash.slice(0, 8)}, first seen ${at(read.firstSeen)})`
      : `WSDOT alert ${doc.alert?.id} (${doc.alert?.category}, first seen ${at(read.firstSeen)})`;
  out.push(title, '='.repeat(Math.min(title.length, 72)));
  if (read.link) out.push(read.link);
  if (doc.alert && (doc.alert.start !== null || doc.alert.end !== null)) {
    out.push(`WSDOT shows it ${doc.alert.start !== null ? `from ${at(doc.alert.start)}` : ''}${doc.alert.end !== null ? ` to ${at(doc.alert.end)}` : ''}`);
  }
  out.push('', ...changesSection(r));

  if (read.status === 'failed') {
    out.push('', "Couldn't read it. No model gave an answer that passed the checks, so the page shows a warning instead.");
  } else if (override) {
    out.push('', 'Using your correction (override.json).');
    for (const e of override.errors) out.push(`  Check failed: ${e}`);
  } else {
    out.push('', `Read by ${read.answers.map((a) => a.model).join(' and ')}.`);
  }

  const main = read.answers[0]?.answer;
  if (main) {
    if (main.schedule) out.push('', 'Weekly schedule', `  ${scheduleText(toSchedule(main.schedule))}`);
    out.push('', main.changes.length ? 'Notices' : 'Notices: none');
    main.changes.forEach((c, i) => {
      const certainty =
        c.start_certainty === 'exact' && c.end_certainty === 'exact' ? '' : ` (start ${c.start_certainty}, end ${c.end_certainty})`;
      out.push(`  ${i + 1}. ${c.title}: ${c.kind.replace('_', ' ')}${certainty}`);
      for (const s of limited(spanText(c), 'times')) out.push(`       ${s}`);
      out.push(`     From ${lineRefs(c.lines)}:`, indent(quote(read, c), '       | '));
      if (c.note) out.push(`     Note: ${c.note}`);
    });
    const lines = numberedLines(doc.text);
    if (main.ignored.length) {
      out.push('', 'Lines left out');
      for (const n of main.ignored) out.push(`  ${n}: ${(lines[n - 1] ?? '').slice(0, 160)}`);
    }
    if (main.problems.length) {
      out.push('', 'Problems the model noted');
      for (const p of main.problems) out.push(`  - ${p}`);
    }
  }

  // How each model did
  if (file && (file.results.length || file.attempts.length)) {
    out.push('', 'How it was read');
    const tries = new Map<string, number>();
    for (const a of file.attempts) {
      const n = (tries.get(a.model) ?? 0) + 1;
      tries.set(a.model, n);
      const result = file.results.find((x) => x.model === a.model && x.at === a.at);
      const time = result ? `, ${result.seconds.toFixed(1)}s` : '';
      out.push(`  ${a.model}, call ${n}: ${a.outcome}${time}${a.detail && a.outcome !== 'passed' ? ` (${a.detail.slice(0, 200)})` : ''}`);
      for (const w of result?.warnings ?? []) out.push(`    Warning: ${w}`);
    }
  }
  if (read.answers.length >= 2) {
    const [a, b] = read.answers;
    const diffs = differences(soloTimeline(a.answer, input.after), soloTimeline(b.answer, input.after)).filter(
      (d) => d.end > input.now,
    );
    if (!diffs.length) out.push('', `${a.model} and ${b.model} agree on every time.`);
    else {
      out.push('', `${a.model} and ${b.model} disagree. The page warns drivers during these times:`);
      for (const d of limited(
        diffs.map((d) => `  ${range(Math.max(d.start, input.now), d.end)}: ${lower(d.a)} or ${lower(d.b)}`),
        'times',
      )) {
        out.push(d);
      }
    }
  }

  out.push(
    '',
    'To correct it',
    `  aws s3 cp ${folder}/answer.json answer.json --profile personal`,
    '  Copy the best "answer" from results into override.json and fix it, then:',
    `  aws s3 cp override.json ${folder}/override.json --profile personal`,
    `  To go back to the models' reading: aws s3 rm ${folder}/override.json --profile personal`,
  );
  return out.join('\n');
}

/** What happened since the last timeline, besides the documents the email covers */
function reasons({ before, after, documents }: EmailInput): string[] {
  if (!before) return [];
  const out: string[] = [];
  for (const a of before.alerts) {
    if (!after.alerts.some((b) => b.hash === a.hash)) out.push(`WSDOT took down an alert, so its notices no longer count (${a.link ?? a.hash})`);
  }
  const page = after.page;
  if (page && page.hash !== before.page?.hash && page.status !== 'answered' && !documents.some((d) => d.read.hash === page.hash)) {
    out.push("WSDOT changed its page. It hasn't been read yet, so the last version's notices count for now.");
  }
  return out;
}

/** The plain text email as HTML: the same text in a fixed-width font, with links you can click */
export function emailHtml(body: string): string {
  const escaped = body.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const linked = escaped.replace(/https?:\/\/[^\s)]+/g, (url) => `<a href="${url.replaceAll('"', '&quot;')}">${url}</a>`);
  const style = "font-family: Menlo, Consolas, 'Courier New', monospace; font-size: 13px; white-space: pre-wrap; overflow-wrap: anywhere";
  return `<!DOCTYPE html>\n<html><body><pre style="${style}">${linked}</pre></body></html>\n`;
}

export function composeEmail(input: EmailInput): { subject: string; body: string } | null {
  const changes = driverChanges(input.before, input.after, input.now);
  if (!changes.length && !input.documents.length) return null;

  const failed = input.documents.some((d) => d.read.status === 'failed');
  const n = changes.length;
  let subject: string;
  if (failed) subject = "I-5 express lanes: couldn't read WSDOT's update";
  else if (n) subject = `I-5 express lanes: ${n} ${n === 1 ? 'change' : 'changes'} for drivers`;
  else subject = 'I-5 express lanes: WSDOT update read, no change for drivers';

  const out: string[] = [];
  out.push('What changes for drivers');
  if (!input.before) out.push('  This is the first timeline the server published.');
  else if (!n) out.push('  Nothing. The lanes are shown the same as before.');
  for (const line of limited(
    changes.map((c) => `  ${range(c.start, c.end)}: now ${lower(c.b)}, was ${lower(c.a)}`),
    'changes',
  )) {
    out.push(line);
  }
  if (n) for (const why of reasons(input)) out.push(`  Why: ${why}`);

  const doubts = input.after.doubts.filter((d) => d.end > input.now && d.start < input.now + 14 * 24 * 60 * 60_000);
  if (doubts.length) {
    out.push('', 'Warnings drivers see in the next two weeks');
    for (const d of limited(doubts.map((d) => `  ${range(Math.max(d.start, input.now), d.end)}: ${d.title}`), 'warnings')) {
      out.push(d);
    }
  }

  for (const d of input.documents) out.push('', '', documentSection(d, input));
  out.push('', '', `The page: ${PAGE_URL}`);
  return { subject, body: `${out.join('\n')}\n` };
}
