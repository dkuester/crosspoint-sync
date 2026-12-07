import { describe, expect, it } from 'vitest';
import { BODY_BYTES_ENTRY, epubPosition, redactEpub, type TextEpub } from '../src/connectors/bookfusion-epub.js';
import { resolveKindlePosition } from '../src/connectors/kindle-resolve.js';
import {
  alignChapters, buildTextIndex, checkAlignment, chapterKey, estimateLead, chapterStarts, KindlePositionError, locate, mapM0, mapM1, mapM2, offsetToXPath, xpathToOffset,
} from '../src/connectors/kindle-position.js';

/** A synthetic EPUB as the text entries the hub keeps: container, package and one XHTML file per chapter. */
function epub(bodies: string[], opts: { head?: string; raw?: Record<number, string> } = {}): TextEpub {
  const book: TextEpub = new Map();
  book.set('META-INF/container.xml', Buffer.from(
    '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">' +
    '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'
  ));
  const items = bodies.map((_, i) => `<item id="c${i}" href="c${i}.xhtml" media-type="application/xhtml+xml"/>`).join('');
  const refs = bodies.map((_, i) => `<itemref idref="c${i}"/>`).join('');
  book.set('OEBPS/content.opf', Buffer.from(
    `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><manifest>${items}</manifest><spine>${refs}</spine></package>`
  ));
  bodies.forEach((body, i) => {
    book.set(`OEBPS/c${i}.xhtml`, Buffer.from(opts.raw?.[i] ??
      `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title>${opts.head ?? ''}</head><body>${body}</body></html>`));
  });
  return book;
}

const rich = [
  '<h1>One</h1><p>Hello   world</p><p>Second <em>bold</em> tail</p>',
  '<div><p>alpha</p><div><p>beta <b>gamma</b> delta</p><p>epsilon</p></div></div>\n<p>zeta</p>\n tail',
  '<h2>Three</h2><ul><li>x</li><li>y <i>z</i></li></ul><p>a𝄞b</p>',
];

describe('buildTextIndex', () => {
  it('counts collapsed code points, in reading order', () => {
    const index = buildTextIndex(epub([rich[0]]));
    expect(index.runs.map(r => [r.steps, r.textIndex, r.text])).toEqual([
      ['h1', 1, 'One'], ['p', 1, 'Hello world'], ['p[2]', 1, 'Second '], ['p[2]/em', 1, 'bold'], ['p[2]', 2, ' tail'],
    ]);
    expect(index.totalChars).toBe(3 + 11 + 7 + 4 + 5);
    expect(index.runs.map(r => r.start)).toEqual([0, 3, 14, 21, 25]);
  });

  it('counts an astral character once and ignores script, style and blank nodes', () => {
    const index = buildTextIndex(epub(['<p>a𝄞b</p><script>var x = 1;</script><style>p{}</style><p> </p>']));
    expect(index.totalChars).toBe(3);
    expect(index.runs).toHaveLength(1);
  });

  it('keeps blank text nodes in the text() numbering', () => {
    const index = buildTextIndex(epub(['\n<p>x</p>\n tail']));
    const tail = index.runs.find(r => r.text === ' tail')!;
    expect(tail.textIndex).toBe(2);
    expect(offsetToXPath(index, tail.start + 1)).toBe('/body/DocFragment[1]/body/text()[2].1');
  });

  it('labels a chapter by its first heading, else by its first words', () => {
    const index = buildTextIndex(epub(['<h1>Chapter  I.</h1><p>x</p>', '<p>It was a dark and stormy night, and more</p>']));
    expect(index.docs.map(d => d.label)).toEqual(['chapter i', 'it was a dark and stormy']);
  });

  it('falls back to HTML parsing for XHTML that is not well-formed XML', () => {
    const index = buildTextIndex(epub(['x'], {
      raw: { 0: '<html><head><title>t</title></head><body><p>a&nbsp;b<br>c</p></body></html>' },
    }));
    expect(index.totalChars).toBe(4);
  });

  it('keeps non-HTML spine items in the numbering', () => {
    const book = epub(['<p>one</p>', '<p>two</p>']);
    book.set('OEBPS/content.opf', Buffer.from(
      '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><manifest>' +
      '<item id="img" href="cover.svg" media-type="image/svg+xml"/>' +
      '<item id="c0" href="c0.xhtml" media-type="application/xhtml+xml"/><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/>' +
      '</manifest><spine><itemref idref="img"/><itemref idref="c0"/><itemref idref="c1"/></spine></package>'
    ));
    const index = buildTextIndex(book);
    expect(index.docs.map(d => [d.readable, d.chars])).toEqual([[false, 0], [true, 3], [true, 3]]);
    expect(offsetToXPath(index, 3)).toBe('/body/DocFragment[3]/body/p/text().0');
  });

  it('rejects a book without a package', () => {
    expect(() => buildTextIndex(new Map())).toThrow(KindlePositionError);
  });
});

