import { posix } from 'node:path';
import { DOMParser, onErrorStopParsing, type Element, type Node } from '@xmldom/xmldom';
import { BODY_BYTES_ENTRY, type TextEpub } from './bookfusion-epub.js';

/**
 * Mapping a Kindle (Whispersync) position to a place in an EPUB the user owns.
 * Pure functions, no network.
 *
 * A Kindle position `pos` counts characters of the book's text, not bytes of markup
 * (measured on two Amazon purchases): `pos` is the character offset in the
 * EPUB's text plus a small `lead` of text Amazon counts and the EPUB lacks (27 to 300
 * characters, growing by about 33 per million). `ruler` is the length of that text
 * in the same unit. The mappers turn `pos` into a character offset in the EPUB's
 * text, and from there into a KOReader XPath:
 *
 *  - M0 percentage: `pos / ruler` taken as a share of the EPUB's text. Right to the
 *    lead when both books hold the same text; the fallback for an unknown lead.
 *  - M1 characters: `offset = pos - lead`. Exact for the same text; the lead comes
 *    from `estimateLead` (anchors) and is 0 when nothing is known.
 *  - M2 anchored: given pairs of (position in Kindle characters, offset in the EPUB's
 *    text), interpolates between the pairs around `pos`, so an error cannot grow past
 *    the distance between two anchors. The pairs are chapter starts or highlights.
 *
 * Offsets are Unicode code points in the text with whitespace runs collapsed to
 * one space, the way KOReader counts them. Whitespace-only text nodes have no
 * length (an offset never lands in one) but still count in `text()[n]`.
 */

export class KindlePositionError extends Error {
  constructor(message: string) {
    super(`Kindle position: ${message}`);
    this.name = 'KindlePositionError';
  }
}

/** One non-blank text node, in reading order. */
export interface TextRun {
  /** 0-based spine index (KOReader's DocFragment[doc + 1]). */
  doc: number;
  /** Element steps from <body>, e.g. `div/p[2]`; `[1]` is left out. Empty for the body itself. */
  steps: string;
  /** 1-based position among the parent's text nodes, blank ones included. */
  textIndex: number;
  /** Code point offset of the run in the whole book's text. */
  start: number;
  /** Length in code points. */
  length: number;
  /** The collapsed text. */
  text: string;
}

export interface DocText {
  /** 0-based spine index. */
  index: number;
  path: string;
  /** Code point offset of the document in the whole book's text. */
  start: number;
  /** Text length in code points. */
  chars: number;
  /** First heading, else the first words, lower-cased and stripped to letters and digits. */
  label: string;
  /** The title the book's table of contents gives this document, normalized; '' if it has none. */
  tocTitle: string;
  /** False for spine items that are not (readable) HTML. */
  readable: boolean;
  /** UTF-8 bytes of the document's body in the real EPUB (from the redacted map's table); 0 when unknown. */
  bodyBytes: number;
}

export interface TextIndex {
  docs: DocText[];
  runs: TextRun[];
  totalChars: number;
  /** Sum of the documents' body bytes, or null when the map carries no byte table (older maps, raw books). */
  bodyBytes: number | null;
}

function children(node: Node): Node[] { return Array.from(node.childNodes ?? []); }
function elements(node: Node): Element[] {
  return children(node).filter((c): c is Element => c.nodeType === 1);
}
function isText(node: Node): boolean { return node.nodeType === 3 || node.nodeType === 4; }

