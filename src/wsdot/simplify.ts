// Turns WSDOT's express lanes page (about 140 KB of HTML) into the short text the LLM reads.
// Each block becomes one line, headings start with #, list items with -, links become [text](href)
// and bold stays **bold**. A blank line goes before each heading so a person can scan it too.

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  rsquo: '\u2019',
  lsquo: '\u2018',
  rdquo: '\u201d',
  ldquo: '\u201c',
  ndash: '\u2013',
  mdash: '\u2014',
  hellip: '\u2026',
  bull: '\u2022',
  middot: '\u00b7',
  eacute: '\u00e9',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, code: string) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : all;
    }
    return ENTITIES[code.toLowerCase()] ?? all;
  });
}

const stripTags = (s: string) => s.replace(/<[^>]+>/g, '');

/** Links become [text](href), bold stays **bold**, every other tag goes */
function inline(s: string): string {
  s = s.replace(/<a\b[^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gis, (_, href: string, text: string) => `[${stripTags(text).trim()}](${href})`);
  s = s.replace(/<\/?(strong|b)\b[^>]*>/gi, '**');
  s = s.replace(/<[^>]+>/g, ' ');
  s = decodeEntities(s).replaceAll('\u00a0', ' ');
  s = s.replace(/\s+/g, ' ').trim();
  s = s.replace(/\*\*\s*\*\*/g, ' ');
  if (s.startsWith('**')) s = s.replace(/\*\*\s+/, '**');
  s = s.replace(/\s+\*\*$/, '**');
  return s.trim();
}

const PREFIX: Record<string, string> = { h1: '# ', h2: '## ', h3: '### ', h4: '#### ', li: '- ' };

export const isHeading = (line: string) =>
  line.startsWith('#') || (line.startsWith('**') && line.endsWith('**') && line.length > 4);

export interface Simplified {
  text: string;
  /** False when the page's title or map heading wasn't found, so the page layout may have changed */
  complete: boolean;
}

export function simplify(html: string): Simplified {
  // From the page's <h1> through the caption under the map, which ends where the next <section> starts
  const h1 = html.indexOf('<h1');
  const start = Math.max(h1, 0);
  const mapAt = /<h[2-4][^>]*>[^<]*express lanes map/i.exec(html.slice(start));
  const end = mapAt ? html.indexOf('<section', start + mapAt.index + mapAt[0].length) : -1;
  let part = html.slice(start, end > 0 ? end : html.length);

  part = part.replace(/<(script|style|svg|noscript)\b.*?<\/\1>/gis, ' ');
  part = part.replace(/<(picture|img|source)\b[^>]*>|<\/picture>/gi, ' ');
  // A <br> inside a paragraph starts a new line, like dates listed one per line
  part = part.replace(/<br\s*\/?>/gi, '<p>');

  const lines: string[] = [];
  const block = /<(h[1-4]|p|li|figcaption|div)\b[^>]*>(.*?)(?=<\/?(?:h[1-4]|p|li|ul|ol|figcaption|div)\b)/gis;
  for (const m of part.matchAll(block)) {
    const body = inline(m[2]);
    // "Image" is a label Drupal puts above pictures
    if (!body || body === '**' || body === 'Image') continue;
    lines.push((PREFIX[m[1].toLowerCase()] ?? '') + body);
  }

  const out: string[] = [];
  for (const line of lines) {
    // Old pages used a bold line as a heading, so those count too
    if (out.length && (line.startsWith('#') || (line.startsWith('**') && line.endsWith('**')))) out.push('');
    out.push(line);
  }
  return { text: out.join('\n'), complete: h1 >= 0 && mapAt !== null };
}

/** Numbers every line that isn't blank, which is how the LLM cites lines */
export function numberLines(text: string): string {
  let n = 0;
  return text
    .split('\n')
    .map((line) => (line.trim() ? `${++n} ${line}` : ''))
    .join('\n');
}

/** The lines the numbers refer to, so lines(text)[n - 1] is line n */
export const numberedLines = (text: string) => text.split('\n').filter((l) => l.trim());