describe('XPath and offset', () => {
  const book = epub(rich);
  const index = buildTextIndex(book);

  it('writes the XPaths KOReader writes', () => {
    expect(offsetToXPath(index, 0)).toBe('/body/DocFragment[1]/body/h1/text().0');
    // Two characters into "bold", which sits in an <em> of the second paragraph.
    expect(offsetToXPath(index, 3 + 11 + 7 + 2)).toBe('/body/DocFragment[1]/body/p[2]/em/text().2');
    // The text after the <em> is the paragraph's second text node.
    expect(offsetToXPath(index, 3 + 11 + 7 + 4 + 1)).toBe('/body/DocFragment[1]/body/p[2]/text()[2].1');
  });

  it('round-trips every offset', () => {
    for (let o = 0; o <= index.totalChars; o++) {
      const xpath = offsetToXPath(index, o)!;
      expect(xpathToOffset(index, xpath), `${o} ${xpath}`).toBe(o);
    }
  });

  it('clamps outside the text', () => {
    expect(locate(index, -5)!.run.start).toBe(0);
    expect(xpathToOffset(index, offsetToXPath(index, 10_000)!)).toBe(index.totalChars);
  });

  it('is understood by the hub\'s own XPath resolver', async () => {
    for (let o = 0; o <= index.totalChars; o += 3) {
      const found = locate(index, o)!;
      const position = await epubPosition(book, offsetToXPath(index, o)!);
      expect(position.chapter_index).toBe(found.run.doc);
    }
  });

  it('reads XPaths with or without the optional [1] steps', () => {
    const o = index.runs.find(r => r.text === 'alpha')!.start + 2;
    expect(xpathToOffset(index, '/body/DocFragment[2]/body[1]/div[1]/p[1]/text()[1].2')).toBe(o);
    expect(xpathToOffset(index, '/body/DocFragment[2]/body/div/p/text().2')).toBe(o);
  });

  it('answers null for anything that is not a non-blank text node', () => {
    expect(xpathToOffset(index, '/body/DocFragment[9]/body/p/text().0')).toBeNull();
    expect(xpathToOffset(index, '/body/DocFragment[1]/body/p[9]/text().0')).toBeNull();
    expect(xpathToOffset(index, '/body/DocFragment[1]/body/h1')).toBeNull();
    expect(xpathToOffset(index, 'not an xpath')).toBeNull();
  });
});

