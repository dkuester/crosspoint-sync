// Offline check of the Kindle position mappers.
//
//   npx tsx scripts/kindle-position-eval.ts <kindle-side.epub> <target.epub> [--anchors 60] [--words 8]
//
// The first EPUB stands in for the Kindle book: a position in it is its character offset
// plus --lead (default 0; Amazon's count runs 27 to 300 ahead), the ruler is its
// text length plus the lead. The second EPUB is the one to map into. For each anchor (a run
// of words that occurs exactly once in both books) the true place in the target is known,
// so the error of M0, M1 and M2 is measured in pages. Prints numbers only, never book text.
// M1 is given the true lead, which is what `estimateLead` recovers from anchors; M1lead0
// shows what not knowing it costs.
import { readFileSync } from 'node:fs';
import { fromBufferPromise } from 'yauzl';
import type { TextEpub } from '../src/connectors/bookfusion-epub.js';
import {
  alignChapters, alignChaptersByLength, buildTextIndex, chapterKey, checkAlignment, chapterStarts, locate, mapM0, mapM1, mapM2, type TextIndex,
} from '../src/connectors/kindle-position.js';

const PAGE = 1800; // characters per page, the plan's assumption

async function load(path: string): Promise<TextEpub> {
  const zip = await fromBufferPromise(readFileSync(path), { lazyEntries: true, strictFileNames: false });
  const book: TextEpub = new Map();
  try {
    for await (const entry of zip.eachEntry()) {
      if (!/^META-INF\/|\.(?:x?html?|xml|opf|ncx)$/i.test(entry.fileName)) continue;
      const chunks: Buffer[] = [];
      for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk);
      book.set(entry.fileName, Buffer.concat(chunks));
    }
  } finally { zip.close(); }
  return book;
}

interface Words { list: string[]; text: string; starts: number[]; at: number[] }

/** The book's words (letters and digits, lower case) with their code point offsets. */
function words(index: TextIndex): Words {
  const list: string[] = [];
  const at: number[] = [];
  for (const run of index.runs) {
    for (const m of run.text.matchAll(/[\p{L}\p{N}]+/gu)) {
      list.push(m[0].toLowerCase());
      at.push(run.start + Array.from(run.text.slice(0, m.index)).length);
    }
  }
  const starts: number[] = [];
  let o = 0;
  for (const w of list) { starts.push(o); o += w.length + 1; }
  return { list, text: list.join(' '), starts, at };
}

/** Index of the word where `phrase` starts if it occurs exactly once, else -1. */
function uniqueAt(w: Words, phrase: string): number {
  const first = w.text.indexOf(phrase);
  if (first < 0 || w.text.indexOf(phrase, first + 1) >= 0) return -1;
  let lo = 0, hi = w.starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (w.starts[mid] <= first) lo = mid; else hi = mid - 1;
  }
  return w.starts[lo] === first ? lo : -1;
}

