import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { decodeEntities, numberedLines, numberLines, simplify } from '../src/wsdot/simplify.ts';
import { MANIFEST, PAGE_STAMPS, RAW_STAMPS, rawPage, simplifiedPage } from './support.ts';

describe('simplify on every Wayback copy of the page', () => {
  test.each(RAW_STAMPS)('%s matches its saved simplified text', (stamp) => {
    const { text, complete } = simplify(rawPage(stamp));
    expect(complete).toBe(true);
    expect(text).toBe(simplifiedPage(MANIFEST[stamp]));
  });

  test('93 captures come down to 65 distinct pages, so the LLM runs 65 times, not 93', () => {
    const hashes = new Set(RAW_STAMPS.map((s) => createHash('sha256').update(simplify(rawPage(s)).text).digest('hex')));
    expect(RAW_STAMPS).toHaveLength(93);
    expect(hashes.size).toBe(65);
    expect(PAGE_STAMPS).toHaveLength(65);
  });

  test.each(PAGE_STAMPS)('%s is short, starts at the title and keeps the map caption', (stamp) => {
    const text = simplifiedPage(stamp);
    expect(text.length).toBeLessThan(4000);
    expect(text.startsWith('# Express lanes') || text.startsWith('# Express Lanes')).toBe(true);
    expect(text).toMatch(/express lanes map/i);
    expect(text).not.toMatch(/<[a-z]/i);
    expect(text).not.toMatch(/&[a-z]+;/);
  });
});

describe('simplify', () => {
  const wrap = (body: string) => `<nav><h2>Menu</h2></nav><h1>Express lanes</h1>${body}<h2>I-5 express lanes map</h2><p>Caption</p><section><p>Footer</p></section>`;

  test('drops everything before the title and after the map caption', () => {
    expect(simplify(wrap('<p>Hello</p>')).text).toBe('# Express lanes\nHello\n\n## I-5 express lanes map\nCaption');
  });

  test('keeps links and bold, and puts a blank line before bold-only headings', () => {
    const { text } = simplify(wrap('<p>Intro</p><p><strong>Closing early</strong></p><p>See <a href="/x">the <b>project</b></a>.</p>'));
    expect(text).toContain('Intro\n\n**Closing early**\n');
    expect(text).toContain('See [the project](/x).');
  });

  test('splits <br> lists into lines and drops scripts, pictures and "Image" labels', () => {
    const { text } = simplify(wrap('<p>Dates:<br>Dec. 5<br/>Dec. 6</p><script>alert(1)</script><div>Image</div><picture><img src="a.png"></picture>'));
    expect(text).toContain('Dates:\nDec. 5\nDec. 6\n');
    expect(text).not.toContain('alert');
    expect(text).not.toContain('Image');
  });

  test('says when the page layout no longer has a title or a map heading', () => {
    expect(simplify('<p>Something else entirely</p>').complete).toBe(false);
    expect(simplify('<h1>Express lanes</h1><p>No map</p>').complete).toBe(false);
  });

  test('decodes the entities WSDOT uses', () => {
    expect(decodeEntities('Saturday &amp; Sunday &#8211; it&rsquo;s&nbsp;open &#x2014; &bogus;')).toBe('Saturday & Sunday \u2013 it\u2019s open \u2014 &bogus;');
  });
});

describe('numberLines', () => {
  test('numbers lines that have text and leaves blank lines unnumbered', () => {
    const text = '# Title\nIntro\n\n## Section\n- item';
    expect(numberLines(text)).toBe('1 # Title\n2 Intro\n\n3 ## Section\n4 - item');
    expect(numberedLines(text)[2]).toBe('## Section');
  });
});
