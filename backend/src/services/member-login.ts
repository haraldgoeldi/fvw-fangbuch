import { randomInt } from 'node:crypto';
import { audit, type Actor } from '../audit';
import { HttpError, revokeSessions } from '../authz';
import type { AppContext } from '../context';
import { one, q } from '../db';
import { burnPasswordTime, hashPassword, nameKey, streetKey, verifyPassword } from '../member-crypto';
import { rateLimit, sha256 } from './accounts';

/**
 * Anmeldung für Mitglieder aus der importierten Mitgliederliste:
 *  1. Erstes Mal: Benutzername (Vorname.Nachname) + Strasse ohne Hausnummer
 *  2. Code an die E-Mail aus der Mitgliederliste (ohne E-Mail: Code vom Vorstand)
 *  3. Code + neues Kennwort → angemeldet
 *  3. Danach: Benutzername + Kennwort
 *  Kennwort vergessen: Code per E-Mail (falls in der Liste) oder Rücksetz-Code vom Vorstand.
 */

const MAX_FAILS = 5;
const LOCK_MINUTES = 15;
const RESET_MAIL_MINUTES = 30;
const RESET_ADMIN_DAYS = 7;
export const MIN_PASSWORD = 8;

const GENERIC_LOGIN = 'Benutzername oder Kennwort ist falsch.';
const GENERIC_STREET = 'Benutzername oder Strasse stimmen nicht mit der Mitgliederliste überein.';

interface Row { person_id: string; data_enc: string; street_key: string | null; password_hash: string | null; failed_attempts: number; locked_until: string | null;
  reset_code_hash: string | null; reset_expires_at: string | null; reset_attempts: number;
  eligible: boolean; anonymized_at: string | null; auth_user_id: string | null; display_name: string }

async function findByLogin(ctx: AppContext, login: string): Promise<Row | null> {
  const key = ctx.memberCrypto.mac('login', nameKey(login));
  const r = await one<Row>(ctx.db, `SELECT m.*, p.eligible, p.anonymized_at, p.auth_user_id, p.display_name FROM member_login m JOIN person p ON p.id = m.person_id WHERE m.login_key = $1`, [key]);
  return r && r.eligible && !r.anonymized_at ? r : null;
}

function assertNotLocked(ctx: AppContext, r: Row) {
  if (r.locked_until && new Date(r.locked_until) > ctx.now()) {
    throw new HttpError(429, 'locked', `Zu viele Fehlversuche. Bitte in ${LOCK_MINUTES} Minuten erneut versuchen.`);
  }
}

async function fail(ctx: AppContext, r: Row) {
  const n = r.failed_attempts + 1;
  if (n >= MAX_FAILS) await q(ctx.db, `UPDATE member_login SET failed_attempts=0, locked_until=now() + ($2 || ' minutes')::interval WHERE person_id=$1`, [r.person_id, String(LOCK_MINUTES)]);
  else await q(ctx.db, `UPDATE member_login SET failed_attempts=$2 WHERE person_id=$1`, [r.person_id, n]);
}

export function checkPasswordRules(pw: string, ctxWords: string[] = []) {
  if (pw.length < MIN_PASSWORD) throw new HttpError(400, 'weak_password', `Das Kennwort muss mindestens ${MIN_PASSWORD} Zeichen lang sein.`);
  if (pw.length > 200) throw new HttpError(400, 'weak_password', 'Das Kennwort ist zu lang (höchstens 200 Zeichen).');
  const k = nameKey(pw);
  if (ctxWords.some((w) => w && w.length >= 3 && k.includes(w)) || /^(.)\1+$/.test(pw) || /^(12345678|passwort|password|kennwort|fischen|petri ?heil)/i.test(pw)) {
    throw new HttpError(400, 'weak_password', 'Dieses Kennwort ist zu leicht zu erraten. Bitte nicht den eigenen Namen oder die Strasse verwenden.');
  }
}