describe('mappers', () => {
  const hundred = (c: string) => `<p>${c.repeat(100)}</p>`;

  it('M0 takes the percentage as a share of the text', () => {
    const index = buildTextIndex(epub([hundred('a'), hundred('b')]));
    const m = mapM0(index, { pos: 250, ruler: 1000 });
    expect(m).toMatchObject({ method: 'M0', offset: 50, doc: 0, fraction: 0.25 });
    expect(m.xpath).toBe('/body/DocFragment[1]/body/p/text().50');
    expect(mapM0(index, { pos: 2000, ruler: 1000 }).offset).toBe(200);
    expect(mapM0(index, { pos: -3, ruler: 1000 }).offset).toBe(0);
  });

  it('rejects a position without a usable ruler', () => {
    const index = buildTextIndex(epub([hundred('a')]));
    for (const kp of [{ pos: 1, ruler: 0 }, { pos: 1, ruler: -1 }, { pos: NaN, ruler: 10 }, { pos: 1, ruler: Infinity }]) {
      expect(() => mapM0(index, kp)).toThrow(RangeError);
      expect(() => mapM1(index, kp)).toThrow(RangeError);
      expect(() => mapM2(index, kp, [])).toThrow(RangeError);
    }
  });

  it('M1 is the position minus the lead, however much markup there is', () => {
    const index = buildTextIndex(epub([hundred('a'), `<p>${'<span>ab</span>'.repeat(50)}</p>`]));
    const kp = (pos: number) => ({ pos, ruler: 230 });
    expect(mapM1(index, kp(130), 30)).toMatchObject({ method: 'M1', offset: 100, doc: 1 });
    expect(mapM1(index, kp(130)).offset).toBe(130);
    // Clamped to the text on both ends.
    expect(mapM1(index, kp(10), 30).offset).toBe(0);
    expect(mapM1(index, kp(5000), 30).offset).toBe(200);
    expect(() => mapM1(index, kp(10), NaN)).toThrow(RangeError);
  });

  it('estimates the lead from anchors with the median and reports how far they disagree', () => {
    expect(estimateLead([{ pos: 130, offset: 100 }, { pos: 330, offset: 300 }, { pos: 531, offset: 500 }])).toEqual({ lead: 30, spread: 1, anchors: 3 });
    expect(estimateLead([{ pos: 130, offset: 100 }, { pos: NaN, offset: 1 }]).anchors).toBe(1);
    expect(() => estimateLead([])).toThrow(KindlePositionError);
  });

  it('M2 interpolates inside the chapter that holds the position', () => {
    const index = buildTextIndex(epub([hundred('a'), hundred('b'), hundred('c')]));
    const pairs = [{ kindle: 1000, offset: 100 }, { kindle: 5000, offset: 200 }];
    const at = (pos: number) => mapM2(index, { pos, ruler: 6000 }, pairs).offset;
    expect(at(0)).toBe(0);
    expect(at(500)).toBe(50);
    expect(at(1000)).toBe(100);
    expect(at(3000)).toBe(150);
    expect(at(5000)).toBe(200);
    expect(at(5500)).toBe(250);
    expect(at(6000)).toBe(300);
    expect(at(9000)).toBe(300);
  });

  it('M2 drops pairs that do not rise on both sides, and works without pairs', () => {
    const index = buildTextIndex(epub([hundred('a'), hundred('b'), hundred('c')]));
    // (2000, 50) goes back in the EPUB, (9000, 10) lies beyond the ruler: both are dropped.
    // (1500, 100) keeps the EPUB side level, which is allowed (a chapter with no text).
    const pairs = [{ kindle: 2000, offset: 50 }, { kindle: 1000, offset: 100 }, { kindle: 1500, offset: 100 }, { kindle: 9000, offset: 10 }];
    expect(mapM2(index, { pos: 3000, ruler: 6000 }, pairs).offset).toBe(Math.round(100 + (1500 / 4500) * 200));
    expect(mapM2(index, { pos: 3000, ruler: 6000 }, []).offset).toBe(150);
  });

  it('never goes backwards as the position grows', () => {
    const index = buildTextIndex(epub([hundred('a'), `<p>${'<span>ab</span>'.repeat(50)}</p>`]));
    const ruler = 230;
    const pairs = [{ kindle: 130, offset: 100 }];
    for (const map of [mapM0, mapM1, (i: typeof index, kp: { pos: number; ruler: number }) => mapM2(i, kp, pairs)]) {
      let last = -1;
      for (let pos = 0; pos <= ruler; pos += 7) {
        const { offset } = map(index, { pos, ruler });
        expect(offset).toBeGreaterThanOrEqual(last);
        last = offset;
      }
    }
  });
});