function codepoints(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

function normalizeLabel(s: string): string {
  return s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().slice(0, 60).trim();
}

function parse(source: string): Element | null {
  try {
    return new DOMParser({ onError: onErrorStopParsing }).parseFromString(source, 'application/xhtml+xml').documentElement;
  } catch { /* real-world XHTML is often not well-formed XML: read it as HTML */ }
  try {
    return new DOMParser({ onError: () => {} }).parseFromString(source, 'text/html').documentElement;
  } catch {
    return null;
  }
}

function decode(bytes: Buffer): string {
  const bom16 = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : null;
  const declared = bytes.toString('ascii', 0, 160).match(/^<\?xml\s[^>]*encoding=["']([^"']+)/)?.[1];
  try {
    return new TextDecoder(bom16 ?? declared ?? 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

const MAX_DEPTH = 512;

/** Document path -> normalized title of the first table-of-contents entry that points into it (EPUB 3 nav, else NCX). */
function readToc(epub: TextEpub, opf: Element, opfPath: string): Map<string, string> {
  const out = new Map<string, string>();
  const items = Array.from(opf.getElementsByTagName('item'));
  const navItem = items.find(i => /(?:^|\s)nav(?:\s|$)/.test(i.getAttribute('properties') ?? ''));
  const ncxItem = items.find(i => i.getAttribute('media-type') === 'application/x-dtbncx+xml');
  const add = (base: string, href: string | null, title: string | null | undefined): void => {
    if (!href || !title) return;
    let path: string;
    try { path = posix.join(posix.dirname(base), decodeURIComponent(href.split('#')[0])); } catch { return; }
    const t = normalizeLabel(title);
    if (t && !out.has(path)) out.set(path, t);
  };
  try {
    const navPath = navItem && posix.join(posix.dirname(opfPath), decodeURIComponent(navItem.getAttribute('href') ?? ''));
    const nav = navPath && epub.get(navPath);
    if (nav) {
      const root = parse(decode(nav));
      if (root) for (const a of Array.from(root.getElementsByTagName('a'))) add(navPath, a.getAttribute('href'), a.textContent);
    }
    const ncxPath = ncxItem && posix.join(posix.dirname(opfPath), decodeURIComponent(ncxItem.getAttribute('href') ?? ''));
    const ncx = !out.size && ncxPath && epub.get(ncxPath);
    if (ncx) {
      const root = parse(decode(ncx));
      if (root) {
        for (const point of Array.from(root.getElementsByTagName('navPoint'))) {
          const label = Array.from(point.getElementsByTagName('text'))[0]?.textContent;
          const src = Array.from(point.getElementsByTagName('content'))[0]?.getAttribute('src');
          add(ncxPath, src ?? null, label);
        }
      }
    }
  } catch { /* a broken table of contents only means no titles */ }
  return out;
}

/** Reads the book's text. The EPUB is a map of its text entries, as `bookfusion-epub.ts` loads them. */
export function buildTextIndex(epub: TextEpub): TextIndex {
  const read = (path: string): Buffer => {
    const data = epub.get(path);
    if (!data) throw new KindlePositionError(`EPUB entry missing or too large: ${path}`);
    return data;
  };
  const container = parse(decode(read('META-INF/container.xml')));
  const rootfile = container && Array.from(container.getElementsByTagName('rootfile'))[0];
  const opfPath = rootfile?.getAttribute('full-path');
  if (!opfPath) throw new KindlePositionError('EPUB package path missing');
  const opf = parse(decode(read(opfPath)));
  if (!opf) throw new KindlePositionError('EPUB package unreadable');

  const manifest = new Map<string, { href: string; type: string }>();
  for (const item of Array.from(opf.getElementsByTagName('item'))) {
    const id = item.getAttribute('id'), href = item.getAttribute('href');
    if (id && href) manifest.set(id, { href, type: item.getAttribute('media-type') ?? '' });
  }
  const itemrefs = Array.from(opf.getElementsByTagName('itemref'));
  const toc = readToc(epub, opf, opfPath);

  const docs: DocText[] = [];
  const runs: TextRun[] = [];
  let totalChars = 0;
  let byteTable: Record<string, number> | null = null;
  try {
    const raw = epub.get(BODY_BYTES_ENTRY);
    const parsed = raw ? JSON.parse(raw.toString('utf8')) : null;
    if (parsed && typeof parsed === 'object') byteTable = parsed as Record<string, number>;
  } catch { /* no usable table: the share of the text stays the model */ }

  itemrefs.forEach((ref, index) => {
    const entry = manifest.get(ref.getAttribute('idref') ?? '');
    const doc: DocText = {
      index, path: entry?.href ?? '', start: totalChars, chars: 0, label: '', tocTitle: '', readable: false, bodyBytes: 0,
    };
    docs.push(doc);
    if (!entry || !/html|xml/.test(entry.type)) return;
    doc.path = posix.join(posix.dirname(opfPath), decodeURIComponent(entry.href.split('#')[0]));
    const data = epub.get(doc.path);
    if (!data) return;
    const source = decode(data);
    const root = parse(source);
    const body = root && (root.localName === 'body' ? root : elements(root).find(e => e.localName === 'body'));
    if (!body) return;
    doc.readable = true;
    doc.bodyBytes = Math.max(0, Number(byteTable?.[doc.path]) || 0);
    doc.tocTitle = toc.get(doc.path) ?? '';


    let heading = '';
    const firstWords: string[] = [];
    const visit = (el: Element, steps: string, depth: number): void => {
      if (depth > MAX_DEPTH) throw new KindlePositionError('XHTML nested too deeply');
      let textIndex = 0;
      const seen = new Map<string, number>();
      for (const node of children(el)) {
        if (isText(node)) {
          textIndex++;
          const text = (node.nodeValue ?? '').replace(/[\t\n\f\r ]+/g, ' ');
          if (/^ ?$/.test(text)) continue;
          const length = codepoints(text);
          runs.push({ doc: index, steps, textIndex, start: totalChars, length, text });
          totalChars += length;
          doc.chars += length;
          if (firstWords.length < 6) firstWords.push(...text.trim().split(' ').filter(Boolean));
        } else if (node.nodeType === 1) {
          const child = node as Element;
          const name = child.localName ?? child.tagName;
          const n = (seen.get(name) ?? 0) + 1;
          seen.set(name, n);
          if (name === 'script' || name === 'style') continue;
          if (!heading && /^h[1-6]$/.test(name)) heading = normalizeLabel(child.textContent ?? '');
          visit(child, steps + (steps ? '/' : '') + (n > 1 ? `${name}[${n}]` : name), depth + 1);
        }
      }
    };
    try {
      visit(body, '', 0);
    } catch (err) {
      if (err instanceof KindlePositionError) throw err;
      throw new KindlePositionError('XHTML could not be read');
    }
    doc.label = heading || normalizeLabel(firstWords.slice(0, 6).join(' '));
  });

  const bodyBytes = byteTable ? docs.reduce((n, d) => n + d.bodyBytes, 0) : null;
  return { docs, runs, totalChars, bodyBytes: bodyBytes && bodyBytes > 0 ? bodyBytes : null };
}

// --- XPath <-> text offset ----------------------------------------------------

/** The run that holds `offset`, and the offset inside it. At a boundary: the later run. */
export function locate(index: TextIndex, offset: number): { run: TextRun; inRun: number } | null {
  const { runs } = index;
  if (!runs.length) return null;
  const at = Math.max(0, Math.min(Math.floor(offset), index.totalChars));
  let lo = 0, hi = runs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (runs[mid].start <= at) lo = mid; else hi = mid - 1;
  }
  const run = runs[lo];
  return { run, inRun: Math.min(at - run.start, run.length) };
}

/** A KOReader XPath for a text offset, e.g. `/body/DocFragment[3]/body/div/p[2]/text()[2].14`. */
export function offsetToXPath(index: TextIndex, offset: number): string | null {
  const found = locate(index, offset);
  if (!found) return null;
  const { run, inRun } = found;
  const text = run.textIndex > 1 ? `text()[${run.textIndex}]` : 'text()';
  return `/body/DocFragment[${run.doc + 1}]/body${run.steps ? `/${run.steps}` : ''}/${text}.${inRun}`;
}

const XPATH = /^\/body\/DocFragment(?:\[(\d+)\])?\/body(?:\[1\])?(?:\/(.+?))?\/text\(\)(?:\[(\d+)\])?(?:\.(\d+))?$/;

/** The text offset of a KOReader XPath in this EPUB, or null when it does not name a non-blank text node. */
export function xpathToOffset(index: TextIndex, xpath: string): number | null {
  const m = XPATH.exec(xpath);
  if (!m || xpath.length > 4096) return null;
  const doc = Number(m[1] ?? 1) - 1;
  const steps = (m[2] ?? '').split('/').filter(Boolean).map(s => s.replace(/\[1\]$/, '')).join('/');
  const textIndex = Number(m[3] ?? 1);
  const run = index.runs.find(r => r.doc === doc && r.steps === steps && r.textIndex === textIndex);
  if (!run) return null;
  return run.start + Math.min(Number(m[4] ?? 0), run.length);
}

// --- Mappers ------------------------------------------------------------------

/** A Kindle position: `pos` characters into a text that is `ruler` characters long (both in Kindle's count, lead included). */
export interface KindlePosition { pos: number; ruler: number }

export interface Mapped {
  method: 'M0' | 'M1' | 'M2';
  /** Share of the EPUB's text before the mapped place, 0..1. */
  fraction: number;
  /** Code point offset in the EPUB's text. */
  offset: number;
  /** 0-based spine index of the place. */
  doc: number;
  xpath: string | null;
}

function share(kp: KindlePosition): number {
  if (!Number.isFinite(kp.pos) || !Number.isFinite(kp.ruler) || kp.ruler <= 0) {
    throw new RangeError('Kindle position needs a finite pos and a ruler above zero');
  }
  return Math.max(0, Math.min(1, kp.pos / kp.ruler));
}

function result(index: TextIndex, method: Mapped['method'], offset: number): Mapped {
  const at = Math.max(0, Math.min(Math.round(offset), index.totalChars));
  const found = locate(index, at);
  return {
    method,
    fraction: index.totalChars ? at / index.totalChars : 0,
    offset: at,
    doc: found?.run.doc ?? 0,
    xpath: offsetToXPath(index, at),
  };
}

/** M0: the percentage, taken as a share of the EPUB's text. */
export function mapM0(index: TextIndex, kp: KindlePosition): Mapped {
  return result(index, 'M0', share(kp) * index.totalChars);
}

/** M1: `pos` is characters, so the offset is the position minus the lead. Clamped to the text. */
export function mapM1(index: TextIndex, kp: KindlePosition, lead = 0): Mapped {
  share(kp);
  if (!Number.isFinite(lead)) throw new RangeError('lead must be finite');
  return result(index, 'M1', kp.pos - lead);
}

export interface Anchor {
  /** Kindle position of a place. */
  pos: number;
  /** Code point offset of the same place in the EPUB's text. */
  offset: number;
}

export interface LeadEstimate {
  /** Median of `pos - offset`. */
  lead: number;
  /** Largest minus smallest `pos - offset`: how far the anchors disagree about the lead. */
  spread: number;
  anchors: number;
}

/** The lead between Kindle's count and the EPUB's text, from places known in both. */
export function estimateLead(anchors: Anchor[]): LeadEstimate {
  const d = anchors.filter(a => Number.isFinite(a.pos) && Number.isFinite(a.offset)).map(a => a.pos - a.offset).sort((x, y) => x - y);
  if (!d.length) throw new KindlePositionError('no anchors to estimate the lead from');
  return { lead: d[Math.floor((d.length - 1) / 2)], spread: d[d.length - 1] - d[0], anchors: d.length };
}

/** A chapter start seen in both worlds. */
export interface ChapterPair {
  /** Start of the chapter, or another anchor, in Kindle's character count. */
  kindle: number;
  /** Start of the same chapter in the EPUB's text, in code points. */
  offset: number;
}

/**
 * M2: piecewise-linear through the chapter pairs, with (0, 0) and (ruler, end of text)
 * as the outer ends. Pairs that do not rise on both sides are dropped.
 */
export function mapM2(index: TextIndex, kp: KindlePosition, pairs: ChapterPair[]): Mapped {
  share(kp);
  const pos = Math.max(0, Math.min(kp.pos, kp.ruler));
  const points: ChapterPair[] = [{ kindle: 0, offset: 0 }];
  for (const p of [...pairs].sort((a, b) => a.kindle - b.kindle)) {
    const last = points[points.length - 1];
    if (p.kindle > last.kindle && p.offset >= last.offset && p.kindle < kp.ruler && p.offset <= index.totalChars) points.push(p);
  }
  points.push({ kindle: kp.ruler, offset: index.totalChars });
  let i = 0;
  while (i < points.length - 2 && points[i + 1].kindle <= pos) i++;
  const a = points[i], b = points[i + 1];
  const t = b.kindle > a.kindle ? (pos - a.kindle) / (b.kindle - a.kindle) : 0;
  return result(index, 'M2', a.offset + t * (b.offset - a.offset));
}

// --- Chapters -----------------------------------------------------------------

export interface ChapterStart {
  doc: number;
  /** Start in the text, in code points, and its length. */
  start: number;
  chars: number;
  label: string;
}

/** The documents with enough text to be a chapter, in reading order. */
export function chapterStarts(index: TextIndex, minChars = 200): ChapterStart[] {
  return index.docs
    .filter(d => d.chars >= minChars)
    .map(d => ({ doc: d.index, start: d.start, chars: d.chars, label: d.tocTitle || d.label }));
}

export interface AlignOptions {
  /** A match counts while the chapters' shares of their books differ by less than this factor (natural log). Default ln 2. */
  maxLogRatio?: number;
  /** Extra score for an equal `chapterKey`, in the same units. Default 0.3. */
  labelBonus?: number;
}

/**
 * Pairs the chapters of two editions by how long they are and, as a lesser hint, by label.
 * A chapter's length is compared as a share of its own book, so a different unit on the two sides
 * would not matter either. It picks the monotone matching with the best total
 * score, so one edition numbering its chapters differently does not shift every pair.
 * Returns index pairs [i in a, k in b].
 */
export function alignChaptersByLength(
  a: Array<{ label: string; length: number }>, b: Array<{ label: string; length: number }>, opts: AlignOptions = {}
): Array<[number, number]> {
  const maxLog = opts.maxLogRatio ?? Math.log(2), bonus = opts.labelBonus ?? 0.3;
  const sumA = a.reduce((s, c) => s + c.length, 0), sumB = b.reduce((s, c) => s + c.length, 0);
  if (!a.length || !b.length || !sumA || !sumB) return [];
  const ka = a.map(c => chapterKey(c.label)), kb = b.map(c => chapterKey(c.label));
  const score = (i: number, j: number): number => {
    if (!a[i].length || !b[j].length) return -1;
    const s = maxLog - Math.abs(Math.log((a[i].length / sumA) / (b[j].length / sumB)));
    return s + (ka[i] && ka[i] === kb[j] ? bonus : 0);
  };
  const best: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const s = score(i - 1, j - 1);
      best[i][j] = Math.max(best[i - 1][j], best[i][j - 1], s > 0 ? best[i - 1][j - 1] + s : 0);
    }
  }
  const out: Array<[number, number]> = [];
  for (let i = a.length, j = b.length; i > 0 && j > 0;) {
    const s = score(i - 1, j - 1);
    if (s > 0 && best[i][j] === best[i - 1][j - 1] + s) { out.push([i - 1, j - 1]); i--; j--; }
    else if (best[i][j] === best[i - 1][j]) i--;
    else j--;
  }
  return out.reverse();
}

// --- Edition guard ------------------------------------------------------------

export interface AlignmentCheck {
  /** `same`: M2 may be used. `approximate`: use M0, say so. `mismatch`: do not sync a position. */
  verdict: 'same' | 'approximate' | 'mismatch';
  /** Share of the target's text that lies in aligned chapters, 0..1. */
  coverage: number;
  /** Largest deviation of a chapter's relative length between the books, as a share (0.05 = 5 %). */
  worstDrift: number;
  /** Median of the same deviation. */
  medianDrift: number;
  pairs: number;
  reason: string;
}

export interface CheckOptions {
  /** Minimum share of the target's text in aligned chapters for `same`. Default 0.9. */
  minCoverage?: number;
  /** Largest median chapter length drift for `same`. Default 0.01 (the same text drifts 0.2 to 0.3 %). */
  maxDrift?: number;
  /** Largest chapter length drift for `approximate`; above it the editions differ. Default 0.25. */
  maxApproxDrift?: number;
  /** Fewest pairs worth a verdict. Default 3. */
  minPairs?: number;
}

/**
 * Judges whether two chapter lists describe the same text. Each aligned pair gives the chapter's
 * length as a share of its book on both sides; for the same text the shares agree up to markup
 * noise, for a different edition they do not. `pairs` are index pairs from the aligners.
 * Pure arithmetic on lengths: it neither reads nor stores book text.
 */
export function checkAlignment(
  kindle: Array<{ length: number }>, target: Array<{ length: number }>, pairs: Array<[number, number]>, opts: CheckOptions = {}
): AlignmentCheck {
  const minCoverage = opts.minCoverage ?? 0.9, maxDrift = opts.maxDrift ?? 0.01;
  const maxApprox = opts.maxApproxDrift ?? 0.25, minPairs = opts.minPairs ?? 3;
  const sumK = kindle.reduce((s, c) => s + c.length, 0), sumT = target.reduce((s, c) => s + c.length, 0);
  const out = (verdict: AlignmentCheck['verdict'], reason: string, coverage = 0, worstDrift = 1, medianDrift = 1): AlignmentCheck =>
    ({ verdict, coverage, worstDrift, medianDrift, pairs: pairs.length, reason });
  if (!sumK || !sumT) return out('mismatch', 'a book has no text');
  if (pairs.length < minPairs) return out('mismatch', `only ${pairs.length} chapters could be paired`);
  // Order and uniqueness: a pairing that goes back or reuses a chapter cannot be right.
  for (let i = 1; i < pairs.length; i++) {
    if (pairs[i][0] <= pairs[i - 1][0] || pairs[i][1] <= pairs[i - 1][1]) return out('mismatch', 'chapter pairs are not in order');
  }
  const drifts = pairs.map(([i, k]) => Math.abs((kindle[i].length / sumK) / (target[k].length / sumT) - 1)).sort((a, b) => a - b);
  const coverage = pairs.reduce((s, [, k]) => s + target[k].length, 0) / sumT;
  const worst = drifts[drifts.length - 1], median = drifts[Math.floor((drifts.length - 1) / 2)];
  if (median > maxApprox) return out('mismatch', 'chapter lengths differ too much: different edition', coverage, worst, median);
  // The median, not the worst chapter: short chapters swing with markup alone even in the same text.
  if (coverage >= minCoverage && median <= maxDrift) return out('same', 'chapters line up', coverage, worst, median);
  return out('approximate', coverage < minCoverage ? 'too little of the text could be paired' : 'chapter lengths drift', coverage, worst, median);
}

const CHAPTER_WORDS = new Set([
  'chapter', 'letter', 'part', 'book', 'section', 'volume', 'act', 'canto', 'stave', 'kapitel', 'teil', 'buch', 'brief', 'akt',
]);
const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];

function roman(s: string): number | null {
  if (!/^m{0,3}(?:cm|cd|d?c{0,3})(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3})$/.test(s) || !s) return null;
  const value: Record<string, number> = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 };
  let total = 0;
  for (let i = 0; i < s.length; i++) {
    const v = value[s[i]], next = value[s[i + 1]] ?? 0;
    total += v < next ? -v : v;
  }
  return total;
}

