import crypto from 'node:crypto';
import { DOMParser } from '@xmldom/xmldom';
import type { HttpTransport } from './types.js';

/**
 * Minimal client for Amazon's Kindle device sync protocol ("Whispersync", the
 * Fiona/CDE services) — the endpoints real Kindles and Kindle apps use. See
 * docs/design/kindle-sync.md.
 *
 * !!! LIVE-VERIFY GATE !!!
 * The read path here follows the protocol documented by ptbrowne (2020) and
 * re-verified against a live account + physical Kindle in Sept 2026 by the
 * kindle-whispersync-probe project. It is still a private API: re-run the
 * live-verify checklist in the design doc before trusting it broadly.
 * Search this file for GATE.
 *
 * Why plain fetch is fine: these are device APIs, not web pages — Amazon's
 * TLS fingerprinting (read.amazon.com, July 2023) does not apply here, and the
 * probe calls them with stock undici. Do not add a TLS-impersonation layer.
 */

export const FIONA_HOSTS = {
  firs: 'firs-ta-g7g.amazon.com',
  todo: 'todo-ta-g7g.amazon.com',
  cde: 'cde-ta-g7g.amazon.com',
} as const;

/** The device identity we register as: Amazon's device-type id of the Audible iOS app profile. */
const DEVICE_TYPE = 'A2CZJZGLK2JJVM'; // no source supports the older label "Kindle for iPad"
const SOFTWARE_VERSION = '1221328936';
const REGISTRATION_UA = 'Dalvik/2.1.0 (Linux; U; Android 5.0; Nexus 1)';
const SIGNED_UA = 'Dalvik/1.2.0';

export type FionaContentType = 'PDOC' | 'EBOK';

/** The scoped device credential minted by registerDevice. */
export interface FionaDevice {
  adpToken: string;
  /** Base64 PKCS#8 DER RSA private key. */
  privateKey: string;
  deviceSerial: string;
  deviceName: string;
  /** The software version of the registration; Amazon compares it on a download. Default `softwareRevision()`. */
  softwareRev?: string;
}

export class FionaError extends Error {
  constructor(
    message: string,
    public readonly status: number | null
  ) {
    super(message);
    this.name = 'FionaError';
  }
}

// --- Request signing ----------------------------------------------------------

/** Kindle ADP signing date: ISO-8601 UTC without milliseconds. */
export function signingDate(now = new Date()): string {
  return now.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function fionaPrivateKey(privateKeyB64: string): crypto.KeyObject {
  const clean = privateKeyB64.replace(/\s/g, '');
  if (clean.includes('-----BEGIN')) return crypto.createPrivateKey(privateKeyB64); // PEM
  const der = Buffer.from(clean, 'base64');
  // Android registrations return PKCS#8; iOS registrations return PKCS#1.
  for (const type of ['pkcs8', 'pkcs1'] as const) {
    try {
      return crypto.createPrivateKey({ key: der, format: 'der', type });
    } catch { /* try the next container */ }
  }
  throw new FionaError('unparseable device private key', null);
}

/**
 * The x-adp-request-digest header. Kindle's scheme is NOT an ordinary signature:
 * the client applies the RSA private operation (PKCS#1 v1.5 padding) directly to
 * the SHA-256 of "METHOD\nPATH\nDATE\nBODY\nADP_TOKEN". Server verifies with the
 * matching public operation.
 */
export function adpDigestHeader(opts: {
  method: string;
  requestPath: string;
  body?: string;
  device: Pick<FionaDevice, 'privateKey' | 'adpToken'>;
  date?: string;
}): string {
  const date = opts.date ?? signingDate();
  const data = `${opts.method}\n${opts.requestPath}\n${date}\n${opts.body ?? ''}\n${opts.device.adpToken.replace(/\n/g, '')}`;
  const digest = crypto.createHash('sha256').update(data, 'utf8').digest();
  const encrypted = crypto.privateEncrypt(
    { key: fionaPrivateKey(opts.device.privateKey), padding: crypto.constants.RSA_PKCS1_PADDING },
    digest
  );
  return `${encrypted.toString('base64')}:${date}`;
}

function signedHeaders(device: FionaDevice, method: string, requestPath: string, body = ''): Record<string, string> {
  return {
    'User-Agent': SIGNED_UA,
    'x-adp-authentication-token': device.adpToken.replace(/\n/g, ''),
    'x-adp-request-digest': adpDigestHeader({ method, requestPath, body, device }),
  };
}

/** Read a transport response body as bytes (binary-safe; sidecars and book
 *  content are not valid UTF-8). Prefers the stream when the transport has one. */
async function readBytes(res: {
  body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}): Promise<Buffer> {
  if (res.body) {
    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      chunks.push(Buffer.from(value));
      size += value.byteLength;
    }
    return Buffer.concat(chunks, size);
  }
  return Buffer.from(await res.text(), 'utf8');
}

