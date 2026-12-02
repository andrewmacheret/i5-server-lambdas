import { type DiffRow, type DocumentDiff, ranges } from './diff.ts';

// Draws the review email as plain text and as HTML from the same blocks.
// The HTML never sets a text or page color, so mail apps in dark mode keep their own.
// Colors are mid tones and see-through backgrounds that read on black and on white.

export type Tone = 'good' | 'bad' | 'warn' | 'muted';

export interface Span {
  text: string;
  tone?: Tone;
  bold?: boolean;
  link?: string;
  code?: boolean;
}

/** One line of text, made of plain strings and styled spans */
export type Line = string | (string | Span)[];

export type Block =
  /** A document's heading, like "WSDOT alert 727762" */
  | { kind: 'title'; text: string }
  | { kind: 'heading'; text: string }
  | { kind: 'para'; line: Line }
  /** A small muted line that starts a group, like "Run at Wed, Dec 2 8:13 AM" */
  | { kind: 'label'; text: string }
  /** Items with optional blocks under each, like a notice's times and quote */
  | { kind: 'list'; items: { line: Line; blocks?: Block[] }[] }
  | { kind: 'quote'; lines: string[] }
  | { kind: 'code'; lines: string[] }
  /** A section the reader opens, collapsed by default in mail apps that support it (Gmail shows it open) */
  | { kind: 'details'; summary: string; blocks: Block[] }
  /** A whole document, marked against its last version when there is one */
  | { kind: 'diff'; diff: DocumentDiff; compared: boolean };

const spans = (line: Line): Span[] => (typeof line === 'string' ? [{ text: line }] : line.map((s) => (typeof s === 'string' ? { text: s } : s)));

// Plain text

const plain = (line: Line) => spans(line).map((s) => s.text).join('');

function diffSummary(d: DocumentDiff): { label: string; tone: Tone; text: string }[] {
  return [
    { label: 'Lines added', tone: 'good', text: d.added.length ? ranges(d.added) : 'none' },
    { label: 'Lines removed', tone: 'bad', text: d.removed.length ? `${ranges(d.removed)} (old line numbers)` : 'none' },
    {
      label: 'Lines modified',
      tone: 'warn',
      text: d.modified.length ? d.modified.map((m) => (m.old === m.new ? `${m.new}` : `${m.new} (was ${m.old})`)).join(', ') : 'none',
    },
  ];
}

function textBlock(b: Block, indent: string): string[] {
  switch (b.kind) {
    case 'title':
      return [b.text, '='.repeat(Math.min(b.text.length, 72))];
    case 'heading':
      return [indent + b.text];
    case 'para':
      return [indent + plain(b.line)];
    case 'label':
      return [indent + b.text];
    case 'list':
      return b.items.flatMap((item) => [`${indent}  ${plain(item.line)}`, ...(item.blocks ?? []).flatMap((c) => textBlock(c, `${indent}      `))]);
    case 'quote':
      return b.lines.map((l) => `${indent}| ${l}`);
    case 'code':
      return b.lines.map((l) => `${indent}  ${l}`);
    case 'details':
      return [indent + b.summary, ...b.blocks.flatMap((c) => ['', ...textBlock(c, `${indent}  `)])];
    case 'diff': {
      const width = String(Math.max(b.diff.rows.length, 1)).length;
      const num = (n: number | null) => (n === null ? ' '.repeat(width) : String(n).padStart(width));
      const rows = b.diff.rows.map((r) => (b.compared ? `  ${num(r.old)} ${num(r.new)} ${r.op} ${r.text}` : `  ${num(r.new)} ${r.text}`));
      return b.compared ? [...rows, '', ...diffSummary(b.diff).map((s) => `  ${s.label}: ${s.text}`)] : rows;
    }
  }
}

export function renderText(blocks: Block[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    if (out.length) out.push(...(b.kind === 'title' ? ['', ''] : ['']));
    out.push(...textBlock(b, ''));
  }
  return `${out.join('\n')}\n`;
}

// HTML

const COLORS: Record<Tone, string> = { good: '#2ea043', bad: '#e5534b', warn: '#d29922', muted: '#8b949e' };
const ADDED = 'rgba(46, 160, 67, 0.16)';
const REMOVED = 'rgba(229, 83, 75, 0.16)';
const ADDED_WORD = 'rgba(46, 160, 67, 0.45)';
const REMOVED_WORD = 'rgba(229, 83, 75, 0.45)';
const LINE = 'rgba(128, 128, 128, 0.35)';
const SANS = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const MONO = "ui-monospace, Menlo, Consolas, 'Courier New', monospace";

const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