/**
 * What identifies a chapter across editions: "chapter 7", "Chapter VII" and "chapter seven" give
 * `chapter 7`; any other label is cut to its first two words (a heading is often followed by text).
 */
export function chapterKey(label: string): string {
  const words = label.split(' ').filter(Boolean);
  if (words.length >= 2 && CHAPTER_WORDS.has(words[0])) {
    const n = /^\d+$/.test(words[1]) ? Number(words[1]) : NUMBER_WORDS.indexOf(words[1]) > 0 ? NUMBER_WORDS.indexOf(words[1]) : roman(words[1]);
    if (n) return `${words[0]} ${n}`;
  }
  return words.slice(0, 2).join(' ');
}

/**
 * Pairs chapters of two editions by `chapterKey`: equal, unique in both lists, and in the
 * same order. Returns index pairs [i in a, k in b].
 */
export function alignChapters(a: string[], b: string[]): Array<[number, number]> {
  a = a.map(chapterKey);
  b = b.map(chapterKey);
  const count = (list: string[]) => {
    const m = new Map<string, number>();
    for (const l of list) m.set(l, (m.get(l) ?? 0) + 1);
    return m;
  };
  const ca = count(a), cb = count(b);
  const out: Array<[number, number]> = [];
  let next = 0;
  a.forEach((label, i) => {
    if (!label || ca.get(label) !== 1 || cb.get(label) !== 1) return;
    const k = b.indexOf(label, next);
    if (k < 0) return;
    out.push([i, k]);
    next = k + 1;
  });
  return out;
}
