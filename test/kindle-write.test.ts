import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DOC, makeTestApp, registerUser } from './helpers.js';
import { resetEncryptionKeyCache } from '../src/crypto/secrets.js';
import { kindleConnector } from '../src/connectors/kindle.js';
import { lastReadBody, NoGuidError, pushLastRead, sidecarStamp } from '../src/connectors/kindle-fiona.js';
import { positionFromProgress } from '../src/connectors/kindle-resolve.js';
import { redactEpub, saveEpubMap, type TextEpub } from '../src/connectors/bookfusion-epub.js';
import { saveMatch } from '../src/connectors/store.js';
import type { HttpTransport, OutboundEvent } from '../src/connectors/types.js';

const KEY = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const device = {
  adpToken: 'test-adp-token',
  privateKey: Buffer.from(KEY.privateKey.export({ format: 'der', type: 'pkcs8' })).toString('base64'),
  deviceSerial: 'serial-1',
  deviceName: 'CrossPoint Sync',
};
const cred = () => ({ adp_token: device.adpToken, private_key: device.privateKey, device_serial: device.deviceSerial, device_name: device.deviceName });

const GUID = 'CR!GUID0123456789ABCDEF012345:0A1B2C3D'; // the shape Amazon returns today

type Mode = 'store' | 'drop' | number;
interface Fake {
  transport: HttpTransport;
  posts: { url: string; headers: Record<string, string>; body: string }[];
  gets: string[];
  state: { pos: number | null; time: string | null; guid: string | null; mode: Mode };
}

/** An Amazon that follows the documented rules: a write with another guid answers 200 and stores nothing. */
function fake(initial: Partial<Fake['state']> = {}): Fake {
  const state: Fake['state'] = { pos: null, time: null, guid: GUID, mode: 'store', ...initial };
  const posts: Fake['posts'] = [];
  const gets: string[] = [];
  const transport: HttpTransport = async (url, init) => {
    const reply = (status: number, text = '') => ({ status, body: null, text: async () => text, json: async () => ({}) });
    if (init.method === 'POST') {
      posts.push({ url, headers: init.headers as Record<string, string>, body: init.body as string });
      if (typeof state.mode === 'number') return reply(state.mode, 'nope');
      if (url.includes('key=')) return reply(404);
      if (state.mode === 'store' && init.body!.includes(`guid="${state.guid}"`)) {
        state.pos = Number(/pos="(\d+)"/.exec(init.body!)![1]);
        state.time = new Date().toISOString();
      }
      return reply(200); // also when nothing was stored
    }
    gets.push(url);
    if (url.includes('/sidecar')) {
      if (!state.guid) return reply(404);
      const buf = Buffer.from(JSON.stringify({ md5: '78ce1258747125e8a2fc59031a540f51', payload: { type: 'PDOC', guid: state.guid, records: [] } }));
      return { status: 200, body: new ReadableStream({ start(c) { c.enqueue(buf); c.close(); } }), text: async () => '', json: async () => ({}) };
    }
    if (url.includes('getAnnotations')) {
      const xml = state.pos == null ? '<book/>' :
        `<book><last_read ${state.time ? `annotation_time_utc="${state.time}" ` : ''}pos="${state.pos}" source_device="x" method="FRL" version="0"/></book>`;
      return reply(200, xml);
    }
    return reply(404);
  };
  return { transport, posts, gets, state };
}

