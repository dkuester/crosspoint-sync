import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DOMParser } from '@xmldom/xmldom';
import { clearBookFusionEpubCache, redactEpub } from '../src/connectors/bookfusion-epub.js';
import { buildTextIndex } from '../src/connectors/kindle-position.js';
import { libraryReferenceEpub, parseEntry, resetLibraryState } from '../src/models/library.js';
import type { HttpTransport } from '../src/connectors/types.js';
import { bookOf } from './epub-fixture.js';

const LIB = { LIBRARY_OPDS_URL: 'https://lib.test/opds', LIBRARY_OPDS_USERNAME: 'reader', LIBRARY_OPDS_PASSWORD: 'secret' };
const BASIC = `Basic ${Buffer.from('reader:secret').toString('base64')}`;
const atom = (body: string) =>
  new Response(`<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">${body}</feed>`, { headers: { 'content-type': 'application/atom+xml' } });
const ROOT = '<link type="application/atom+xml" rel="search" href="/opds/search/{searchTerms}"/>';
const entry = (title: string, author: string, links: string) =>
  `<entry><title>${title}</title><id>urn:uuid:1</id><author><name>${author}</name></author>${links}</entry>`;
const EPUB_LINK = '<link rel="http://opds-spec.org/acquisition" type="application/epub+zip" href="/opds/download/1/epub"/>';

function library(results: string, download: (init: Parameters<HttpTransport>[1]) => Response, calls: { url: string; auth?: string }[] = []): HttpTransport {
  return async (url, init) => {
    calls.push({ url, auth: init.headers?.authorization });
    if (url === 'https://lib.test/opds') return atom(ROOT);
    if (url.startsWith('https://lib.test/opds/search/')) return atom(results);
    if (url === 'https://lib.test/opds/download/1/epub') return download(init);
    return new Response('', { status: 404 });
  };
}
const ok = () => new Response(new Uint8Array(bookOf(10000)), { headers: { 'content-type': 'application/epub+zip' } });

beforeEach(() => { resetLibraryState(); clearBookFusionEpubCache(); for (const [k, v] of Object.entries(LIB)) vi.stubEnv(k, v); });
afterEach(() => vi.unstubAllEnvs());

describe('OPDS entry with an EPUB link', () => {
  const parse = (links: string) => parseEntry(new DOMParser().parseFromString(
    `<feed xmlns="http://www.w3.org/2005/Atom">${entry('A Book', 'An Author', links)}</feed>`, 'text/xml').documentElement.getElementsByTagName('entry')[0], 'https://lib.test/opds/search/x');

  it('takes the EPUB acquisition link, resolved against the catalog', () => {
    expect(parse(EPUB_LINK)?.epub).toBe('https://lib.test/opds/download/1/epub');
    expect(parse('<link rel="http://opds-spec.org/acquisition/open-access" type="application/epub+zip; charset=x" href="https://other.test/b.epub"/>')?.epub).toBe('https://other.test/b.epub');
  });

  it('has no link for other formats, and leaves the field out', () => {
    const book = parse('<link rel="http://opds-spec.org/acquisition" type="application/pdf" href="/x.pdf"/>');
    expect(book).not.toBeNull();
    expect('epub' in book!).toBe(false);
  });
});

describe('libraryReferenceEpub', () => {
  it('downloads the matching book with the login and returns its text entries', async () => {
    const calls: { url: string; auth?: string }[] = [];
    const found = await libraryReferenceEpub(library(entry('A Book', 'An Author', EPUB_LINK), ok, calls), 'A Book', 'An Author');
    expect(found).not.toBe('later');
    expect(found).not.toBeNull();
    expect(buildTextIndex(found as never).totalChars).toBe(10000);
    expect(calls.find((c) => c.url.endsWith('/epub'))?.auth).toBe(BASIC);
  });

  it('is null without a library, without the book, or when the entry has no EPUB', async () => {
    vi.unstubAllEnvs();
    expect(await libraryReferenceEpub(library('', ok), 'A Book', 'An Author')).toBeNull();
    for (const [k, v] of Object.entries(LIB)) vi.stubEnv(k, v);
    expect(await libraryReferenceEpub(library('', ok), 'A Book', 'An Author')).toBeNull();
    expect(await libraryReferenceEpub(library(entry('Other Book', 'An Author', EPUB_LINK), ok), 'A Book', 'An Author')).toBeNull();
    expect(await libraryReferenceEpub(library(entry('A Book', 'An Author', ''), ok), 'A Book', 'An Author')).toBeNull();
  });

  it('never downloads from another host, and sends the login nowhere else', async () => {
    const calls: { url: string; auth?: string }[] = [];
    const away = '<link rel="http://opds-spec.org/acquisition" type="application/epub+zip" href="https://cdn.test/b.epub"/>';
    expect(await libraryReferenceEpub(library(entry('A Book', 'An Author', away), ok, calls), 'A Book', 'An Author')).toBeNull();
    expect(calls.some((c) => c.url.startsWith('https://cdn.test'))).toBe(false);
  });

  it('answers later when the download fails, and does not follow redirects', async () => {
    let redirect: string | undefined;
    const fail = library(entry('A Book', 'An Author', EPUB_LINK), (init) => { redirect = init.redirect; return new Response('', { status: 503 }); });
    expect(await libraryReferenceEpub(fail, 'A Book', 'An Author')).toBe('later');
    expect(redirect).toBe('error');
  });

  it('gives a redacted map the same index as the book', async () => {
    const found = await libraryReferenceEpub(library(entry('A Book', 'An Author', EPUB_LINK), ok), 'A Book', 'An Author');
    expect(buildTextIndex(redactEpub(found as never)).totalChars).toBe(10000);
  });
});
