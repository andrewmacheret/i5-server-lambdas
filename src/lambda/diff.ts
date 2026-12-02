// What changed between two versions of a page or alert, line by line and word by word,
// so the review email can show exactly what WSDOT edited.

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

export interface Piece {
  text: string;
  changed: boolean;
}

export interface DiffRow {
  op: ' ' | '-' | '+';
  text: string;
  /** Its line number in the old version, or null for an added line */
  old: number | null;
  /** Its line number in the new version, or null for a removed line */
  new: number | null;
  /** For half of a modified line, its words, marking the ones that changed */
  words: Piece[] | null;
}

export interface DocumentDiff {
  rows: DiffRow[];
  /** New line numbers */
  added: number[];
  /** Old line numbers */
  removed: number[];
  modified: { old: number; new: number }[];
}

const words = (s: string) => s.split(/\s+/).filter(Boolean);

/** How alike two lines are, from 0 to 1, by the words they share in order */
function likeness(a: string, b: string): number {
  const wa = words(a);
  const wb = words(b);
  if (!wa.length || !wb.length) return 0;
  const same = lineDiff(wa, wb).filter((d) => d.op === ' ').length;
  return (2 * same) / (wa.length + wb.length);
}

/** Marks spaces only between two changed words, so a highlight never starts or ends on a space */
function joinChanges(pieces: Piece[]): Piece[] {
  return pieces.map((p, i) => (/\S/.test(p.text) ? p : { ...p, changed: !!pieces[i - 1]?.changed && !!pieces[i + 1]?.changed }));
}

/** Both lines split into words and spaces, marking the words only one of them has */
function wordPieces(from: string, to: string): [Piece[], Piece[]] {
  const d = lineDiff(from.split(/(\s+)/).filter(Boolean), to.split(/(\s+)/).filter(Boolean));
  return [
    joinChanges(d.filter((x) => x.op !== '+').map((x) => ({ text: x.text, changed: x.op === '-' }))),
    joinChanges(d.filter((x) => x.op !== '-').map((x) => ({ text: x.text, changed: x.op === '+' }))),
  ];
}

/** Lines at least this alike count as one modified line instead of a removal and an addition */
const MODIFIED = 0.5;

export function documentDiff(before: string[], after: string[]): DocumentDiff {
  let old = 0;
  const rows: DiffRow[] = lineDiff(before, after).map((d) => ({
    op: d.op,
    text: d.text,
    old: d.op === '+' ? null : ++old,
    new: d.n,
    words: null,
  }));
  const modified: DocumentDiff['modified'] = [];
  // In each changed stretch, pair removed lines with added lines that read alike, in order
  for (let i = 0; i < rows.length; ) {
    if (rows[i].op === ' ') {
      i++;
      continue;
    }
    let j = i;
    while (j < rows.length && rows[j].op !== ' ') j++;
    const removed = rows.slice(i, j).filter((r) => r.op === '-');
    const added = rows.slice(i, j).filter((r) => r.op === '+');
    let next = 0;
    for (const r of removed) {
      let k = -1;
      let best = MODIFIED;
      for (let index = next; index < added.length; index++) {
        const score = likeness(r.text, added[index].text);
        if (score >= best && (k === -1 || score > best)) [k, best] = [index, score];
      }
      if (k === -1) continue;
      next = k + 1;
      [r.words, added[k].words] = wordPieces(r.text, added[k].text);
      modified.push({ old: r.old!, new: added[k].new! });
    }
    i = j;
  }
  return {
    rows,
    added: rows.filter((r) => r.op === '+' && !r.words).map((r) => r.new!),
    removed: rows.filter((r) => r.op === '-' && !r.words).map((r) => r.old!),
    modified,
  };
}

/** Line numbers as short ranges, like "14-19, 22" */
export function ranges(nums: number[]): string {
  const sorted = [...new Set(nums)].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < sorted.length; i++) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    parts.push(i === j ? `${sorted[i]}` : `${sorted[i]}-${sorted[j]}`);
    i = j;
  }
  return parts.join(', ');
}
