import JSZip from 'jszip';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { q } from '../src/db';
import { hashPassword, loginNameOf, nameKey, streetKey, verifyPassword } from '../src/member-crypto';
import { normalizePhone } from '../src/integrations/sms';
import { interpret, parseCsv, parseXlsx } from '../src/services/member-import';
import { api, login, setup, type T } from './helpers';

let t: T;
let admin: string;
beforeAll(async () => {
  t = await setup();
  admin = await login(t, 'vorstand@demo.fvw.invalid');
}, 120_000);
afterAll(async () => { await t?.ctx.db.end(); });

/** Kleine echte .xlsx-Datei (gemeinsame Zeichenketten + eine Zahl), wie Excel sie speichert. */
async function makeXlsx(rows: (string | number)[][]): Promise<Buffer> {
  const strings: string[] = [];
  const si = (s: string) => { let i = strings.indexOf(s); if (i < 0) { strings.push(s); i = strings.length - 1; } return i; };
  const col = (i: number) => String.fromCharCode(65 + i);
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const sheet = rows.map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => typeof v === 'number'
    ? `<c r="${col(ci)}${ri + 1}"><v>${v}</v></c>` : `<c r="${col(ci)}${ri + 1}" t="s"><v>${si(v)}</v></c>`).join('')}</row>`).join('');
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>');
  zip.file('xl/workbook.xml', '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Mitglieder" sheetId="1" r:id="rId1"/></sheets></workbook>');
  zip.file('xl/_rels/workbook.xml.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>');
  zip.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheet}</sheetData></worksheet>`);
  zip.file('xl/sharedStrings.xml', `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${strings.map((s) => `<si><t xml:space="preserve">${esc(s)}</t></si>`).join('')}</sst>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function upload(buf: Buffer, name: string, apply: boolean, deactivateMissing = true) {
  const form = new FormData();
  form.set('file', new File([new Uint8Array(buf)], name));
  form.set('apply', String(apply));
  form.set('deactivateMissing', String(deactivateMissing));
  const res = await t.app.request('/api/admin/members/import', { method: 'POST', headers: { Authorization: `Bearer ${admin}` }, body: form });
  return { status: res.status, data: await res.json() as any };
}
const post = (path: string, body: unknown, token: string | null = null) => api(t, token, `/api${path}`, { body });

const LIST = [
  ['Mitgliederliste FVW 2027'],
  ['Vorname', 'Nachname', 'Strasse', 'E-Mail', 'Mitglieder-Nr.', 'Handy'],
  ['Hans', 'Müller', 'Bahnhofstrasse 12a', 'hans.mueller@beispiel.invalid', 101, ''],
  ['Anna', 'Keller', 'Im Feld 3', '', 102, '079 123 45 67'],
  ['Hans', 'Müller', 'Seestrasse 1', '', 103, ''],
  ['', 'Ohnevorname', 'Weg 1', '', 104, ''],
];

describe('Hilfsfunktionen', () => {
  it('normalisiert Namen und Strassen tolerant', () => {
    expect(loginNameOf('Hans-Peter', 'Müller von Arx')).toBe('hans-peter.muellervonarx');
    expect(nameKey('Hans.Müller')).toBe(nameKey('hans.mueller'));
    expect(nameKey('Hans.Müller')).toBe(nameKey('HANS.MULLER'));
    expect(streetKey('Bahnhofstr. 12a')).toBe(streetKey('bahnhofstrasse'));
    expect(streetKey('Bahnhofstraße 7')).toBe(streetKey('Bahnhof Strasse'));
    expect(streetKey('Im Feld 3')).toBe('imfeld');
    expect(['079 123 45 67', '+41 79 123 45 67', '0041791234567', '791234567', '41791234567'].map(normalizePhone)).toEqual(Array(5).fill('+41791234567'));
    expect(normalizePhone('123')).toBeNull();
  });
  it('Kennwort-Hash ist gesalzen, einweg und prüfbar', async () => {
    const a = await hashPassword('Forelle-im-Kanal');
    const b = await hashPassword('Forelle-im-Kanal');
    expect(a).not.toBe(b);
    expect(a.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('Forelle-im-Kanal', a)).toBe(true);
    expect(await verifyPassword('forelle-im-kanal', a)).toBe(false);
  });
  it('liest CSV mit Semikolon und Excel-Datei', async () => {
    expect(parseCsv('Vorname;Nachname;Strasse\r\n"Anna";"Keller; jun.";Im Feld 3\r\n')).toEqual([['Vorname', 'Nachname', 'Strasse'], ['Anna', 'Keller; jun.', 'Im Feld 3']]);
    const table = await parseXlsx(await makeXlsx(LIST));
    const d = interpret(table);
    expect(d.headerRow).toBe(2);
    expect(d.rows).toHaveLength(3);
    expect(d.rows[0]).toMatchObject({ firstName: 'Hans', lastName: 'Müller', street: 'Bahnhofstrasse 12a', memberNo: '101' });
    expect(d.errors).toEqual([{ row: 6, message: 'fehlt: Vorname' }]);
  });
});

describe('Import der Mitgliederliste', () => {
  it('Vorschau ändert nichts, Import legt Mitglieder verschlüsselt an', async () => {
    const xlsx = await makeXlsx(LIST);
    const pre = await upload(xlsx, 'mitglieder.xlsx', false);
    expect(pre.status).toBe(200);
    expect(pre.data).toMatchObject({ applied: false, total: 3, created: 3 });
    expect(pre.data.duplicates).toEqual([{ row: 5, login: 'hans.mueller2', base: 'hans.mueller' }]);
    expect((await q(t.ctx.db, 'SELECT count(*)::int AS n FROM member_login'))[0].n).toBe(0);

    const res = await upload(xlsx, 'mitglieder.xlsx', true);
    expect(res.data).toMatchObject({ applied: true, created: 3 });
    const rows = await q<any>(t.ctx.db, 'SELECT m.*, p.display_name FROM member_login m JOIN person p ON p.id=m.person_id');
    expect(rows).toHaveLength(3);
    const raw = JSON.stringify(rows.map(({ display_name, ...r }) => r));
    // In member_login steht nichts im Klartext
    for (const s of ['Bahnhofstrasse', 'hans.mueller', 'beispiel.invalid', 'Keller', 'Feld']) expect(raw).not.toContain(s);
  });

  it('Admin sieht Benutzernamen und Kennwort-Status', async () => {
    const r = await api(t, admin, '/api/admin/persons');
    const hans = r.data.persons.filter((p: any) => p.memberLogin?.login?.startsWith('hans.mueller'));
    expect(hans.map((p: any) => p.memberLogin.login).sort()).toEqual(['hans.mueller', 'hans.mueller2']);
    expect(hans[0].memberLogin.passwordSetAt).toBeNull();
  });

  it('erneuter Import erkennt bestehende Mitglieder und sperrt fehlende', async () => {
    const res = await upload(await makeXlsx(LIST.filter((r) => r[1] !== 'Keller')), 'neu.xlsx', true);
    expect(res.data).toMatchObject({ created: 0, updated: 2, deactivated: 1, duplicates: [] });
    const anna = await q<any>(t.ctx.db, `SELECT eligible FROM person WHERE display_name='Anna Keller'`);
    expect(anna[0].eligible).toBe(false);
    // wieder aufnehmen
    const back = await upload(await makeXlsx(LIST), 'mitglieder.xlsx', true);
    expect(back.data).toMatchObject({ created: 0, reactivated: 1 });
  });

  it('lehnt Dateien ohne Strassen-Spalte verständlich ab', async () => {
    const res = await upload(Buffer.from('Vorname;Nachname\nA;B\n'), 'x.csv', false);
    expect(res.status).toBe(400);
    expect(res.data.message).toContain('Strasse');
  });
});

describe('Anmeldung mit Vorname.Nachname', () => {
  let token: string;
  it('falsche Strasse wird abgelehnt, ohne zu verraten ob der Name existiert', async () => {
    const a = await post('/auth/member/verify-street', { login: 'hans.mueller', street: 'Seestrasse' });
    const b = await post('/auth/member/verify-street', { login: 'nie.mand', street: 'Seestrasse' });
    expect(a.status).toBe(400);
    expect(b.status).toBe(400);
    expect(a.data.message).toBe(b.data.message);
  });
  it('vor dem Kennwort-Setzen ist keine Anmeldung möglich', async () => {
    const r = await post('/auth/member/login', { login: 'hans.mueller', password: 'irgendwas123' });
    expect(r.data.error).toBe('password_not_set');
  });
  const mailCode = async (to: string) => {
    const mails = (await api(t, null, `/api/demo/mailbox?email=${encodeURIComponent(to)}`)).data;
    return /lautet: (\d{6})/.exec(mails[0].body)![1];
  };
  it('Strasse ohne Nummer prüfen, Code aus der E-Mail, Kennwort setzen, App nutzen', async () => {
    const s = await post('/auth/member/verify-street', { login: 'Hans.Müller', street: 'bahnhofstr.' });
    expect(s.status).toBe(200);
    expect(s.data).toMatchObject({ next: 'code', channel: 'email', firstName: 'Hans', hint: 'h…@b….invalid' });
    const code = await mailCode('hans.mueller@beispiel.invalid');
    // ohne Code geht nichts
    expect((await post('/auth/member/reset', { login: 'hans.mueller', code: '123456', password: 'Aesche&Aal2027' })).status).toBe(400);
    const weak = await post('/auth/member/reset', { login: 'hans.mueller', code, password: 'mueller99' });
    expect(weak.data.error).toBe('weak_password');
    const ok = await post('/auth/member/reset', { login: 'hans.mueller', code, password: 'Aesche&Aal2027', device: 'test' });
    expect(ok.status).toBe(200);
    token = ok.data.token;
    const boot = await api(t, token, '/api/app/bootstrap');
    expect(boot.status).toBe(200);
    expect(boot.data.me.displayName).toBe('Hans Müller');
    const stored = await q<any>(t.ctx.db, `SELECT password_hash FROM member_login WHERE password_hash IS NOT NULL`);
    expect(stored).toHaveLength(1);
    expect(stored[0].password_hash).not.toContain('Aesche');
  });
  it('Strassen-Prüfung ist danach gesperrt; Anmeldung mit Kennwort', async () => {
    const s = await post('/auth/member/verify-street', { login: 'hans.mueller', street: 'Bahnhofstrasse' });
    expect(s.status).toBe(409);
    expect((await post('/auth/member/login', { login: 'hans.mueller', password: 'falsch-falsch' })).status).toBe(400);
    const r = await post('/auth/member/login', { login: 'HANS.MUELLER', password: 'Aesche&Aal2027' });
    expect(r.status).toBe(200);
  });
  it('ohne E-Mail in der Liste: Code vom Vorstand für die erste Anmeldung; danach Sperre nach 5 Fehlversuchen', async () => {
    const s = await post('/auth/member/verify-street', { login: 'hans.mueller2', street: 'Seestrasse 1' });
    expect(s.data).toMatchObject({ next: 'vorstand' });
    const pid = (await q<any>(t.ctx.db, `SELECT id FROM person WHERE display_name='Hans Müller' AND member_no='103'`))[0].id;
    const c = await api(t, admin, `/api/admin/persons/${pid}/password-reset`, { body: {} });
    expect(c.data.login).toBe('hans.mueller2');
    expect((await post('/auth/member/reset', { login: 'hans.mueller2', code: c.data.code, password: 'Barsch-am-See-1' })).status).toBe(200);
    for (let i = 0; i < 5; i++) await post('/auth/member/login', { login: 'hans.mueller2', password: `falsch-${i}-xyz` });
    const r = await post('/auth/member/login', { login: 'hans.mueller2', password: 'Barsch-am-See-1' });
    expect(r.status).toBe(429);
    await q(t.ctx.db, `UPDATE member_login SET locked_until=NULL`);
  });
  it('mit SMS-Anbieter: Code für die erste Anmeldung geht per SMS an das Handy', async () => {
    (t.ctx.cfg as any).SMS_MODE = 'draft';
    try {
      const s = await post('/auth/member/verify-street', { login: 'anna.keller', street: 'Im Feld' });
      expect(s.data).toMatchObject({ next: 'code', channel: 'sms', hint: '+41 … 67' });
      const sms = await q<any>(t.ctx.db, `SELECT body FROM mail_outbox WHERE kind='sms' AND to_addr='+41791234567' ORDER BY created_at DESC LIMIT 1`);
      const code = /lautet (\d{6})/.exec(sms[0].body)![1];
      expect((await post('/auth/member/reset', { login: 'anna.keller', code, password: 'Egli-im-Netz-77' })).status).toBe(200);
    } finally { (t.ctx.cfg as any).SMS_MODE = 'off'; }
  });
  it('Kennwort vergessen: Code per E-Mail, altes Kennwort danach ungültig, andere Geräte abgemeldet', async () => {
    const f = await post('/auth/member/forgot', { login: 'hans.mueller' });
    const g = await post('/auth/member/forgot', { login: 'nie.mand' });
    expect(f.data.message).toBe(g.data.message);
    const mails = (await api(t, null, `/api/demo/mailbox?email=${encodeURIComponent('hans.mueller@beispiel.invalid')}`)).data;
    const code = /lautet: (\d{6})/.exec(mails[0].body)![1];
    expect((await post('/auth/member/reset', { login: 'hans.mueller', code: '000000', password: 'Neues-Kennwort-42' })).status).toBe(400);
    const r = await post('/auth/member/reset', { login: 'hans.mueller', code, password: 'Neues-Kennwort-42' });
    expect(r.status).toBe(200);
    expect((await api(t, token, '/api/app/bootstrap')).status).toBe(401);
    expect((await post('/auth/member/login', { login: 'hans.mueller', password: 'Aesche&Aal2027' })).status).toBe(400);
    expect((await post('/auth/member/login', { login: 'hans.mueller', password: 'Neues-Kennwort-42' })).status).toBe(200);
    expect((await post('/auth/member/reset', { login: 'hans.mueller', code, password: 'Nochmal-anders-1' })).status).toBe(400);
  });
  it('Mitglied ohne E-Mail: Rücksetz-Code vom Vorstand', async () => {
    const anna = await q<any>(t.ctx.db, `SELECT id FROM person WHERE display_name='Anna Keller'`);
    const r = await api(t, admin, `/api/admin/persons/${anna[0].id}/password-reset`, { body: {} });
    expect(r.data).toMatchObject({ login: 'anna.keller', validDays: 7 });
    const ok = await post('/auth/member/reset', { login: 'anna.keller', code: r.data.code.toLowerCase(), password: 'Hecht-im-Teich-9' });
    expect(ok.status).toBe(200);
  });
  it('gesperrte (nicht mehr gelistete) Mitglieder können sich nicht anmelden', async () => {
    await upload(await makeXlsx(LIST.filter((r) => r[1] !== 'Keller')), 'neu.xlsx', true);
    expect((await post('/auth/member/login', { login: 'anna.keller', password: 'Hecht-im-Teich-9' })).status).toBe(400);
  });
});
