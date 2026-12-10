import * as Format from '../core/format.ts';
import { BUILT_IN_SCHEDULE, type LaneStatus, type Published, TITLES, timeLabel, type WeeklySchedule } from '../core/models.ts';
import type { Answer, AnswerChange, Document } from '../llm/answer.ts';
import { momentMs } from '../llm/answer.ts';
import { differences, effectsOf, quote, type ReadDocument, timeline, toSchedule } from '../timeline/resolve.ts';
import { numberedLines } from '../wsdot/simplify.ts';
import { documentDiff, ranges } from './diff.ts';
import { STUCK_AFTER } from './refresh.ts';
import type { Block, Line, Span } from './render.ts';
import type { AnswerFile, Attempt } from './state.ts';

// The review of a Publish run, as blocks that render.ts draws as plain text and as HTML. It goes
// on the public log page, and to Andrew by email when something needs a look.

export interface DocumentReport {
  doc: Document;
  read: ReadDocument;
  file: AnswerFile | null;
  override: { answer: Answer; errors: string[]; warnings: string[] } | null;
  chains: string[][];
  /** The version before this one, if the server saw one */
  previous: { hash: string; doc: Document } | null;
  /** The notes from config/notes.json behind the answers shown */
  notes: string[];
  /** When the reading started: when the document appeared, or when the notes last changed */
  since: number;
  /** The notes changed, and the answers shown are from before, until the models read it again */
  rereading: boolean;
}

export interface EmailInput {
  before: Published | null;
  after: Published;
  now: number;
  documents: DocumentReport[];
  bucket: string;
  /** Add the aws commands for correcting a reading. Only the email has them. */
  commands?: boolean;
}

export interface Review {
  /** Like "2 changes for drivers". The email subject adds "I-5 express lanes: ". */
  title: string;
  /** What needs a look. Andrew is only emailed when there's at least one. */
  alarms: string[];
  blocks: Block[];
}

const PAGE_URL = 'https://andrewmacheret.com/projects/i5/';
const MAX_LINES = 25;
/** Model calls this close together came from one run of the Interpret Lambda */
const SAME_RUN = 5 * 60_000;

const lower = (s: LaneStatus) => TITLES[s].toLowerCase();
const at = (ms: number) => `${Format.shortDate(ms)} ${Format.clock(ms)}`;
const range = (start: number, end: number) => `${at(start)} to ${at(end)}`;
const muted = (text: string): Span => ({ text, tone: 'muted' });
const bold = (text: string): Span => ({ text, bold: true });

function limited(lines: Line[], what: string): Line[] {
  if (lines.length <= MAX_LINES) return lines;
  return [...lines.slice(0, MAX_LINES), [muted(`...and ${lines.length - MAX_LINES} more ${what}`)]];
}

const list = (lines: Line[]): Block => ({ kind: 'list', items: lines.map((line) => ({ line })) });

/** Stretches from now on where the lanes are now shown differently */
export function driverChanges(before: Published | null, after: Published, now: number) {
  if (!before) return [];
  const start = Math.max(now, before.horizon.start, after.horizon.start);
  const end = Math.min(before.horizon.end, after.horizon.end);
  return differences(before.segments, after.segments)
    .map((d) => ({ ...d, start: Math.max(d.start, start), end: Math.min(d.end, end) }))
    .filter((d) => d.end > d.start);
}

function scheduleLines(s: WeeklySchedule): Line[] {
  const part = (list: WeeklySchedule['weekday']) =>
    list.map((w) => `${TITLES[w.status]} ${timeLabel(w.start)} to ${timeLabel(w.end)}`).join(', ');
  return [[bold('Weekdays: '), part(s.weekday)], [bold('Weekends: '), part(s.weekend)]];
}

function spanText(c: AnswerChange): string[] {
  return c.spans.map(([s, e]) => {
    if (s === null) return 'no dates';
    return e === null ? `from ${at(momentMs(s))}, no end` : range(momentMs(s), momentMs(e));
  });
}

const lineRefs = (nums: number[]) => `${new Set(nums).size === 1 ? 'line' : 'lines'} ${ranges(nums)}`;

