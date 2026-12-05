import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import type { Config } from './config';

/**
 * Schutz der importierten Mitgliederdaten und der Kennwörter.
 *
 * - Mitgliederdaten (Vorname, Nachname, Strasse, E-Mail, Benutzername) liegen mit AES-256-GCM verschlüsselt
 *   in der Datenbank. Der Schlüssel steht nur in der Server-Umgebung (MEMBER_DATA_KEY), nie in der Datenbank.
 * - Für das Wiederfinden (Benutzername, Strasse) speichert der Server nur einen HMAC-Wert. Ohne den Schlüssel
 *   lässt sich daraus weder Name noch Strasse zurückrechnen oder durchprobieren.
 * - Kennwörter werden NICHT verschlüsselt, sondern mit scrypt gehasht (Einweg, langsam, speicherintensiv,
 *   eigenes Salt pro Kennwort). Auch der Verein kann ein Kennwort nicht zurücklesen.
 */
export class MemberCrypto {
  private encKey: Buffer;
  private macKey: Buffer;

  constructor(cfg: Pick<Config, 'MEMBER_DATA_KEY' | 'BETTER_AUTH_SECRET'>) {
    let master: Buffer;
    if (cfg.MEMBER_DATA_KEY) {
      master = Buffer.from(cfg.MEMBER_DATA_KEY, 'base64');
      if (master.length < 32) throw new Error('MEMBER_DATA_KEY muss mindestens 32 Byte (base64) lang sein.');
    } else {
      // Rückfall für Entwicklung: aus BETTER_AUTH_SECRET abgeleitet. Docker erzeugt immer einen eigenen Schlüssel.
      master = Buffer.from(cfg.BETTER_AUTH_SECRET, 'utf8');
    }
    this.encKey = Buffer.from(hkdfSync('sha256', master, 'fvw-member-data', 'enc-v1', 32));
    this.macKey = Buffer.from(hkdfSync('sha256', master, 'fvw-member-data', 'mac-v1', 32));
  }

  encrypt(obj: unknown): string {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.encKey, iv);
    const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
    return `v1.${iv.toString('base64url')}.${c.getAuthTag().toString('base64url')}.${ct.toString('base64url')}`;
  }

  decrypt<T = any>(s: string): T {
    const [v, iv, tag, ct] = s.split('.');
    if (v !== 'v1') throw new Error('Unbekanntes Verschlüsselungsformat');
    const d = createDecipheriv('aes-256-gcm', this.encKey, Buffer.from(iv, 'base64url'));
    d.setAuthTag(Buffer.from(tag, 'base64url'));
    return JSON.parse(Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8'));
  }

  /** Suchwert (HMAC) – gleiche Eingabe ergibt gleichen Wert, ist aber ohne Schlüssel nicht umkehrbar. */
  mac(kind: string, value: string): string {
    return createHmac('sha256', this.macKey).update(`${kind}\0${value}`).digest('base64url');
  }
}

// ---------------------------------------------------------------- Kennwort-Hash (scrypt)

const SCRYPT = { N: 2 ** 15, r: 8, p: 1, keyLen: 32 };
function scrypt(pw: string, salt: Buffer, N: number, r: number, p: number, keyLen: number): Promise<Buffer> {
  return new Promise((res, rej) => scryptCb(pw.normalize('NFC'), salt, keyLen, { N, r, p, maxmem: 128 * N * r * 2 }, (e, k) => (e ? rej(e) : res(k))));
}

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const { N, r, p, keyLen } = SCRYPT;
  const k = await scrypt(pw, salt, N, r, p, keyLen);
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64url')}$${k.toString('base64url')}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, N, r, p, salt, hash] = stored.split('$');
  if (alg !== 'scrypt') return false;
  const expected = Buffer.from(hash, 'base64url');
  const k = await scrypt(pw, Buffer.from(salt, 'base64url'), Number(N), Number(r), Number(p), expected.length);
  return timingSafeEqual(k, expected);
}

/** Gleich lange Rechenzeit, wenn es den Benutzer nicht gibt (verrät nicht, ob ein Name existiert). */
let dummyHash: Promise<string> | null = null;
export async function burnPasswordTime(pw: string) {
  dummyHash ??= hashPassword('dummy-kennwort-zum-zeitausgleich');
  await verifyPassword(pw, await dummyHash);
}

// ---------------------------------------------------------------- Normalisierung

/** Kleinbuchstaben ohne Akzente; ä/ö/ü → ae/oe/ue, ß → ss. Für lesbare Benutzernamen. */
export function asciiLower(s: string): string {
  return s.normalize('NFC').toLowerCase().trim()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .normalize('NFD').replace(/[̀-ͯ]/g, '');
}

/** Lesbarer Benutzername «vorname.nachname» (ohne Leer- und Sonderzeichen, Bindestrich bleibt). */
export function loginNameOf(firstName: string, lastName: string): string {
  const part = (x: string) => asciiLower(x).replace(/[^a-z0-9-]+/g, '').replace(/^-+|-+$/g, '');
  return `${part(firstName)}.${part(lastName)}`;
}

/**
 * Vergleichsschlüssel für Namen: tolerant gegenüber Gross-/Kleinschreibung, Umlaut-Schreibweisen
 * (Müller = Mueller = Muller), Akzenten, Leerzeichen und Bindestrichen.
 */
export function nameKey(s: string): string {
  return asciiLower(s).replace(/ae/g, 'a').replace(/oe/g, 'o').replace(/ue/g, 'u').replace(/[^a-z0-9.]+/g, '');
}

/** Vergleichsschlüssel für die Strasse ohne Hausnummer: «Bahnhofstr. 12a» = «bahnhofstrasse». */
export function streetKey(s: string): string {
  let x = asciiLower(s);
  const firstDigit = x.search(/\d/);
  if (firstDigit > 0) x = x.slice(0, firstDigit).trim();
  x = x.replace(/str\.(?=\s|$)/g, 'strasse').replace(/str$/, 'strasse');
  return x.replace(/ae/g, 'a').replace(/oe/g, 'o').replace(/ue/g, 'u').replace(/[^a-z]+/g, '');
}