async function createSessionFor(ctx: AppContext, r: Row, how: string, device: string | null) {
  const authCtx = await ctx.auth.$context;
  let userId = r.auth_user_id;
  if (!userId) {
    const email = `${r.person_id}@mitglied.fvw.invalid`;
    const existing = await authCtx.internalAdapter.findUserByEmail(email);
    const user = existing?.user ?? (await authCtx.internalAdapter.createUser({ email, name: '', emailVerified: true }, { method: 'member-password' } as any));
    userId = user.id;
    await q(ctx.db, 'UPDATE person SET auth_user_id = NULL WHERE auth_user_id = $1 AND id <> $2', [userId, r.person_id]);
    await q(ctx.db, 'UPDATE person SET auth_user_id = $2, updated_at = now() WHERE id = $1', [r.person_id, userId]);
  }
  const session = await authCtx.internalAdapter.createSession(userId!);
  await audit(ctx.db, { personId: r.person_id, label: r.display_name }, 'anmeldung', 'person', r.person_id, { geraet: device, art: how });
  return { token: session.token as string };
}

/** Gibt es überhaupt importierte Mitglieder? (App zeigt dann die Anmeldung mit Benutzername zuerst.) */
export async function memberLoginEnabled(ctx: AppContext) {
  return !!(await one(ctx.db, `SELECT 1 FROM member_login LIMIT 1`));
}

// ---------------------------------------------------------------- Anmelden

export async function loginWithPassword(ctx: AppContext, login: string, password: string, device: string | null) {
  rateLimit('pwlogin', ctx.cfg.DEMO_MODE ? 2000 : 300, 15 * 60_000);
  rateLimit(`pwlogin:${nameKey(login)}`, ctx.cfg.DEMO_MODE ? 200 : 20, 15 * 60_000);
  const r = await findByLogin(ctx, login);
  if (!r || !r.password_hash) {
    await burnPasswordTime(password);
    if (r && !r.password_hash) throw new HttpError(400, 'password_not_set', 'Für dieses Konto ist noch kein Kennwort gesetzt. Bitte zuerst «Erstes Mal anmelden» wählen.');
    throw new HttpError(400, 'invalid_login', GENERIC_LOGIN);
  }
  assertNotLocked(ctx, r);
  if (!(await verifyPassword(password, r.password_hash))) {
    await fail(ctx, r);
    throw new HttpError(400, 'invalid_login', GENERIC_LOGIN);
  }
  await q(ctx.db, `UPDATE member_login SET failed_attempts=0, locked_until=NULL WHERE person_id=$1`, [r.person_id]);
  return createSessionFor(ctx, r, 'kennwort', device);
}

// ---------------------------------------------------------------- Erstes Mal: Strasse prüfen, Kennwort setzen

export async function verifyStreet(ctx: AppContext, login: string, street: string) {
  rateLimit('street', ctx.cfg.DEMO_MODE ? 2000 : 100, 15 * 60_000);
  rateLimit(`street:${nameKey(login)}`, ctx.cfg.DEMO_MODE ? 200 : 10, 15 * 60_000);
  const r = await findByLogin(ctx, login);
  if (!r) throw new HttpError(400, 'invalid_street', GENERIC_STREET);
  assertNotLocked(ctx, r);
  if (!r.street_key || ctx.memberCrypto.mac('street', streetKey(street)) !== r.street_key) {
    await fail(ctx, r);
    throw new HttpError(400, 'invalid_street', GENERIC_STREET);
  }
  if (r.password_hash) {
    throw new HttpError(409, 'password_already_set', 'Für dieses Konto ist schon ein Kennwort gesetzt. Bitte normal anmelden oder «Kennwort vergessen» wählen.');
  }
  await q(ctx.db, `UPDATE member_login SET failed_attempts=0, locked_until=NULL WHERE person_id=$1`, [r.person_id]);
  const d = ctx.memberCrypto.decrypt(r.data_enc);
  // Zweite Prüfung: Code an das Handy (SMS, sobald ein Anbieter eingerichtet ist), sonst an die E-Mail aus der
  // Mitgliederliste. Ohne beides stellt der Vorstand den Code aus.
  const channel = ctx.sms.enabled && d.phone ? 'sms' : d.email ? 'email' : null;
  if (!channel) return { next: 'vorstand' as const, firstName: d.firstName as string };
  await sendCode(ctx, r.person_id, d, 'erstanmeldung', channel);
  return { next: 'code' as const, channel, firstName: d.firstName as string, hint: channel === 'sms' ? maskPhone(d.phone) : maskEmail(d.email), validMinutes: RESET_MAIL_MINUTES };
}
const maskPhone = (p: string) => `${p.slice(0, 3)} … ${p.slice(-2)}`;