/** The timeline one answer alone gives, for comparing two models */
function soloTimeline(answer: Answer, published: Published) {
  const schedule = answer.schedule ? toSchedule(answer.schedule) : (published.schedule ?? BUILT_IN_SCHEDULE);
  return timeline(effectsOf(answer, 0), schedule, published.horizon.start, published.horizon.end);
}

const docName = (r: DocumentReport) =>
  r.read.kind === 'page' ? `WSDOT's page (version ${r.read.hash.slice(0, 8)})` : `WSDOT alert ${r.doc.alert?.id ?? r.read.hash.slice(0, 8)}`;

const minutes = (ms: number) => {
  const m = Math.round(ms / 60_000);
  return m < 120 ? `${m} minutes` : `${Math.round(m / 60)} hours`;
};

/** Where the two chains' answers give different lanes from now on, or null with fewer than two */
function disagreement(read: ReadDocument, input: EmailInput) {
  if (read.answers.length < 2) return null;
  const [a, b] = read.answers;
  const diffs = differences(soloTimeline(a.answer, input.after), soloTimeline(b.answer, input.after)).filter((d) => d.end > input.now);
  return { a: a.model, b: b.model, diffs };
}

const isStuck = (r: DocumentReport, now: number) => r.read.status === 'pending' && now - r.since > STUCK_AFTER;

/** "3 min after it appeared", or after the notes changed when the reading started over */
const sinceText = (r: DocumentReport, now: number) =>
  `${minutes(now - r.since)} after ${r.since > r.read.firstSeen ? 'your notes changed' : 'it appeared'}`;

/** The whole document with its line numbers, marked against the last version when there is one */
function changesBlocks(r: DocumentReport): Block[] {
  const after = numberedLines(r.doc.text);
  if (!r.previous) {
    return [
      { kind: 'heading', text: `The whole ${r.read.kind === 'page' ? 'page' : 'alert'}` },
      { kind: 'para', line: [muted('The server has no earlier version to compare.')] },
      { kind: 'diff', diff: documentDiff(after, after), compared: false },
    ];
  }
  const diff = documentDiff(numberedLines(r.previous.doc.text), after);
  const out: Block[] = [{ kind: 'heading', text: `What changed since the last version (${r.previous.hash.slice(0, 8)})` }];
  if (!diff.rows.some((row) => row.op !== ' ')) out.push({ kind: 'para', line: [muted('No line changed, only blank lines or details outside the text.')] });
  out.push({ kind: 'diff', diff, compared: true });
  return out;
}

const OUTCOME_TONE: Record<Attempt['outcome'], Span['tone']> = {
  passed: 'good',
  'failed checks': 'bad',
  rejected: 'bad',
  other: 'bad',
  overloaded: 'warn',
  timeout: 'warn',
  'rate-minute': 'warn',
  'rate-day': 'warn',
};

/** Every model call, grouped by run, each with its errors on their own lines */
function callsBlocks(file: AnswerFile): Block[] {
  const runs: Attempt[][] = [];
  for (const a of [...file.attempts].sort((x, y) => x.at - y.at)) {
    const run = runs.at(-1);
    if (run && a.at - run[0].at < SAME_RUN) run.push(a);
    else runs.push([a]);
  }
  const tries = new Map<string, number>();
  const out: Block[] = [{ kind: 'heading', text: 'How it was read' }];
  for (const run of runs) {
    out.push({ kind: 'label', text: `Run at ${at(run[0].at)}` });
    out.push({
      kind: 'list',
      items: run.map((a) => {
        const n = (tries.get(a.model) ?? 0) + 1;
        tries.set(a.model, n);
        const result = file.results.find((x) => x.model === a.model && x.at === a.at);
        const time = result ? `, ${result.seconds.toFixed(1)}s` : '';
        const errors = result ? result.errors : a.outcome === 'passed' || !a.detail ? [] : [a.detail];
        const blocks: Block[] = [];
        if (errors.length) blocks.push(list(errors.map((e) => [muted(e.trim())])));
        if (result?.warnings.length) blocks.push(list(result.warnings.map((w) => [{ text: `Warning: ${w}`, tone: 'warn' }])));
        return { line: [bold(a.model), `, call ${n}: `, { text: a.outcome, tone: OUTCOME_TONE[a.outcome], bold: true }, time], blocks };
      }),
    });
  }
  return out;
}

