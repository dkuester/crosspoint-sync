import type { TextEpub } from './bookfusion-epub.js';
import { buildTextIndex, KindlePositionError, mapM0, offsetToXPath, xpathToOffset, type KindlePosition, type TextIndex } from './kindle-position.js';

/**
 * From a Kindle position to a KOSync position, when a reference EPUB is at hand.
 *
 * The position the device API reports (with the book's real guid) is a byte offset into the converted
 * MOBI7 text, markup included; the ruler is that text's length (the PalmDOC length of the converted
 * book). Its fraction `pos / ruler` is a good share of the book (0.36 points off on Wild Swans), and the
 * same share of the reference EPUB's text gives the place. The exact byte-to-text mapping needs a model
 * of Amazon's converter, which does not exist; the share is as good as the percentage, in the form KOSync
 * wants. A ruler far from any plausible markup factor is another edition (or another unit) and is refused.
 *
 * Pure: no network, no database.
 */

// One poll asks for the ruler and then for the position: parse the reference once.
const indexes = new WeakMap<object, ReturnType<typeof buildTextIndex>>();
function indexOf(reference: TextEpub) {
  let index = indexes.get(reference);
  if (!index) indexes.set(reference, (index = buildTextIndex(reference)));
  return index;
}

/**
 * The converted book is the text plus markup: 1.2 times on Wild Swans, 1.84 on a 287-character test book.
 * Outside this range the ruler is not the same text.
 */
export const BYTES_PER_CHAR = { min: 0.9, max: 3 };

export function rulerPlausible(totalChars: number, ruler: number): boolean {
  if (!(totalChars > 0) || !Number.isFinite(ruler)) return false;
  const factor = ruler / totalChars;
  return factor >= BYTES_PER_CHAR.min && factor <= BYTES_PER_CHAR.max;
}

/**
 * The converter keeps most of an EPUB's markup, so the byte offset in the converted text follows the EPUB's
 * body bytes rather than its characters. The position is taken as a share of the body bytes:
 * `bytes = ruler x (body bytes before the place) / (body bytes of the book)`, with the converted book's length
 * as the ruler, so the factor between the two (0.93 on one book, 1.06 on another) needs no constant. Measured
 * on two books: at most about 3 pages off (against 13 for the share of characters on the first, 1.4 against
 * 2.6 on the second). Fixed constants fitted on one book (0.35 % there) were worse on the other, so none are used.
 */
/** Measured on 21 books: 0.84 to 1.07 (one with another edition: 0.53). */
export const BYTES_PER_BODY_BYTE = { min: 0.7, max: 1.3 };

interface ByteModel { starts: number[]; total: number }
const models = new WeakMap<object, ByteModel | null>();

function byteModelOf(index: TextIndex): ByteModel | null {
  let m = models.get(index);
  if (m !== undefined) return m;
  m = null;
  if (index.bodyBytes) {
    const starts: number[] = [];
    let cum = 0;
    for (const d of index.docs) { starts.push(cum); cum += d.bodyBytes; }
    m = { starts, total: cum };
  }
  models.set(index, m);
  return m;
}

/** Whether the ruler is the converted text of this reference: by the factor to its body bytes, else to its characters. */
function plausible(index: TextIndex, ruler: number): boolean {
  const m = byteModelOf(index);
  if (!m) return rulerPlausible(index.totalChars, ruler);
  if (!Number.isFinite(ruler) || ruler <= 0) return false;
  const factor = ruler / m.total;
  return factor >= BYTES_PER_BODY_BYTE.min && factor <= BYTES_PER_BODY_BYTE.max;
}

/** The text offset for a byte position: through the documents' body bytes, interpolated inside the document. */
function offsetFromBytes(index: TextIndex, m: ByteModel, pos: number, ruler: number): number {
  const x = Math.max(0, Math.min(m.total, (pos / ruler) * m.total));
  let lo = 0, hi = index.docs.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (m.starts[mid] <= x) lo = mid; else hi = mid - 1; }
  // A document without bytes (empty, or not HTML) holds nothing: take the next that does.
  while (lo < index.docs.length - 1 && index.docs[lo].bodyBytes === 0) lo++;
  const d = index.docs[lo];
  const inner = d.bodyBytes > 0 ? Math.min(1, Math.max(0, (x - m.starts[lo]) / d.bodyBytes)) * d.chars : 0;
  return Math.round(d.start + inner);
}

/** The byte position for a text offset: the inverse of `offsetFromBytes`. */
function bytesFromOffset(index: TextIndex, m: ByteModel, offset: number, ruler: number): number {
  const at = Math.max(0, Math.min(index.totalChars, offset));
  let lo = 0, hi = index.docs.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (index.docs[mid].start <= at) lo = mid; else hi = mid - 1; }
  const d = index.docs[lo];
  const x = m.starts[lo] + (d.chars > 0 ? (at - d.start) / d.chars : 0) * d.bodyBytes;
  return (x / m.total) * ruler;
}

export type Unresolved = 'no-reference' | 'ruler-mismatch' | 'unreadable-reference' | 'no-place';

export type Resolution =
  | { ok: true; progress: string; fraction: number; offset: number; model: 'bytes' | 'share' }
  | { ok: false; reason: Unresolved };

export function resolveKindlePosition(reference: TextEpub | null | undefined, kp: KindlePosition): Resolution {
  if (!reference) return { ok: false, reason: 'no-reference' };
  let index;
  try {
    index = indexOf(reference);
  } catch (err) {
    if (err instanceof KindlePositionError) return { ok: false, reason: 'unreadable-reference' };
    throw err;
  }
  if (!index.totalChars) return { ok: false, reason: 'unreadable-reference' };
  if (!plausible(index, kp.ruler)) return { ok: false, reason: 'ruler-mismatch' };
  const bytes = byteModelOf(index);
  if (bytes) {
    const offset = offsetFromBytes(index, bytes, kp.pos, kp.ruler);
    const xpath = offsetToXPath(index, offset);
    if (!xpath) return { ok: false, reason: 'no-place' };
    return { ok: true, progress: xpath, fraction: offset / index.totalChars, offset, model: 'bytes' };
  }
  const m = mapM0(index, kp);
  if (!m.xpath) return { ok: false, reason: 'no-place' };
  return { ok: true, progress: m.xpath, fraction: m.fraction, offset: m.offset, model: 'share' };
}

/**
 * The inverse of the reading direction, for writing: a KOSync XPath in the reference to a Kindle position,
 * `pos = offset x ruler / text length` with the converted book's length as the ruler. Reading a position and
 * writing it back gives the same number (no drift, no echo loop). Null when the XPath does not land in the reference.
 */
export function positionFromProgress(
  reference: TextEpub | null | undefined, xpath: string, ruler: number
): { position: number; offset: number } | null {
  if (!reference || !Number.isFinite(ruler) || ruler <= 0) return null;
  let index;
  try {
    index = indexOf(reference);
  } catch (err) {
    if (err instanceof KindlePositionError) return null;
    throw err;
  }
  if (!index.totalChars) return null;
  const offset = xpathToOffset(index, xpath);
  if (offset == null) return null;
  const clamped = Math.max(0, Math.min(offset, index.totalChars));
  const bytes = byteModelOf(index);
  if (bytes) return { position: Math.max(0, Math.min(ruler, Math.round(bytesFromOffset(index, bytes, clamped, ruler)))), offset: clamped };
  return { position: Math.round((clamped * ruler) / index.totalChars), offset: clamped };
}
