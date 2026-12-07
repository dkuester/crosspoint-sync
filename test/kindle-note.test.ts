import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DOC, makeTestApp, registerUser } from './helpers.js';
import { resetEncryptionKeyCache } from '../src/crypto/secrets.js';
import { kindleConnector } from '../src/connectors/kindle.js';
import { redactEpub, saveEpubMap, type TextEpub } from '../src/connectors/bookfusion-epub.js';
import { saveMatch } from '../src/connectors/store.js';
import type { HttpTransport } from '../src/connectors/types.js';

const KEY = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const cred = () => ({
  adp_token: 'test-adp-token',
  private_key: Buffer.from(KEY.privateKey.export({ format: 'der', type: 'pkcs8' })).toString('base64'),
  device_serial: 'serial-1',
  device_name: 'CrossPoint Sync',
});

const GUID = 'CR!GUID0123456789ABCDEF012345:0A1B2C3D'; // the shape Amazon returns today

/** An Amazon that answers the sidecar (JSON, with a guid) and the current read position. */
function fake(state: { pos: number | null }): { transport: HttpTransport } {
  const transport: HttpTransport = async (url) => {
    const reply = (status: number, text = '') => ({ status, body: null, text: async () => text, json: async () => ({}) });
    if (url.includes('/sidecar')) {
      const buf = Buffer.from(JSON.stringify({ md5: '78ce1258747125e8a2fc59031a540f51', payload: { type: 'PDOC', guid: GUID, records: [] } }));
      return { status: 200, body: new ReadableStream({ start(c) { c.enqueue(buf); c.close(); } }), text: async () => '', json: async () => ({}) };
    }
    if (url.includes('getAnnotations')) {
      const xml = state.pos == null ? '<book/>' :
        `<book><last_read pos="${state.pos}" source_device="x" method="FRL" version="0"/></book>`;
      return reply(200, xml);
    }
    return reply(404);
  };
  return { transport };
}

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