describe('chapters', () => {
  it('lists the documents with enough text', () => {
    const index = buildTextIndex(epub(['<h1>Title</h1>', '<h1>One</h1><p>' + 'x'.repeat(300) + '</p>', '<h1>Two</h1><p>' + 'y'.repeat(300) + '</p>']));
    expect(chapterStarts(index).map(c => [c.doc, c.label])).toEqual([[1, 'one'], [2, 'two']]);
    expect(chapterStarts(index, 1).map(c => c.doc)).toEqual([0, 1, 2]);
  });

  it('aligns equal, unique labels in order', () => {
    expect(alignChapters(['a', 'b', 'c'], ['x', 'a', 'c'])).toEqual([[0, 1], [2, 2]]);
    expect(alignChapters(['a', 'b', 'c'], ['c', 'b', 'a'])).toEqual([[0, 2]]);
    expect(alignChapters(['chapter', 'chapter', 'z'], ['chapter', 'z'])).toEqual([[2, 1]]);
    expect(alignChapters(['', 'a'], ['', 'a'])).toEqual([[1, 1]]);
    expect(alignChapters([], ['a'])).toEqual([]);
  });

  it('knows a chapter by its number, however it is written', () => {
    expect(chapterKey('chapter 7')).toBe('chapter 7');
    expect(chapterKey('chapter vii')).toBe('chapter 7');
    expect(chapterKey('chapter seven the road')).toBe('chapter 7');
    expect(chapterKey('letter 12 to mrs saville')).toBe('letter 12');
    expect(chapterKey('kapitel xiv')).toBe('kapitel 14');
    // Not a number: a bare word keeps its first two words.
    expect(chapterKey('chapter hello of')).toBe('chapter hello');
    expect(chapterKey('the preface the artist is the')).toBe('the preface');
  });

  it('aligns editions that write chapter numbers differently', () => {
    const kindle = ['this is a work of fiction', 'the preface the artist is', 'chapter 1 the studio was', 'chapter 2 as they entered'];
    const target = ['table of contents', 'the preface', 'chapter i', 'chapter ii'];
    expect(alignChapters(kindle, target)).toEqual([[1, 1], [2, 2], [3, 3]]);
  });
});

describe('checkAlignment (edition guard)', () => {
  const lens = (l: number[]) => l.map(length => ({ length }));
  const diag = (n: number): Array<[number, number]> => Array.from({ length: n }, (_, i) => [i, i]);

  it('trusts chapters that keep their share of the book', () => {
    const k = lens([100, 200, 300, 400]), t = lens([1000, 2010, 2990, 4000]);
    expect(checkAlignment(k, t, diag(4)).verdict).toBe('same');
  });

  it('calls a different edition a mismatch', () => {
    const k = lens([100, 300, 100, 500]), t = lens([300, 100, 500, 100]);
    const r = checkAlignment(k, t, diag(4));
    expect(r.verdict).toBe('mismatch');
    expect(r.reason).toMatch(/different edition/);
  });

  it('trusts the median: one short chapter that swings does not spoil the same text', () => {
    const k = lens(Array(100).fill(100)), t = lens([...Array(99).fill(100), 140]);
    expect(checkAlignment(k, t, diag(100)).verdict).toBe('same');
  });

  it('downgrades when the lengths drift in general', () => {
    const k = lens([100, 100, 100, 100, 100, 100]), t = lens([100, 112, 90, 112, 90, 96]);
    expect(checkAlignment(k, t, diag(6)).verdict).toBe('approximate');
  });

  it('refuses with too few pairs, out of order pairs or no text', () => {
    expect(checkAlignment(lens([1, 2, 3]), lens([1, 2, 3]), [[0, 0]]).verdict).toBe('mismatch');
    expect(checkAlignment(lens([1, 1, 1]), lens([1, 1, 1]), [[0, 0], [2, 1], [1, 2]]).reason).toMatch(/order/);
    expect(checkAlignment([], [], []).verdict).toBe('mismatch');
  });

  it('is approximate when the pairs cover too little of the text', () => {
    const k = lens([10, 10, 10, 70]), t = lens([10, 10, 10, 70]);
    const r = checkAlignment(k, t, diag(3));
    expect(r.verdict).toBe('approximate');
    expect(r.coverage).toBeCloseTo(0.3);
  });
});