function documentBlocks(r: DocumentReport, input: EmailInput): Block[] {
  const { doc, read, file, override } = r;
  const folder = `s3://${input.bucket}/${read.kind === 'page' ? 'pages' : 'alerts'}/${read.hash}`;
  const out: Block[] = [
    {
      kind: 'title',
      text:
        read.kind === 'page'
          ? `WSDOT's express lanes page changed (version ${read.hash.slice(0, 8)})`
          : `WSDOT alert ${doc.alert?.id} (${doc.alert?.category})`,
    },
  ];
  const facts: (string | Span)[] = [muted(`First seen ${at(read.firstSeen)}`)];
  if (doc.alert && (doc.alert.start !== null || doc.alert.end !== null)) {
    facts.push(muted(`. WSDOT shows it ${doc.alert.start !== null ? `from ${at(doc.alert.start)}` : ''}${doc.alert.end !== null ? ` to ${at(doc.alert.end)}` : ''}`));
  }
  if (read.link) facts.push(muted('. '), { text: read.link, link: read.link });
  out.push({ kind: 'para', line: facts });
  out.push(...changesBlocks(r));

  out.push({ kind: 'heading', text: 'Reading' });
  if (read.status === 'pending') {
    out.push({
      kind: 'para',
      line: [
        { text: `Not read yet, ${sinceText(r, input.now)}.`, tone: isStuck(r, input.now) ? 'bad' : 'warn', bold: true },
        " Until it is, the last version's notices count.",
      ],
    });
  } else if (read.status === 'failed') {
    out.push({
      kind: 'para',
      line: [{ text: "Couldn't read it. No model gave an answer that passed the checks, so the page shows a warning instead.", tone: 'bad', bold: true }],
    });
  } else if (override) {
    out.push({ kind: 'para', line: [bold('Using your correction (override.json).')] });
    if (override.errors.length) out.push(list(override.errors.map((e) => [{ text: `Check failed: ${e}`, tone: 'bad' }])));
  } else {
    out.push({ kind: 'para', line: ['Read by ', bold(read.answers.map((a) => a.model).join(' and ')), '.'] });
  }
  if (r.rereading) {
    out.push({ kind: 'para', line: [{ text: 'Your notes changed.', tone: 'warn', bold: true }, ' Until the models read it again, their last reading counts.'] });
  }
  if (r.notes.length && !override) out.push({ kind: 'para', line: [muted('With your notes:')] }, list(r.notes));

  const split = disagreement(read, input);
  if (split) {
    const { a, b, diffs } = split;
    if (!diffs.length) out.push({ kind: 'para', line: [{ text: `${a} and ${b} agree on every time.`, tone: 'good' }] });
    else {
      out.push({ kind: 'para', line: [{ text: `${a} and ${b} disagree.`, tone: 'warn', bold: true }, ' The page warns drivers during these times:'] });
      out.push(list(limited(diffs.map((d) => `${range(Math.max(d.start, input.now), d.end)}: ${lower(d.a)} or ${lower(d.b)}`), 'times')));
    }
  }

  const main = read.answers[0]?.answer;
  if (main) {
    const reading: Block[] = [];
    if (main.schedule) reading.push({ kind: 'heading', text: 'Weekly schedule' }, list(scheduleLines(toSchedule(main.schedule))));
    reading.push({ kind: 'heading', text: main.changes.length ? 'Notices' : 'Notices: none' });
    if (main.changes.length) {
      reading.push({
        kind: 'list',
        items: main.changes.map((c, i) => {
          const certainty =
            c.start_certainty === 'exact' && c.end_certainty === 'exact' ? '' : ` (start ${c.start_certainty}, end ${c.end_certainty})`;
          const blocks: Block[] = [
            list(limited(spanText(c), 'times')),
            { kind: 'para', line: [muted(`From ${lineRefs(c.lines)}:`)] },
            { kind: 'quote', lines: quote(read, c).split('\n') },
          ];
          if (c.note) blocks.push({ kind: 'para', line: [muted('Note: '), c.note] });
          return { line: [bold(`${i + 1}. ${c.title}`), `: ${c.kind.replace('_', ' ')}${certainty}`], blocks };
        }),
      });
    }
    const n = main.changes.length;
    const what = [main.schedule ? 'weekly schedule' : '', `${n} ${n === 1 ? 'notice' : 'notices'}`].filter(Boolean).join(', ');
    out.push({ kind: 'details', summary: `What the models read (${what})`, blocks: reading });
    if (main.problems.length) out.push({ kind: 'heading', text: 'Problems the model noted' }, list(main.problems));
    const lines = numberedLines(doc.text);
    if (main.ignored.length) {
      out.push({
        kind: 'details',
        summary: `Lines the models left out (${main.ignored.length})`,
        blocks: [list(main.ignored.map((n) => [muted(`${n}: `), lines[n - 1] ?? '']))],
      });
    }
  }

  if (file && (file.results.length || file.attempts.length)) out.push(...callsBlocks(file));

  if (!input.commands) return out;
  out.push(
    { kind: 'heading', text: 'To correct it' },
    {
      kind: 'code',
      lines: [
        `aws s3 cp ${folder}/answer.json answer.json --profile personal`,
        '# Copy the best "answer" from results into override.json and fix it, then:',
        `aws s3 cp override.json ${folder}/override.json --profile personal`,
        "# To go back to the models' reading:",
        `aws s3 rm ${folder}/override.json --profile personal`,
        '# Or give the models a note, and they read everything up now again (in i5-server-lambdas):',
        'npm run note -- add "<what the models should know>" --until YYYY-MM-DD',
      ],
    },
  );
  return out;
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

/** What needs a look, most serious first, with the title that goes with the first */
function alarmsOf(input: EmailInput): { title: string; text: string }[] {
  const out: { rank: number; title: string; text: string }[] = [];
  for (const r of input.documents) {
    const name = docName(r);
    if (r.read.status === 'failed') out.push({ rank: 0, title: "Couldn't read WSDOT's update", text: `No model could read ${name}` });
    if (isStuck(r, input.now)) {
      out.push({ rank: 1, title: "WSDOT's update still isn't read", text: `${name} is still unread ${sinceText(r, input.now)}` });
    }
    if (r.override?.errors.length) out.push({ rank: 2, title: 'Your correction fails its checks', text: `Your override.json for ${name} fails its checks` });
    const split = disagreement(r.read, input);
    if (split?.diffs.length) out.push({ rank: 3, title: 'The models disagree', text: `${split.a} and ${split.b} disagree on ${name}` });
  }
  return out.sort((a, b) => a.rank - b.rank);
}

/** The review of one Publish run, or null when nothing happened worth a log entry */
export function composeReview(input: EmailInput): Review | null {
  const changes = driverChanges(input.before, input.after, input.now);
  if (!changes.length && !input.documents.length) return null;

  const alarms = alarmsOf(input);
  const n = changes.length;
  let title: string;
  if (alarms.length) title = alarms[0].title;
  else if (n) title = `${n} ${n === 1 ? 'change' : 'changes'} for drivers`;
  else if (input.documents.some((d) => d.read.status === 'answered')) title = 'WSDOT update read, no change for drivers';
  else title = 'No change for drivers';

  const blocks: Block[] = [{ kind: 'heading', text: 'What changes for drivers' }];
  if (!input.before) blocks.push({ kind: 'para', line: 'This is the first timeline the server published.' });
  else if (!n) blocks.push({ kind: 'para', line: 'Nothing. The lanes are shown the same as before.' });
  else {
    blocks.push(
      list(
        limited(
          changes.map((c) => [`${range(c.start, c.end)}: `, bold(`now ${lower(c.b)}`), `, was ${lower(c.a)}`]),
          'changes',
        ),
      ),
    );
    for (const why of reasons(input)) blocks.push({ kind: 'para', line: [muted('Why: '), why] });
  }

  const doubts = input.after.doubts.filter((d) => d.end > input.now && d.start < input.now + 14 * 24 * 60 * 60_000);
  if (doubts.length) {
    blocks.push(
      { kind: 'heading', text: 'Warnings drivers see in the next two weeks' },
      list(limited(doubts.map((d) => [`${range(Math.max(d.start, input.now), d.end)}: `, { text: d.title, tone: 'warn' }]), 'warnings')),
    );
  }

  for (const d of input.documents) blocks.push(...documentBlocks(d, input));
  blocks.push({ kind: 'para', line: [muted('The page: '), { text: PAGE_URL, link: PAGE_URL }] });
  return { title, alarms: alarms.map((a) => a.text), blocks };
}