describe('writing the reading position: the pieces', () => {
  it('stamps local time with a UTC offset without a colon', () => {
    const d = new Date('2026-12-02T10:00:00Z');
    expect(sidecarStamp(d, 60)).toBe('2026-12-02T11:00:00+0100');
    expect(sidecarStamp(d, -300)).toBe('2026-12-02T05:00:00-0500');
    expect(sidecarStamp(d, 0)).toBe('2026-12-02T10:00:00+0000');
    expect(sidecarStamp(d, 330)).toBe('2026-12-02T15:30:00+0530');
  });

  it('builds the one-line body: no prolog, no whitespace, only last_read, escaped attributes', () => {
    const body = lastReadBody({ key: 'K&1', type: 'PDOC', guid: GUID, position: 8011.9, stamp: '2026-12-02T11:00:00+0100' });
    expect(body).toBe(
      `<annotations version="1.0" timestamp="2026-12-02T11:00:00+0100"><book key="K&amp;1" type="PDOC" guid="${GUID}">` +
      '<last_read begin="8011" pos="8011" timestamp="2026-12-02T11:00:00+0100"/></book></annotations>'
    );
    expect(body).not.toMatch(/<\?xml|>\s+</);
    expect(body).not.toContain('lpr');
  });

  it('writes a signed body with no key= in the URL, as application/xml, and reads it back', async () => {
    const f = fake();
    await expect(pushLastRead(f.transport, device, 'XID', 'PDOC', 8011, new Date('2026-12-02T10:00:00Z'))).resolves.toEqual({ position: 8011 });
    expect(f.posts).toHaveLength(1);
    const post = f.posts[0];
    expect(post.url).toBe('https://cde-ta-g7g.amazon.com/FionaCDEServiceEngine/sidecar?type=PDOC');
    expect(post.url).not.toContain('key=');
    expect(post.headers['Content-Type']).toBe('application/xml');
    expect(post.body).toContain(`<book key="XID" type="PDOC" guid="${GUID}">`);
    // The digest covers exactly the body that was sent.
    const header = post.headers['x-adp-request-digest'];
    const cut = header.indexOf(':'); // base64 has no colon; the date does
    const sig = header.slice(0, cut), date = header.slice(cut + 1);
    const signed = `POST\n/FionaCDEServiceEngine/sidecar?type=PDOC\n${date}\n${post.body}\n${device.adpToken}`;
    const opened = crypto.publicDecrypt({ key: KEY.publicKey, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(sig, 'base64'));
    expect(opened.equals(crypto.createHash('sha256').update(signed, 'utf8').digest())).toBe(true);
    expect(f.state.pos).toBe(8011);
  });

  it('does not believe a 200 that stored nothing', async () => {
    const f = fake({ mode: 'drop', pos: 100 });
    await expect(pushLastRead(f.transport, device, 'XID', 'PDOC', 8011)).rejects.toThrow('reads back as 100, not 8011');
  });

  it('writes nothing for a book that has no guid', async () => {
    const f = fake({ guid: null });
    await expect(pushLastRead(f.transport, device, 'XID', 'PDOC', 8011)).rejects.toBeInstanceOf(NoGuidError);
    expect(f.posts).toHaveLength(0);
  });

  it('turns a KOSync XPath into a position and back without drifting', () => {
    const book: TextEpub = new Map();
    book.set('META-INF/container.xml', Buffer.from('<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="c.opf"/></rootfiles></container>'));
    book.set('c.opf', Buffer.from('<package xmlns="http://www.idpf.org/2007/opf"><manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>'));
    book.set('a.xhtml', Buffer.from(`<html xmlns="http://www.w3.org/1999/xhtml"><body><p>${'word '.repeat(2000)}</p></body></html>`));
    const ruler = 10400;
    const t = positionFromProgress(book, '/body/DocFragment[1]/body/p/text().5000', ruler)!;
    expect(t.offset).toBe(5000);
    expect(t.position).toBe(Math.round((5000 * ruler) / 10000));
    expect(positionFromProgress(book, '/body/DocFragment[9]/body/p/text().1', ruler)).toBeNull();
    expect(positionFromProgress(null, '/body/DocFragment[1]/body/p/text().1', ruler)).toBeNull();
  });
});

describe('writing the reading position: the connector', () => {
  beforeEach(() => {
    process.env.TOKEN_ENC_KEY = 'a'.repeat(64);
    resetEncryptionKeyCache();
  });
  afterEach(() => {
    delete process.env.TOKEN_ENC_KEY;
    vi.unstubAllEnvs();
    resetEncryptionKeyCache();
  });

  function reference(length: number): TextEpub {
    const book: TextEpub = new Map();
    book.set('META-INF/container.xml', Buffer.from('<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="c.opf"/></rootfiles></container>'));
    book.set('c.opf', Buffer.from('<package xmlns="http://www.idpf.org/2007/opf"><manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>'));
    book.set('a.xhtml', Buffer.from(`<html xmlns="http://www.w3.org/1999/xhtml"><body><p>${'word '.repeat(length / 5)}</p></body></html>`));
    return redactEpub(book);
  }
  const ev = (progress: string | undefined, ts = 1_000): OutboundEvent => ({ kind: 'progress', document: DOC, percentage: 0.5, progress, timestamp: ts });

  /** A match with a stored reference of 10,000 characters and a known ruler of 10,030. */
  async function setup(asin: string) {
    const { app, db } = makeTestApp();
    await registerUser(app);
    const m = { externalId: `PDOC:${asin}`, externalEdition: '10030', confidence: 1 };
    saveMatch(db, 1, 'kindle', DOC, m, 'manual');
    saveEpubMap({ db, userId: 1 }, 'kindle', m.externalId, reference(10000));
    return { m, ctx: { db, userId: 1, document: DOC } };
  }
  const XPATH = '/body/DocFragment[1]/body/p/text().5000';
  const TARGET = Math.round((5000 * 10030) / 10000); // 5015

  it('is off by default, and fan-out only sees it when switched on', async () => {
    expect(kindleConnector.capabilities.write).toBe(false);
    vi.stubEnv('KINDLE_WRITE', 'true');
    expect(kindleConnector.capabilities.write).toBe(true);
    vi.stubEnv('KINDLE_WRITE', '');
    const { m, ctx } = await setup('XOFF');
    const f = fake();
    const r = await kindleConnector.push(cred(), m, ev(XPATH), f.transport, ctx);
    expect(r).toMatchObject({ ok: false, retryable: false });
    expect(f.posts).toHaveLength(0);
  });

  it('writes the mapped position and verifies it', async () => {
    vi.stubEnv('KINDLE_WRITE', 'true');
    const { m, ctx } = await setup('XWRITE');
    const f = fake({ pos: 100 });
    expect(await kindleConnector.push(cred(), m, ev(XPATH), f.transport, ctx)).toEqual({ ok: true });
    expect(f.posts).toHaveLength(1);
    expect(f.state.pos).toBe(TARGET);
  });

  it('does not write a position that is already there, so a pulled one never bounces back', async () => {
    vi.stubEnv('KINDLE_WRITE', 'true');
    const { m, ctx } = await setup('XECHO');
    // The position the read path would have pulled for this place (within one character).
    const f = fake({ pos: TARGET + 1 });
    expect(await kindleConnector.push(cred(), m, ev(XPATH), f.transport, ctx)).toEqual({ ok: true, note: 'already there' });
    expect(f.posts).toHaveLength(0);
  });

  it('lets a newer position on the Kindle win', async () => {
    vi.stubEnv('KINDLE_WRITE', 'true');
    const { m, ctx } = await setup('XNEWER');
    const f = fake({ pos: 100, time: '2026-12-02T10:00:00Z' });
    const r = await kindleConnector.push(cred(), m, ev(XPATH, Date.parse('2026-12-01T10:00:00Z') / 1000), f.transport, ctx);
    expect(r).toEqual({ ok: true, note: 'the Kindle has a newer position' });
    expect(f.posts).toHaveLength(0);
  });

  it('writes nothing without an exact position or a reference EPUB, and says so', async () => {
    vi.stubEnv('KINDLE_WRITE', 'true');
    const { m, ctx } = await setup('XNONE');
    const f = fake();
    expect(await kindleConnector.push(cred(), m, ev(undefined), f.transport, ctx)).toMatchObject({ ok: true, note: expect.stringContaining('no exact') });
    const lonely = { externalId: 'PDOC:XLONELY', externalEdition: '10030', confidence: 1 };
    expect(await kindleConnector.push(cred(), lonely, ev(XPATH), f.transport, ctx)).toMatchObject({ ok: true, note: expect.stringContaining('no reference') });
    expect(f.posts).toHaveLength(0);
  });

  it('reports a book without a guid instead of guessing', async () => {
    vi.stubEnv('KINDLE_WRITE', 'true');
    const { m, ctx } = await setup('XNOGUID');
    const f = fake({ guid: null });
    expect(await kindleConnector.push(cred(), m, ev(XPATH), f.transport, ctx)).toMatchObject({ ok: false, retryable: false, error: expect.stringContaining('no guid') });
    expect(f.posts).toHaveLength(0);
  });

  it('classifies Amazon errors: credential, outage, other', async () => {
    vi.stubEnv('KINDLE_WRITE', 'true');
    const { m, ctx } = await setup('XERR');
    expect(await kindleConnector.push(cred(), m, ev(XPATH), fake({ pos: 1, mode: 403 }).transport, ctx)).toMatchObject({ ok: false, needsReauth: true });
    expect(await kindleConnector.push(cred(), m, ev(XPATH), fake({ pos: 1, mode: 503 }).transport, ctx)).toMatchObject({ ok: false, retryable: true });
    expect(await kindleConnector.push(cred(), m, ev(XPATH), fake({ pos: 1, mode: 'drop' }).transport, ctx)).toMatchObject({ ok: false, retryable: false, error: expect.stringContaining('reads back') });
  });
});

describe('pulling a position: the hub note about how it was mapped', () => {
  beforeEach(() => { process.env.TOKEN_ENC_KEY = 'a'.repeat(64); resetEncryptionKeyCache(); });
  afterEach(() => { delete process.env.TOKEN_ENC_KEY; resetEncryptionKeyCache(); });

  const epub = (chars: number): TextEpub => {
    const book: TextEpub = new Map();
    book.set('META-INF/container.xml', Buffer.from('<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="c.opf"/></rootfiles></container>'));
    book.set('c.opf', Buffer.from('<package xmlns="http://www.idpf.org/2007/opf"><manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>'));
    book.set('a.xhtml', Buffer.from(`<html xmlns="http://www.w3.org/1999/xhtml"><body><p>${'word '.repeat(chars / 5)}</p></body></html>`));
    return redactEpub(book);
  };
  async function setup(asin: string, chars: number | null, ruler: string) {
    const { app, db } = makeTestApp();
    await registerUser(app);
    const m = { externalId: `PDOC:${asin}`, externalEdition: ruler, confidence: 1 };
    saveMatch(db, 1, 'kindle', DOC, m, 'manual');
    if (chars != null) saveEpubMap({ db, userId: 1 }, 'kindle', m.externalId, epub(chars));
    const note = () => (db.prepare('SELECT push_note FROM connector_matches WHERE document = ?').get(DOC) as { push_note: string | null }).push_note;
    return { m, db, note, ctx: { db, userId: 1, document: DOC } };
  }

  it('says "approximate" when a position is mapped, and writes it only once', async () => {
    const { m, db, note, ctx } = await setup('NAPPROX', 10000, '10030');
    const f = fake({ pos: 5000 });
    await kindleConnector.pullProgress!(cred(), m, f.transport, 0, ctx);
    expect(note()).toMatch(/^Position approximate/);
    const spy = vi.spyOn(db, 'prepare');
    await kindleConnector.pullProgress!(cred(), m, f.transport, 0, ctx);
    expect(spy.mock.calls.filter(([sql]) => /UPDATE connector_matches/.test(String(sql)))).toHaveLength(0);
  });

  it('says the edition does not match when the sizes disagree, then clears it when they fit again', async () => {
    const { m, db, note, ctx } = await setup('NMISMATCH', 10000, '30000');
    const f = fake({ pos: 5000 });
    await kindleConnector.pullProgress!(cred(), m, f.transport, 0, ctx);
    expect(note()).toMatch(/^Edition does not match/);
    saveEpubMap({ db, userId: 1 }, 'kindle', m.externalId, epub(30000));
    await kindleConnector.pullProgress!(cred(), m, f.transport, 0, ctx);
    expect(note()).toMatch(/^Position approximate/);
  });

  it('keeps a note it did not write, and says nothing without a reference EPUB', async () => {
    const { m, db, note, ctx } = await setup('NNONE', null, '10030');
    db.prepare('UPDATE connector_matches SET push_note = ? WHERE document = ?').run('something else', DOC);
    await kindleConnector.pullProgress!(cred(), m, fake({ pos: 5000 }).transport, 0, ctx);
    expect(note()).toBe('something else');
  });
});