function stats(errors: number[]): { median: number; p90: number; max: number } {
  const s = [...errors].sort((a, b) => a - b);
  const q = (p: number) => s.length ? +(s[Math.floor(p * (s.length - 1))] / PAGE).toFixed(2) : NaN;
  return { median: q(0.5), p90: q(0.9), max: q(1) };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flag = (name: string, fallback: number) => {
    const i = args.indexOf(name);
    return i >= 0 ? Number(args.splice(i, 2)[1]) : fallback;
  };
  const anchorCount = flag('--anchors', 60), run = flag('--words', 8), showLabels = flag('--labels', 0), lead = flag('--lead', 0);
  const [pathA, pathB] = args;
  if (!pathA || !pathB) throw new Error('usage: kindle-position-eval.ts <kindle-side.epub> <target.epub> [--anchors N] [--words N]');

  const a = buildTextIndex(await load(pathA)), b = buildTextIndex(await load(pathB));
  const wa = words(a), wb = words(b);

  const ca = chapterStarts(a), cb = chapterStarts(b);
  if (showLabels) {
    // Chapter headings only, to see why two editions do or do not line up.
    console.log(JSON.stringify({ kindleSide: ca.slice(0, showLabels).map(c => c.label), target: cb.slice(0, showLabels).map(c => c.label) }));
    return;
  }
  const aligned = alignChapters(ca.map(c => c.label), cb.map(c => c.label));
  const pairs = aligned.map(([i, k]) => ({ kindle: ca[i].start + lead, offset: cb[k].start }));
  // The same, with chapter lengths as the main signal (characters on both sides).
  const byLength = alignChaptersByLength(ca.map(c => ({ label: c.label, length: c.chars })), cb.map(c => ({ label: c.label, length: c.chars })));
  const pairsL = byLength.map(([i, k]) => ({ kindle: ca[i].start + lead, offset: cb[k].start }));
  if (args.includes('--pairs')) {
    // Each aligned chapter: its key and where it starts as a share of each book (Kindle characters, EPUB text).
    console.log(JSON.stringify(byLength.map(([i, k]) => [chapterKey(ca[i].label), chapterKey(cb[k].label), +(ca[i].start / a.totalChars).toFixed(3), +(cb[k].start / b.totalChars).toFixed(3)])));
    return;
  }

  const err: Record<'M0' | 'M1' | 'M1lead0' | 'M2' | 'M2len', number[]> = { M0: [], M1: [], M1lead0: [], M2: [], M2len: [] };
  // With --trace: per anchor, the true place and each mapper's answer, as shares of the target's text.
  const trace: number[][] | null = args.includes('--trace') ? [] : null;
  let skipped = 0;
  for (let j = 1; j <= anchorCount; j++) {
    const i = Math.floor((j * (wa.at.length - run)) / (anchorCount + 1));
    const phrase = wa.list.slice(i, i + run).join(' ');
    const inA = uniqueAt(wa, phrase), inB = uniqueAt(wb, phrase);
    if (inA !== i || inB < 0) { skipped++; continue; }
    const kp = { pos: wa.at[i] + lead, ruler: a.totalChars + lead };
    const truth = wb.at[inB];
    const m0 = mapM0(b, kp), m1 = mapM1(b, kp, lead), m1z = mapM1(b, kp), m2 = mapM2(b, kp, pairs), m2l = mapM2(b, kp, pairsL);
    err.M0.push(Math.abs(m0.offset - truth));
    err.M1.push(Math.abs(m1.offset - truth));
    err.M1lead0.push(Math.abs(m1z.offset - truth));
    err.M2.push(Math.abs(m2.offset - truth));
    err.M2len.push(Math.abs(m2l.offset - truth));
    if (trace) trace.push([truth, m0.offset, m1.offset, m2.offset, m2l.offset].map(o => +(o / b.totalChars).toFixed(3)));
  }

  if (trace) { console.log(JSON.stringify({ columns: ['truth', 'M0', 'M1', 'M2', 'M2len'], rows: trace })); return; }
  console.log(JSON.stringify({
    kindleSide: { chars: a.totalChars, docs: a.docs.length, chapters: ca.length },
    target: { chars: b.totalChars, docs: b.docs.length, chapters: cb.length },
    lengthRatio: +(b.totalChars / a.totalChars).toFixed(4),
    editionGuard: (({ verdict, coverage, worstDrift, medianDrift, reason }) => ({ verdict, coverage: +coverage.toFixed(3), worstDrift: +worstDrift.toFixed(3), medianDrift: +medianDrift.toFixed(3), reason }))(
      checkAlignment(ca.map(c => ({ length: c.chars })), cb.map(c => ({ length: c.chars })), byLength)),
    chaptersAligned: { byLabel: aligned.length, byLength: byLength.length },
    anchors: err.M0.length, skipped,
    pagesOff: { M0: stats(err.M0), M1: stats(err.M1), M1lead0: stats(err.M1lead0), M2labels: stats(err.M2), M2length: stats(err.M2len) },
  }));
}

main().catch(err => { console.error(err instanceof Error ? err.message : err); process.exit(1); });
