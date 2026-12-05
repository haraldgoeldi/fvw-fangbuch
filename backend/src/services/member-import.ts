import { XMLParser } from 'fast-xml-parser';
import JSZip from 'jszip';
import { audit, type Actor } from '../audit';
import { HttpError, revokeSessions } from '../authz';
import type { AppContext } from '../context';
import { one, q, tx } from '../db';
import { normalizePhone } from '../integrations/sms';
import { asciiLower, loginNameOf, nameKey, streetKey } from '../member-crypto';

/**
 * Import der Mitgliederliste (Excel .xlsx oder CSV). Jede Zeile = ein Mitglied, das die App nutzen darf.
 * Erkannte Spalten (Überschrift in einer der ersten 10 Zeilen, Gross-/Kleinschreibung egal):
 *   Vorname*, Nachname* (oder «Name»), Strasse* (mit oder ohne Hausnummer), E-Mail, Handy, Mitgliedernummer, Benutzername
 */
export interface MemberRow { row: number; firstName: string; lastName: string; street: string; email: string | null; phone: string | null; memberNo: string | null; login: string | null }

export interface ImportData { headerRow: number; columns: Record<string, string>; rows: MemberRow[]; errors: { row: number; message: string }[] }

const COLS: Record<keyof Omit<MemberRow, 'row'>, string[]> = {
  firstName: ['vorname', 'firstname', 'prenom', 'vornamen'],
  lastName: ['nachname', 'familienname', 'lastname', 'name', 'nom'],
  street: ['strasse', 'strassenr', 'strasseundnr', 'strassehausnummer', 'strasseundhausnummer', 'adresse', 'adresszeile', 'adresse1', 'adresszeile1', 'address', 'str', 'rue'],
  email: ['email', 'emailadresse', 'mail', 'epost', 'emailprivat', 'courriel'],
  phone: ['handy', 'handynummer', 'mobile', 'mobil', 'mobilnummer', 'mobiltelefon', 'natel', 'natelnummer', 'telefonmobil', 'telmobil', 'telefon', 'telefonnummer', 'tel'],
  memberNo: ['mitgliedernummer', 'mitgliednummer', 'mitgliedernr', 'mitgliednr', 'mitglied', 'nr', 'nummer', 'id', 'kontaktid'],
  login: ['benutzername', 'login', 'anmeldename', 'username'],
};
const headKey = (s: string) => asciiLower(s).replace(/[^a-z0-9]/g, '');

// ---------------------------------------------------------------- Datei lesen

function decodeText(buf: Buffer): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^﻿/, ''); } catch { return new TextDecoder('windows-1252').decode(buf); }
}

/** Einfacher CSV-Leser (Trennzeichen ; , oder Tab, Anführungszeichen, Zeilenumbrüche in Feldern). */
export function parseCsv(text: string): string[][] {
  const first = text.split(/\r?\n/, 1)[0] ?? '';
  const sep = [';', '\t', ','].map((s) => [s, first.split(s).length] as const).sort((a, b) => b[1] - a[1])[0][0];
  const rows: string[][] = [];
  let row: string[] = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') quoted = false; else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === sep) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

const colIndex = (ref: string) => [...ref.replace(/\d+$/, '')].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
const textOf = (n: any): string => (n == null ? '' : typeof n === 'object' ? String(n['#text'] ?? '') : String(n));

/** Liest das erste Tabellenblatt einer .xlsx-Datei (ohne externe Excel-Bibliothek). */
export async function parseXlsx(buf: Buffer): Promise<string[][]> {
  let zip: JSZip;
  try { zip = await JSZip.loadAsync(buf); } catch { throw new HttpError(400, 'invalid_file', 'Die Datei ist keine gültige Excel-Datei (.xlsx). Ältere .xls-Dateien bitte in Excel als .xlsx oder CSV speichern.'); }
  const xml = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', parseTagValue: false, trimValues: false,
    isArray: (name) => ['sheet', 'Relationship', 'si', 'r', 'row', 'c'].includes(name) });
  const read = async (path: string) => { const f = zip.file(path); return f ? xml.parse(await f.async('string')) : null; };
  const wb = await read('xl/workbook.xml');
  const rels = await read('xl/_rels/workbook.xml.rels');
  const firstSheet = wb?.workbook?.sheets?.sheet?.[0];
  if (!firstSheet) throw new HttpError(400, 'invalid_file', 'In der Excel-Datei wurde kein Tabellenblatt gefunden.');
  const rel = rels?.Relationships?.Relationship?.find((r: any) => r['@_Id'] === firstSheet['@_r:id']);
  let target = String(rel?.['@_Target'] ?? 'worksheets/sheet1.xml').replace(/^\/?xl\//, '').replace(/^\//, '');
  const sheet = await read(`xl/${target}`);
  const sst = await read('xl/sharedStrings.xml');
  const shared: string[] = (sst?.sst?.si ?? []).map((si: any) => (si.t !== undefined ? textOf(si.t) : (si.r ?? []).map((r: any) => textOf(r.t)).join('')));
  const out: string[][] = [];
  for (const row of sheet?.worksheet?.sheetData?.row ?? []) {
    const r = Number(row['@_r']) - 1;
    const cells: string[] = [];
    (row.c ?? []).forEach((c: any, i: number) => {
      const idx = c['@_r'] ? colIndex(String(c['@_r'])) : i;
      const t = c['@_t'];
      let v = '';
      if (t === 's') v = shared[Number(textOf(c.v))] ?? '';
      else if (t === 'inlineStr') v = c.is?.t !== undefined ? textOf(c.is.t) : (c.is?.r ?? []).map((x: any) => textOf(x.t)).join('');
      else v = textOf(c.v);
      cells[idx] = v;
    });
    out[Number.isFinite(r) && r >= 0 ? r : out.length] = Array.from(cells, (x) => x ?? '');
  }
  return Array.from(out, (x) => x ?? []);
}