const maskEmail = (e: string) => e.replace(/^(.)[^@]*(@.).*?(\.[^.]+)$/, '$1…$2…$3');

async function sendCode(ctx: AppContext, personId: string, d: any, purpose: 'erstanmeldung' | 'zuruecksetzen', channel: 'sms' | 'email' = 'email') {
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  await q(ctx.db, `UPDATE member_login SET reset_code_hash=$2, reset_expires_at=now() + ($3 || ' minutes')::interval, reset_attempts=0 WHERE person_id=$1`,
    [personId, sha256(code), String(RESET_MAIL_MINUTES)]);
  const first = purpose === 'erstanmeldung';
  if (channel === 'sms') {
    await ctx.sms.send(d.phone, `Fangbuch FV Werdenberg: Ihr Code ${first ? 'für die erste Anmeldung' : 'zum Zurücksetzen des Kennworts'} lautet ${code} (${RESET_MAIL_MINUTES} Min. gültig).`,
      { purpose: first ? 'first_login' : 'password_reset', personId });
    return;
  }
  await ctx.mail.send({ kind: 'kennwort', to: d.email,
    subject: first ? 'Ihr Code für die erste Anmeldung – Fangbuch-App' : 'Kennwort zurücksetzen – Fangbuch-App',
    body: `Grüezi ${d.firstName}\n\n${first ? 'Ihr Code für die erste Anmeldung in der Fangbuch-App' : 'Ihr Code zum Zurücksetzen des Kennworts'} lautet: ${code}\n\nBenutzername: ${d.login}\nDer Code ist ${RESET_MAIL_MINUTES} Minuten gültig. Falls Sie das nicht angefordert haben, können Sie diese Nachricht ignorieren${first ? '' : '; Ihr Kennwort bleibt unverändert'}.\n\nFischereiverein Werdenberg`,
    related: { purpose: first ? 'first_login' : 'password_reset', personId } });
}

// ---------------------------------------------------------------- Kennwort vergessen

/** Schickt einen Code an die E-Mail aus der Mitgliederliste. Antwort verrät nicht, ob es den Namen gibt. */
export async function requestPasswordReset(ctx: AppContext, login: string) {
  rateLimit('reset', ctx.cfg.DEMO_MODE ? 2000 : 50, 15 * 60_000);
  rateLimit(`reset:${nameKey(login)}`, ctx.cfg.DEMO_MODE ? 200 : 3, 15 * 60_000);
  const r = await findByLogin(ctx, login);
  const d = r ? ctx.memberCrypto.decrypt(r.data_enc) : null;
  let sent = false;
  const channel = d && ctx.sms.enabled && d.phone ? 'sms' : d?.email ? 'email' : null;
  if (r && channel) {
    await sendCode(ctx, r.person_id, d, 'zuruecksetzen', channel);
    sent = true;
  }
  return { sent };
}