function spanHtml(s: Span): string {
  const style = [
    s.tone ? `color: ${COLORS[s.tone]}` : '',
    s.bold ? 'font-weight: 600' : '',
    s.code ? `font-family: ${MONO}; font-size: 12px` : '',
  ].filter(Boolean);
  const inner = escape(s.text);
  const styled = style.length ? `<span style="${style.join('; ')}">${inner}</span>` : inner;
  return s.link ? `<a href="${escape(s.link)}">${styled}</a>` : styled;
}

const lineHtml = (line: Line) => spans(line).map(spanHtml).join('');

function rowHtml(r: DiffRow, compared: boolean): string {
  const bg = r.op === '+' ? ADDED : r.op === '-' ? REMOVED : '';
  const cell = (content: string, style: string) => `<td style="${bg ? `background: ${bg}; ` : ''}vertical-align: top; ${style}">${content}</td>`;
  const num = (n: number | null) => cell(n === null ? '' : String(n), `color: ${COLORS.muted}; text-align: right; padding: 0 6px; white-space: nowrap`);
  const word = r.op === '+' ? ADDED_WORD : REMOVED_WORD;
  const text = r.words
    ? r.words.map((p) => (p.changed ? `<span style="background: ${word}; border-radius: 2px">${escape(p.text)}</span>` : escape(p.text))).join('')
    : escape(r.text);
  const mark = cell(r.op === ' ' ? '' : r.op, `color: ${r.op === '+' ? COLORS.good : COLORS.bad}; padding: 0 4px; font-weight: 600`);
  return `<tr>${compared ? num(r.old) : ''}${num(r.new)}${compared ? mark : ''}${cell(text, 'white-space: pre-wrap; word-break: break-word; padding: 0 8px 0 0; width: 100%')}</tr>`;
}

function blockHtml(b: Block, depth = 0): string {
  switch (b.kind) {
    case 'title':
      return `<h2 style="font-size: 18px; font-weight: 600; margin: 32px 0 6px; padding-bottom: 6px; border-bottom: 1px solid ${LINE}">${escape(b.text)}</h2>`;
    case 'heading':
      return `<h3 style="font-size: 15px; font-weight: 600; margin: 20px 0 6px">${escape(b.text)}</h3>`;
    case 'para':
      return `<p style="margin: ${depth ? 4 : 6}px 0">${lineHtml(b.line)}</p>`;
    case 'label':
      return `<p style="margin: 16px 0 4px; color: ${COLORS.muted}; font-size: 12px; font-weight: 600">${escape(b.text)}</p>`;
    case 'list':
      // Top-level items get room between them. Lists inside an item stay tight.
      return `<ul style="margin: ${depth ? 2 : 6}px 0; padding-left: 20px">${b.items
        .map((i) => `<li style="margin: 0 0 ${depth ? 1 : 10}px">${lineHtml(i.line)}${(i.blocks ?? []).map((c) => blockHtml(c, depth + 1)).join('')}</li>`)
        .join('')}</ul>`;
    case 'quote':
      return `<blockquote style="margin: 6px 0; padding: 2px 0 2px 10px; border-left: 3px solid ${LINE}">${b.lines.map((l) => `<div>${escape(l)}</div>`).join('')}</blockquote>`;
    case 'details':
      return `<details style="margin: 14px 0"><summary style="font-size: 15px; font-weight: 600; cursor: pointer">${escape(b.summary)}</summary><div style="padding-left: 14px">${b.blocks.map((c) => blockHtml(c, depth)).join('')}</div></details>`;
    case 'code':
      return `<pre style="margin: 6px 0; padding: 10px; border-radius: 6px; background: rgba(128, 128, 128, 0.14); font-family: ${MONO}; font-size: 12px; white-space: pre-wrap; word-break: break-all">${b.lines.map(escape).join('\n')}</pre>`;
    case 'diff': {
      const table = `<table cellpadding="0" cellspacing="0" style="border-collapse: collapse; width: 100%; font-family: ${MONO}; font-size: 12px; line-height: 1.55">${b.diff.rows
        .map((r) => rowHtml(r, b.compared))
        .join('')}</table>`;
      const summary = b.compared
        ? `<p style="margin: 8px 0 0">${diffSummary(b.diff)
            .map((s) => `<span style="color: ${COLORS[s.tone]}; font-weight: 600">${s.label}:</span> ${escape(s.text)}`)
            .join('<br>')}</p>`
        : '';
      return `<div style="border: 1px solid ${LINE}; border-radius: 6px; padding: 6px 0; overflow-x: auto">${table}</div>${summary}`;
    }
  }
}

export function renderHtml(blocks: Block[]): string {
  return [
    '<!DOCTYPE html>',
    '<html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"></head>',
    `<body style="margin: 0; padding: 12px; font-family: ${SANS}; font-size: 14px; line-height: 1.45">`,
    ...blocks.map(blockHtml),
    '</body></html>',
    '',
  ].join('\n');
}
