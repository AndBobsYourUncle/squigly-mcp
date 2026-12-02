// Squigly's end-to-end encryption, matching the page's seal()/unseal() exactly.
//
// A room link is  squigly.app/#room=<id>,<key>  where <key> is 16 random bytes, base64url.
// Every shape, the title and every cursor is JSON, optionally deflate-raw compressed (first
// byte 1 = compressed, 0 = plain), then AES-GCM encrypted with a 12-byte random IV and
// additional data 'squigly1|<room>|<kind>|<id>' (kind: e = element, t = title, c = cursor,
// m = group move). The result, IV first, is base64url and cut into 64-character pieces,
// which is the longest string the edge's schema allows. The server only ever sees those.

import { webcrypto } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const subtle = webcrypto.subtle;
const utf8 = new TextEncoder();
const unutf8 = new TextDecoder();

export const ROOM_ID_RE = /^[a-z0-9]{12,32}$/;
export const ROOM_KEY_RE = /^[A-Za-z0-9_-]{22}$/;

export function b64u(bytes) {
  return Buffer.from(bytes).toString('base64url');
}

export function unb64u(s) {
  return new Uint8Array(Buffer.from(s, 'base64url'));
}

/** Random [a-z0-9] id, like the page's randId(). */
export function randId(n) {
  const c = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const a = webcrypto.getRandomValues(new Uint8Array(n));
  let s = '';
  for (let i = 0; i < n; i++) s += c[a[i] % 36];
  return s;
}

export function newRawKey() {
  return b64u(webcrypto.getRandomValues(new Uint8Array(16)));
}

export function importKey(raw) {
  return subtle.importKey('raw', unb64u(raw), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export function aadFor(roomId, kind, id) {
  return 'squigly1|' + roomId + '|' + kind + '|' + id;
}

/** object -> array of <=64-char base64url strings */
export async function seal(key, obj, aad) {
  const plain = utf8.encode(JSON.stringify(obj));
  let flag = 0;
  let packed = plain;
  if (plain.length > 96) {
    const z = deflateRawSync(plain);
    if (z.length < plain.length) {
      flag = 1;
      packed = z;
    }
  }
  const body = new Uint8Array(packed.length + 1);
  body[0] = flag;
  body.set(packed, 1);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8.encode(aad) }, key, body);
  const all = new Uint8Array(12 + ct.byteLength);
  all.set(iv);
  all.set(new Uint8Array(ct), 12);
  const s = b64u(all);
  const out = [];
  for (let i = 0; i < s.length; i += 64) out.push(s.slice(i, i + 64));
  return out;
}

/** array of pieces -> object (throws if the key or binding is wrong) */
export async function unseal(key, chunks, aad) {
  if (!Array.isArray(chunks) || !chunks.length || chunks.length > 16) throw new Error('bad ciphertext');
  const all = unb64u(chunks.join(''));
  if (all.length < 29) throw new Error('short ciphertext');
  const pt = new Uint8Array(
    await subtle.decrypt({ name: 'AES-GCM', iv: all.slice(0, 12), additionalData: utf8.encode(aad) }, key, all.slice(12)),
  );
  const body = pt.slice(1);
  const bytes = pt[0] === 1 ? inflateRawSync(body) : body;
  return JSON.parse(unutf8.decode(bytes));
}

/** Pulls the room id and key out of a squigly link (or a bare 'room=<id>,<key>'). */
export function parseRoomLink(link) {
  const s = String(link || '').trim();
  const m = /room=([a-z0-9]{12,32}),([A-Za-z0-9_-]{22})/.exec(s);
  if (!m) return null;
  return { roomId: m[1], rawKey: m[2] };
}