export async function readTable(buf: Buffer, filename: string): Promise<string[][]> {
  const isZip = buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b;
  if (isZip || /\.xlsx$/i.test(filename)) return parseXlsx(buf);
  if (/\.xls$/i.test(filename) || (buf[0] === 0xd0 && buf[1] === 0xcf)) throw new HttpError(400, 'invalid_file', 'Alte Excel-Dateien (.xls) werden nicht unterstützt. Bitte in Excel «Speichern unter» → «Excel-Arbeitsmappe (.xlsx)» wählen.');
  return parseCsv(decodeText(buf));
}

/** Spalten erkennen und Zeilen prüfen. */
export function interpret(table: string[][]): ImportData {
  let headerRow = -1;
  let map: Partial<Record<keyof typeof COLS, number>> = {};
  for (let r = 0; r < Math.min(10, table.length) && headerRow < 0; r++) {
    const keys = (table[r] ?? []).map((x) => headKey(String(x ?? '')));
    const m: typeof map = {};
    for (const [field, names] of Object.entries(COLS) as [keyof typeof COLS, string[]][]) {
      // exakte Treffer zuerst (damit «Name» nicht «Vorname» schlägt)
      for (const n of names) { const i = keys.indexOf(n); if (i >= 0 && !Object.values(m).includes(i)) { m[field] = i; break; } }
    }
    if (m.firstName !== undefined && m.lastName !== undefined) { headerRow = r; map = m; }
  }
  if (headerRow < 0) throw new HttpError(400, 'no_header', 'Keine Überschriftenzeile mit «Vorname» und «Nachname» gefunden. Erwartete Spalten: Vorname, Nachname, Strasse, optional E-Mail und Mitgliedernummer.');
  if (map.street === undefined) throw new HttpError(400, 'no_street', 'Die Spalte «Strasse» fehlt. Sie wird für die erste Prüfung bei der Anmeldung gebraucht.');
  const columns: Record<string, string> = {};
  for (const [field, i] of Object.entries(map)) columns[field] = String(table[headerRow][i!]);
  const rows: MemberRow[] = [];
  const errors: ImportData['errors'] = [];
  const cell = (r: string[], f: keyof typeof COLS) => (map[f] === undefined ? '' : String(r[map[f]!] ?? '').trim());
  for (let r = headerRow + 1; r < table.length; r++) {
    const t = table[r] ?? [];
    if (!t.some((x) => String(x ?? '').trim())) continue;
    const row: MemberRow = { row: r + 1, firstName: cell(t, 'firstName'), lastName: cell(t, 'lastName'), street: cell(t, 'street'), email: cell(t, 'email') || null, phone: cell(t, 'phone') || null, memberNo: cell(t, 'memberNo') || null, login: cell(t, 'login') || null };
    const missing = [!row.firstName && 'Vorname', !row.lastName && 'Nachname', !streetKey(row.street) && 'Strasse'].filter(Boolean);
    if (missing.length) { errors.push({ row: row.row, message: `fehlt: ${missing.join(', ')}` }); continue; }
    if (row.email && !/^\S+@\S+\.\S+$/.test(row.email)) { errors.push({ row: row.row, message: `E-Mail «${row.email}» ungültig – Zeile ohne E-Mail übernommen` }); row.email = null; }
    if (row.phone) { const p = normalizePhone(row.phone); if (!p) errors.push({ row: row.row, message: `Handynummer «${row.phone}» nicht erkannt – Zeile ohne Handynummer übernommen` }); row.phone = p; }
    if (row.login && !/^[a-z0-9.-]{3,60}$/.test(asciiLower(row.login))) { errors.push({ row: row.row, message: 'Benutzername ungültig – Standard Vorname.Nachname verwendet' }); row.login = null; }
    rows.push(row);
  }
  return { headerRow: headerRow + 1, columns, rows, errors };
}

// ---------------------------------------------------------------- Abgleich mit der Datenbank

interface Existing { person_id: string; name_key: string; street_key: string | null; member_no: string | null; eligible: boolean; auth_user_id: string | null; login: string; loginKey: string }