describe('table of contents titles', () => {
  const withToc = (kind: 'nav' | 'ncx'): TextEpub => {
    const book = epub(['<p>' + 'a'.repeat(300) + '</p>', '<p>' + 'b'.repeat(300) + '</p>']);
    const opf = kind === 'nav'
      ? '<item id="n" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>'
      : '<item id="n" href="toc.ncx" media-type="application/x-dtbncx+xml"/>';
    book.set('OEBPS/content.opf', Buffer.from(book.get('OEBPS/content.opf')!.toString().replace('<manifest>', `<manifest>${opf}`)));
    book.set(kind === 'nav' ? 'OEBPS/nav.xhtml' : 'OEBPS/toc.ncx', Buffer.from(kind === 'nav'
      ? '<html xmlns="http://www.w3.org/1999/xhtml"><body><nav><ol><li><a href="c0.xhtml">Chapter I</a></li><li><a href="c1.xhtml#x">Chapter II</a></li></ol></nav></body></html>'
      : '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/"><navMap><navPoint><navLabel><text>Chapter I</text></navLabel><content src="c0.xhtml"/></navPoint><navPoint><navLabel><text>Chapter II</text></navLabel><content src="c1.xhtml#x"/></navPoint></navMap></ncx>'));
    return book;
  };

  it.each(['nav', 'ncx'] as const)('reads titles from the %s', kind => {
    const idx = buildTextIndex(withToc(kind));
    expect(idx.docs.map(d => d.tocTitle)).toEqual(['chapter i', 'chapter ii']);
    expect(chapterStarts(idx, 100).map(c => chapterKey(c.label))).toEqual(['chapter 1', 'chapter 2']);
  });

  it('has no titles when the book has no table of contents', () => {
    expect(buildTextIndex(epub(['<p>x</p>'])).docs[0].tocTitle).toBe('');
  });
});

describe('stored reference maps', () => {
  // The hub keeps a redacted map of a reference EPUB (same lengths, filler text). The index of
  // that map must be the index of the book, or offsets and XPaths drift.
  const book = epub([
    '<h1>One</h1>\n  <p>Hello   world,\n  and  more</p>\n<p>Second <em>bold</em> tail</p>\n',
    '<div>\n<p>alpha\t\tbeta</p>\n</div>\n',
  ]);

  it('gives the same index for the redacted map as for the book', () => {
    const real = buildTextIndex(book), redacted = buildTextIndex(redactEpub(book));
    expect(redacted.totalChars).toBe(real.totalChars);
    expect(redacted.docs.map(d => [d.start, d.chars])).toEqual(real.docs.map(d => [d.start, d.chars]));
    expect(redacted.runs.map(r => [r.steps, r.textIndex, r.start, r.length])).toEqual(real.runs.map(r => [r.steps, r.textIndex, r.start, r.length]));
  });
});