/** Signed GET against a Fiona host; returns the raw body. Throws FionaError on non-2xx. */
export async function fionaGet(
  http: HttpTransport,
  device: FionaDevice,
  host: keyof typeof FIONA_HOSTS,
  requestPath: string
): Promise<Buffer> {
  const res = await http(`https://${FIONA_HOSTS[host]}${requestPath}`, {
    method: 'GET',
    headers: signedHeaders(device, 'GET', requestPath),
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status < 200 || res.status >= 300) {
    const text = await res.text();
    const preview = text.replace(/\s+/g, ' ').trim().slice(0, 300);
    throw new FionaError(
      `GET ${requestPath} -> HTTP ${res.status}${preview ? `: ${preview}` : ''}`,
      res.status
    );
  }
  return readBytes(res);
}

/** Signed POST against a Fiona host with exactly these body bytes; returns the raw answer. Throws FionaError on non-2xx. */
export async function fionaPost(
  http: HttpTransport,
  device: FionaDevice,
  host: keyof typeof FIONA_HOSTS,
  requestPath: string,
  body: string,
  contentType = 'application/xml'
): Promise<Buffer> {
  const res = await http(`https://${FIONA_HOSTS[host]}${requestPath}`, {
    method: 'POST',
    // The digest covers the body string sent below, byte for byte.
    headers: { ...signedHeaders(device, 'POST', requestPath, body), 'Content-Type': contentType },
    body,
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status < 200 || res.status >= 300) {
    const text = await res.text();
    const preview = text.replace(/\s+/g, ' ').trim().slice(0, 300);
    throw new FionaError(`POST ${requestPath} -> HTTP ${res.status}${preview ? `: ${preview}` : ''}`, res.status);
  }
  return readBytes(res);
}

// --- Writing the reading position -----------------------------------------------
// Rules from public projects (bunkford/whispersync.koplugin).
// Every failure mode answers HTTP 200 and stores nothing, so a write is only believed after reading it back.

/** Local time, ISO 8601, with a UTC offset WITHOUT a colon (`+0100`): the form sidecar writes require. */
export function sidecarStamp(date = new Date(), offsetMinutes = -date.getTimezoneOffset()): string {
  const local = new Date(date.getTime() + offsetMinutes * 60_000);
  const sign = offsetMinutes < 0 ? '-' : '+';
  const abs = Math.abs(offsetMinutes);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${local.toISOString().slice(0, 19)}${sign}${pad(Math.floor(abs / 60))}${pad(abs % 60)}`;
}

/** The one write body: one line, no prolog, no whitespace between elements; only `<last_read>`, never the furthest-read record. */
export function lastReadBody(o: { key: string; type: FionaContentType; guid: string; position: number; stamp: string }): string {
  const position = Math.max(0, Math.floor(o.position));
  const t = escapeXml(o.stamp);
  return `<annotations version="1.0" timestamp="${t}"><book key="${escapeXml(o.key)}" type="${o.type}" guid="${escapeXml(o.guid)}">` +
    `<last_read begin="${position}" pos="${position}" timestamp="${t}"/></book></annotations>`;
}

/** The book has no guid yet: no Kindle or app has opened it, and Amazon would silently drop a write. */
export class NoGuidError extends FionaError {
  constructor(asin: string) {
    super(`no guid for ${asin}: open the book once on a Kindle (or the Kindle app); Amazon drops writes without one`, null);
    this.name = 'NoGuidError';
  }
}

/**
 * Write the most recent read position and confirm it by reading it back. The key goes into the body only:
 * a `key=` in the URL answers 404.
 */
export async function pushLastRead(
  http: HttpTransport,
  device: FionaDevice,
  asin: string,
  type: FionaContentType,
  position: number,
  now = new Date()
): Promise<{ position: number }> {
  const target = Math.max(0, Math.floor(position));
  const guid = await fetchSidecarGuidFor(http, device, asin, type);
  if (!guid) throw new NoGuidError(asin);
  const body = lastReadBody({ key: asin, type, guid, position: target, stamp: sidecarStamp(now) });
  await fionaPost(http, device, 'cde', `/FionaCDEServiceEngine/sidecar?type=${encodeURIComponent(type)}`, body);
  const after = await fetchLastRead(http, device, asin, type);
  if (after?.pos !== target) {
    throw new FionaError(`write returned 200 but the position reads back as ${after?.pos ?? 'nothing'}, not ${target}`, null);
  }
  return { position: target };
}

// --- Device registration (one-time, normally client-side via the CLI) ---------

export type RegisterResult =
  | { status: 'registered'; device: FionaDevice }
  // Amazon answered 401 and emailed a verification code; retry with the code in
  // the password field, reusing the same deviceSerial.
  | { status: 'otp_required'; deviceSerial: string };

export function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function registrationBody(email: string, password: string, serial: string, deviceName: string): string {
  return (
    `<request><parameters>` +
    `<deviceType>${DEVICE_TYPE}</deviceType>` +
    `<deviceSerialNumber>${escapeXml(serial)}</deviceSerialNumber>` +
    `<email>${escapeXml(email)}</email>` +
    `<password>${escapeXml(password)}</password>` +
    `<deviceName>${escapeXml(deviceName)}</deviceName>` +
    `<pid>510FD7ED</pid>` +
    `<softwareVersion>${SOFTWARE_VERSION}</softwareVersion>` +
    `<os_version>5.0</os_version>` +
    `<device_model>Android Phone</device_model>` +
    `</parameters><softwareVersions>` +
    `<softwareVersion name="oem_vendor" value="Kindle"/>` +
    `<softwareVersion name="oem_platform" value="Redding"/>` +
    `<softwareVersion name="oem_version" value="kindle-android-20"/>` +
    `</softwareVersions></request>`
  );
}

/**
 * One registration attempt. GATE: the observed 2026 flow is exactly two attempts —
 * real password -> 401 + verification email; then the emailed code ALONE in the
 * password field -> 200. Do not loop speculative extra rounds.
 */
export async function registerDevice(
  http: HttpTransport,
  opts: { email: string; password: string; deviceSerial?: string; deviceName?: string }
): Promise<RegisterResult> {
  const deviceSerial = opts.deviceSerial ?? crypto.randomBytes(20).toString('hex');
  const deviceName = opts.deviceName ?? 'CrossPoint Sync';
  const res = await http(`https://${FIONA_HOSTS.firs}/FirsProxy/registerDevice`, {
    method: 'POST',
    headers: {
      'Accept-Language': 'en-US',
      'Content-Type': 'text/xml',
      'User-Agent': REGISTRATION_UA,
    },
    body: registrationBody(opts.email, opts.password, deviceSerial, deviceName),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  // GATE (observed 2026): the OTP challenge is signaled by <customer_not_found>/
  // <error_code>401</error_code> in the BODY; the HTTP status varies (not always
  // 401). The same body also means wrong password; the only distinguishing signal
  // is whether the OTP email arrives, so this is always "check your email; no
  // email means the password was wrong".
  if (res.status === 401 || text.includes('customer_not_found') || /<error_code>\s*401/.test(text)) {
    return { status: 'otp_required', deviceSerial };
  }
  if (res.status < 200 || res.status >= 300) {
    const preview = text.replace(/\s+/g, ' ').trim().slice(0, 300);
    throw new FionaError(`registerDevice -> HTTP ${res.status}${preview ? `: ${preview}` : ''}`, res.status);
  }

  const doc = new DOMParser().parseFromString(text, 'text/xml');
  const field = (tag: string): string => doc.getElementsByTagName(tag)[0]?.textContent?.trim() ?? '';
  const adpToken = field('adp_token');
  const privateKey = field('device_private_key');
  if (!adpToken || !privateKey) {
    const message = field('message') || field('error') || 'Amazon did not return device credentials';
    throw new FionaError(`registerDevice failed: ${message}`, res.status);
  }
  return {
    status: 'registered',
    device: { adpToken, privateKey, deviceSerial, deviceName: field('user_device_name') || deviceName },
  };
}

// --- Signed reads -------------------------------------------------------------

/** Cheap authenticated call used to validate a stored credential. */
export async function fetchSyncMetadata(http: HttpTransport, device: FionaDevice): Promise<string> {
  const body = await fionaGet(http, device, 'todo', '/FionaTodoListProxy/syncMetaData');
  return body.toString('utf8');
}

export interface EbokEntry {
  asin: string;
  title: string;
  author: string | null;
}

/** Parse <meta_data> blocks out of syncMetaData (purchased books; PDOCs are absent). */
export function parseSyncMetadataXml(xmlText: string): EbokEntry[] {
  const doc = new DOMParser().parseFromString(xmlText, 'text/xml');
  const out: EbokEntry[] = [];
  const nodes = doc.getElementsByTagName('meta_data');
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const field = (tag: string): string => {
      const els = node.getElementsByTagName(tag);
      return els[0]?.textContent?.trim() ?? '';
    };
    const asin = field('ASIN');
    const title = field('title');
    if (!asin || !title) continue;
    out.push({ asin, title, author: field('author') || null });
  }
  return out;
}

/** The purchased-book library this device identity is offered (EBOKs only). */
export async function fetchEbokLibrary(http: HttpTransport, device: FionaDevice): Promise<EbokEntry[]> {
  return parseSyncMetadataXml(await fetchSyncMetadata(http, device));
}

/**
 * The book's GUID from a sidecar body. Today's answer is JSON, `{"payload":{"guid":"CR!...:XXXXXXXX",...}}`
 * (seen 2026-12-03); an older, binary form carried it as the first 32 bytes, ASCII, NUL-padded. Taking the
 * first 32 bytes of the JSON gives text such as `{"md5":"78ce...`, which Amazon accepts on a write with
 * HTTP 200 and drops: that was the reason none of the first writes was stored.
 */
export function extractSidecarGuid(buf: Buffer): string | null {
  if (buf[0] === 0x7b /* '{' */) {
    try {
      const guid = (JSON.parse(buf.toString('utf8')) as { payload?: { guid?: unknown }; guid?: unknown });
      const g = guid.payload?.guid ?? guid.guid;
      return typeof g === 'string' && g.trim() ? g.trim() : null;
    } catch {
      return null;
    }
  }
  if (buf.length < 32) return null;
  const guid = buf.subarray(0, 32).toString('ascii').replace(/\0.*$/s, '').trim();
  return guid || null;
}

export async function fetchSidecarGuidFor(
  http: HttpTransport,
  device: FionaDevice,
  asin: string,
  type: FionaContentType
): Promise<string | null> {
  const path = `/FionaCDEServiceEngine/sidecar?type=${encodeURIComponent(type)}&key=${encodeURIComponent(asin)}`;
  let body: Buffer;
  try {
    body = await fionaGet(http, device, 'cde', path);
  } catch (err) {
    // A doc that has never synced has no sidecar (404) — that is not an error for us.
    if (err instanceof FionaError && err.status === 404) return null;
    throw err;
  }
  return extractSidecarGuid(body);
}

export interface LastRead {
  found: boolean;
  /**
   * Where the reader is now: the answer's `most_recent_read` (method MRPR) when it has one, else its `last_read`.
   * Not the furthest position: that one (`furthestPos`) never moves back, so it cannot follow a reader who
   * goes back and cannot confirm a write that does.
   */
  pos: number | null;
  /** The furthest-read position (`last_read`, method FRL), when the answer has it. */
  furthestPos?: number | null;
  /** 'FRL' (furthest read location) on current firmware. */
  method: string | null;
  /** Raw annotation_time_utc attribute, when present. */
  annotationTimeUtc: string | null;
  /** Which device reported this position (position-space diagnostic). */
  sourceDevice: string | null;
}

export function parseLastReadXml(xmlText: string): LastRead {
  const doc = new DOMParser().parseFromString(xmlText, 'text/xml');
  const furthest = doc.getElementsByTagName('last_read')[0];
  const recent = doc.getElementsByTagName('most_recent_read')[0];
  const node = recent ?? furthest;
  if (!node) return { found: false, pos: null, method: null, annotationTimeUtc: null, sourceDevice: null };
  const num = (n: { getAttribute(name: string): string | null } | undefined): number | null => {
    const raw = n?.getAttribute('pos');
    const v = raw != null && raw !== '' ? Number(raw) : NaN;
    return Number.isFinite(v) && v >= 0 ? v : null;
  };
  const attr = (name: string): string | null => node.getAttribute(name);
  return {
    found: true,
    pos: num(node),
    furthestPos: num(furthest),
    method: attr('method'),
    annotationTimeUtc: attr('annotation_time_utc'),
    sourceDevice: attr('source_device'),
  };
}

/** The book's furthest-read annotation, or null when the doc has never synced. */
export async function fetchLastRead(
  http: HttpTransport,
  device: FionaDevice,
  asin: string,
  type: FionaContentType
): Promise<LastRead | null> {
  const guid = await fetchSidecarGuidFor(http, device, asin, type);
  if (!guid) return null;
  const path =
    `/FionaCDEServiceEngine/getAnnotations?filter=last_read&type=${encodeURIComponent(type)}` +
    `&key=${encodeURIComponent(asin)}&guid=${encodeURIComponent(guid)}`;
  const body = await fionaGet(http, device, 'cde', path);
  return parseLastReadXml(body.toString('utf8'));
}

/**
 * The converted book file Amazon delivers to our device identity (MOBI7). Used as
 * the "ruler" that turns a byte-offset position into a fraction. This is the whole
 * book — callers must cache the derived length, never re-download per poll.
 *
 * software_rev claims a Kindle software revision for the delivery check: Amazon
 * 403s (DELIVERY_NOT_SUPPORTED) modern purchases for old registered revisions.
 * The check is against the REGISTERED software version (the request param alone
 * does not unlock delivery — observed 2026-09-23), so this must match the
 * registration claim; both default to the modern app flow's 1221328936.
 * Override with KINDLE_SOFTWARE_REV for experiments.
 */
export function softwareRevision(env: NodeJS.ProcessEnv = process.env): string {
  return env.KINDLE_SOFTWARE_REV ?? '1221328936';
}

export async function fetchContent(
  http: HttpTransport,
  device: FionaDevice,
  asin: string,
  type: FionaContentType
): Promise<Buffer> {
  const path =
    `/FionaCDEServiceEngine/FSDownloadContent?type=${encodeURIComponent(type)}` +
    `&key=${encodeURIComponent(asin)}&is_archived_items=1&software_rev=${device.softwareRev ?? softwareRevision()}`;
  return fionaGet(http, device, 'cde', path);
}