export async function importMembers(ctx: AppContext, buf: Buffer, filename: string, opts: { apply: boolean; deactivateMissing: boolean; actor: Actor }) {
  const data = interpret(await readTable(buf, filename));
  const mc = ctx.memberCrypto;
  return tx(ctx.db, async (c) => {
    await c.query('LOCK TABLE member_login IN EXCLUSIVE MODE');
    const existing: Existing[] = (await q<any>(c, `SELECT m.person_id, m.name_key, m.street_key, m.login_key, m.data_enc, p.member_no, p.eligible, p.auth_user_id
      FROM member_login m JOIN person p ON p.id = m.person_id WHERE p.anonymized_at IS NULL`)).map((x) => ({ ...x, loginKey: x.login_key, login: mc.decrypt(x.data_enc).login }));
    const takenLogins = new Map(existing.map((e) => [e.loginKey, e.person_id]));
    const matched = new Set<string>();
    const result = { total: data.rows.length, created: 0, updated: 0, reactivated: 0, deactivated: 0, duplicates: [] as { row: number; login: string; base: string }[], errors: data.errors, columns: data.columns, headerRow: data.headerRow, applied: opts.apply };
    const plan: { row: MemberRow; target: Existing | null; login: string }[] = [];

    for (const row of data.rows) {
      const nk = mc.mac('name', `${nameKey(row.firstName)}|${nameKey(row.lastName)}`);
      const sk = mc.mac('street', streetKey(row.street));
      const free = existing.filter((e) => !matched.has(e.person_id));
      const target = (row.memberNo ? free.find((e) => e.member_no === row.memberNo) : undefined)
        ?? (() => { const same = free.filter((e) => e.name_key === nk && (!row.memberNo || !e.member_no)); return same.length > 1 ? same.find((e) => e.street_key === sk) ?? same[0] : same[0]; })()
        ?? null;
      if (target) matched.add(target.person_id);
      let login = target?.login ?? null;
      if (row.login) {
        const wanted = asciiLower(row.login);
        const owner = takenLogins.get(mc.mac('login', nameKey(wanted)));
        if (!owner || owner === target?.person_id) login = wanted;
      }
      if (!login) {
        const base = loginNameOf(row.firstName, row.lastName);
        login = base;
        for (let n = 2; takenLogins.has(mc.mac('login', nameKey(login))); n++) login = `${base}${n}`;
        if (login !== base) result.duplicates.push({ row: row.row, login, base });
      }
      takenLogins.set(mc.mac('login', nameKey(login)), target?.person_id ?? `neu:${row.row}`);
      plan.push({ row, target, login });
    }
    const missing = existing.filter((e) => !matched.has(e.person_id) && e.eligible);

    for (const { row, target, login } of plan) {
      if (!target) result.created++;
      else if (!target.eligible) result.reactivated++;
      else result.updated++;
    }
    if (opts.deactivateMissing) result.deactivated = missing.length;
    if (!opts.apply) return { ...result, missingCount: missing.length };

    for (const { row, target, login } of plan) {
      const name = `${row.firstName} ${row.lastName}`.trim();
      const enc = mc.encrypt({ firstName: row.firstName, lastName: row.lastName, street: row.street, email: row.email, phone: row.phone, memberNo: row.memberNo, login });
      const keys = [mc.mac('login', nameKey(login)), mc.mac('name', `${nameKey(row.firstName)}|${nameKey(row.lastName)}`), mc.mac('street', streetKey(row.street))];
      if (target) {
        await q(c, `UPDATE person SET display_name=$2, member_no=$3, eligible=true, last_sync_at=now(), updated_at=now() WHERE id=$1`, [target.person_id, name, row.memberNo]);
        await q(c, `UPDATE member_login SET login_key=$2, name_key=$3, street_key=$4, data_enc=$5, imported_at=now(), updated_at=now() WHERE person_id=$1`, [target.person_id, ...keys, enc]);
      } else {
        const p = await one<{ id: string }>(c, `INSERT INTO person(kind, display_name, member_no, eligible, source, last_sync_at) VALUES ('member',$1,$2,true,'import',now()) RETURNING id`, [name, row.memberNo]);
        await q(c, `INSERT INTO member_login(person_id, login_key, name_key, street_key, data_enc) VALUES ($1,$2,$3,$4,$5)`, [p!.id, ...keys, enc]);
      }
    }
    if (opts.deactivateMissing) {
      for (const m of missing) {
        await q(c, `UPDATE person SET eligible=false, updated_at=now() WHERE id=$1`, [m.person_id]);
        await revokeSessions(c, m.auth_user_id);
        await audit(c, opts.actor, 'zugang_entzogen', 'person', m.person_id, { grund: 'nicht mehr in der Mitgliederliste' });
      }
    }
    await audit(c, opts.actor, 'mitgliederliste_importiert', null, null, { datei: filename, zeilen: result.total, neu: result.created, aktualisiert: result.updated, reaktiviert: result.reactivated, gesperrt: result.deactivated, fehler: result.errors.length });
    return { ...result, missingCount: missing.length };
  });
}