describe('resolveKindlePosition', () => {
  const body = (n: number) => `<p>${'a'.repeat(n)}</p>`;
  const ref = epub([body(5000), body(5000)]);

  it('gives an XPath at the same share of the text when the ruler is a plausible markup size', () => {
    // The ruler is the converted book's length in bytes: the text plus markup (here 1.2 times).
    const r = resolveKindlePosition(ref, { pos: 9000, ruler: 12000 });
    expect(r).toMatchObject({ ok: true, fraction: 0.75, offset: 7500 });
    if (r.ok) expect(r.progress).toMatch(/^\/body\/DocFragment\[2\]\/body\/p/);
  });

  it('refuses without a reference, or when the ruler is another unit or edition', () => {
    expect(resolveKindlePosition(null, { pos: 1, ruler: 10000 })).toEqual({ ok: false, reason: 'no-reference' });
    // Far more bytes than any markup explains: another edition, or another unit.
    expect(resolveKindlePosition(ref, { pos: 5000, ruler: 40000 })).toEqual({ ok: false, reason: 'ruler-mismatch' });
    // Fewer bytes than the text has characters: a shorter edition.
    expect(resolveKindlePosition(ref, { pos: 1000, ruler: 4000 })).toEqual({ ok: false, reason: 'ruler-mismatch' });
    expect(resolveKindlePosition(new Map(), { pos: 1, ruler: 10000 })).toEqual({ ok: false, reason: 'unreadable-reference' });
  });

  it('works on a redacted map exactly as on the book', () => {
    const kp = { pos: 4000, ruler: 12000 };
    // Without the byte table (a map stored before it existed) the share of the text is the model, on the book as on its map.
    const withoutTable = redactEpub(ref);
    withoutTable.delete(BODY_BYTES_ENTRY);
    expect(resolveKindlePosition(withoutTable, kp)).toEqual(resolveKindlePosition(ref, kp));
  });
});

describe('the byte model (positions are bytes of the converted text)', () => {
  // Two documents: the first has little markup per character, the second a lot (and non-ASCII text).
  const plain = `<p>${'a'.repeat(4000)}</p>`;
  const heavy = `<p><span class="x" id="y">${'é'.repeat(1000)}</span></p>`.repeat(3);
  const raw = epub([plain, heavy]);

  it('keeps the UTF-8 byte length of each body in the redacted map, which a character count cannot give', () => {
    const redacted = redactEpub(raw);
    const table = JSON.parse(redacted.get(BODY_BYTES_ENTRY)!.toString()) as Record<string, number>;
    const sizes = Object.values(table);
    expect(sizes).toHaveLength(2);
    expect(sizes[0]).toBe(Buffer.byteLength(plain));
    expect(sizes[1]).toBe(Buffer.byteLength(heavy)); // 3000 'é' are 6000 bytes
    const index = buildTextIndex(redacted);
    expect(index.bodyBytes).toBe(sizes[0] + sizes[1]);
    expect(buildTextIndex(raw).bodyBytes).toBeNull(); // a raw book has no table: the share of the text is used
  });

  it('places a position through the body bytes, not through the characters', () => {
    const reference = redactEpub(raw);
    const index = buildTextIndex(reference);
    const ruler = index.bodyBytes! * 1.1; // the converted text: 10 % more than the bodies
    // Halfway through the bytes is already deep in the second document (it holds most of the bytes),
    // though half of the characters are still in the first.
    const r = resolveKindlePosition(reference, { pos: ruler / 2, ruler });
    expect(r).toMatchObject({ ok: true, model: 'bytes' });
    if (r.ok) {
      expect(r.progress).toMatch(/^\/body\/DocFragment\[2\]\//);
      expect(r.offset).toBeGreaterThan(index.docs[1].start);
    }
    const byShare = resolveKindlePosition(raw, { pos: 4000 + 3000 > 0 ? 3500 : 0, ruler: 7000 });
    expect(byShare).toMatchObject({ ok: true, model: 'share' });
  });

  it('refuses a ruler that is not a plausible multiple of the body bytes', () => {
    const reference = redactEpub(raw);
    const index = buildTextIndex(reference);
    expect(resolveKindlePosition(reference, { pos: 100, ruler: index.bodyBytes! * 4 })).toEqual({ ok: false, reason: 'ruler-mismatch' });
    expect(resolveKindlePosition(reference, { pos: 100, ruler: index.bodyBytes! * 0.3 })).toEqual({ ok: false, reason: 'ruler-mismatch' });
  });
});