/** Vorstand erzeugt einen Rücksetz-Code (für Mitglieder ohne E-Mail). Das bisherige Kennwort gilt bis zur Verwendung weiter. */
export async function adminResetCode(ctx: AppContext, personId: string, actor: Actor) {
  const r = await one<any>(ctx.db, `SELECT m.person_id, m.data_enc FROM member_login m JOIN person p ON p.id=m.person_id WHERE m.person_id=$1 AND p.eligible AND p.anonymized_at IS NULL`, [personId]);
  if (!r) throw new HttpError(404, 'not_found', 'Mitglied aus der Mitgliederliste nicht gefunden (oder gesperrt).');
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 8; i++) code += alphabet[randomInt(alphabet.length)];
  await q(ctx.db, `UPDATE member_login SET reset_code_hash=$2, reset_expires_at=now() + ($3 || ' days')::interval, reset_attempts=0 WHERE person_id=$1`,
    [personId, sha256(code), String(RESET_ADMIN_DAYS)]);
  await audit(ctx.db, actor, 'kennwort_ruecksetzcode_erstellt', 'person', personId, { gueltigTage: RESET_ADMIN_DAYS });
  return { code, validDays: RESET_ADMIN_DAYS, login: ctx.memberCrypto.decrypt(r.data_enc).login as string };
}

export async function resetPassword(ctx: AppContext, login: string, code: string, password: string, device: string | null) {
  rateLimit('resetpw', ctx.cfg.DEMO_MODE ? 2000 : 100, 15 * 60_000);
  const r = await findByLogin(ctx, login);
  const invalid = new HttpError(400, 'invalid_code', 'Der Code ist ungültig oder abgelaufen.');
  if (!r || !r.reset_code_hash || !r.reset_expires_at || new Date(r.reset_expires_at) <= ctx.now()) throw invalid;
  if (r.reset_attempts >= 5) {
    await q(ctx.db, `UPDATE member_login SET reset_code_hash=NULL, reset_expires_at=NULL WHERE person_id=$1`, [r.person_id]);
    throw invalid;
  }
  if (sha256(code.trim().toUpperCase()) !== r.reset_code_hash) {
    await q(ctx.db, `UPDATE member_login SET reset_attempts = reset_attempts + 1 WHERE person_id=$1`, [r.person_id]);
    throw invalid;
  }
  const d = ctx.memberCrypto.decrypt(r.data_enc);
  checkPasswordRules(password, [nameKey(d.firstName), nameKey(d.lastName), streetKey(d.street)]);
  await q(ctx.db, `UPDATE member_login SET password_hash=$2, password_set_at=now(), reset_code_hash=NULL, reset_expires_at=NULL, reset_attempts=0,
    failed_attempts=0, locked_until=NULL, updated_at=now() WHERE person_id=$1`, [r.person_id, await hashPassword(password)]);
  // Alle anderen Geräte abmelden (falls jemand das alte Kennwort kannte)
  await revokeSessions(ctx.db, r.auth_user_id);
  const wasSet = !!r.password_hash;
  await audit(ctx.db, { personId: r.person_id, label: r.display_name }, wasSet ? 'kennwort_zurueckgesetzt' : 'kennwort_gesetzt', 'person', r.person_id, null);
  return createSessionFor(ctx, r, wasSet ? 'kennwort_zurueckgesetzt' : 'kennwort_eingerichtet', device);
}

/** Für die Admin-Übersicht: entschlüsselte Liste (nur für Berechtigte). */
export async function memberLoginInfo(ctx: AppContext): Promise<Map<string, { login: string; street: string; email: string | null; passwordSetAt: string | null; locked: boolean }>> {
  const rows = await q<any>(ctx.db, `SELECT person_id, data_enc, password_set_at, password_hash IS NOT NULL AS has_pw, locked_until > now() AS locked FROM member_login`);
  const m = new Map();
  for (const r of rows) {
    try {
      const d = ctx.memberCrypto.decrypt(r.data_enc);
      m.set(r.person_id, { login: d.login, street: d.street, email: d.email ?? null, passwordSetAt: r.has_pw ? r.password_set_at : null, locked: !!r.locked });
    } catch {
      m.set(r.person_id, { login: '(nicht lesbar – Schlüssel geändert?)', street: '', email: null, passwordSetAt: null, locked: false });
    }
  }
  return m;
}
