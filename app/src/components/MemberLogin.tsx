import { useState } from 'react';
import { Platform } from 'react-native';
import { apiFetch, ApiError } from '../lib/api';
import { Banner, Button, Field, Txt } from './ui';

type Step = 'login' | 'street' | 'forgot' | 'reset';
const MIN_PW = 8;

/**
 * Anmeldung für Mitglieder aus der Mitgliederliste: Benutzername (Vorname.Nachname) + Kennwort.
 * Erstes Mal: Strasse ohne Hausnummer prüfen, dann Code aus der E-Mail (oder vom Vorstand) und Kennwort setzen.
 * Kennwort vergessen: Code per E-Mail oder vom Vorstand.
 */
export function MemberLogin({ onToken, demo }: { onToken: (token: string) => Promise<void>; demo: boolean }) {
  const [step, setStep] = useState<Step>('login');
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [password2, setPassword2] = useState('');
  const [street, setStreet] = useState('');
  const [code, setCode] = useState('');
  const [firstTime, setFirstTime] = useState(false);
  const [noEmail, setNoEmail] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const device = `${Platform.OS}-App`;

  function go(s: Step) { setStep(s); setErr(null); setMsg(null); setNoEmail(null); if (s === 'login' || s === 'forgot') setFirstTime(false); setPassword(''); setPassword2(''); setCode(''); }

  async function run(fn: () => Promise<void>) {
    setBusy(true); setErr(null);
    try { await fn(); } catch (e) {
      if (e instanceof ApiError && e.code === 'password_not_set') { go('street'); setErr(e.message); }
      else setErr(e instanceof ApiError ? e.message : 'Anmeldung fehlgeschlagen.');
    } finally { setBusy(false); }
  }

  const pwProblem = password.length > 0 && password.length < MIN_PW ? `Mindestens ${MIN_PW} Zeichen.` : password2.length > 0 && password !== password2 ? 'Die beiden Kennwörter stimmen nicht überein.' : null;
  const pwOk = password.length >= MIN_PW && password === password2;
  const loginOk = /^[^.\s]+.*\.[^.\s]+/.test(login.trim());
  const loginField = <Field label="Benutzername" hint="Vorname.Nachname, z. B. hans.muster" value={login} onChangeText={setLogin} autoCapitalize="none" autoCorrect={false} autoComplete="username" textContentType="username" testID="member-login" />;
  const newPwFields = (
    <>
      <Field label="Neues Kennwort" hint={`Mindestens ${MIN_PW} Zeichen. Nicht den eigenen Namen oder die Strasse verwenden.`} value={password} onChangeText={setPassword} secureTextEntry autoCapitalize="none" autoComplete="new-password" textContentType="newPassword" testID="member-new-password" />
      <Field label="Kennwort wiederholen" value={password2} onChangeText={setPassword2} secureTextEntry autoCapitalize="none" autoComplete="new-password" textContentType="newPassword" error={pwProblem} testID="member-new-password2" />
    </>
  );

  if (step === 'login') return (
    <>
      {loginField}
      <Field label="Kennwort" value={password} onChangeText={setPassword} secureTextEntry autoCapitalize="none" autoComplete="current-password" textContentType="password" testID="member-password" />
      <Button label="Anmelden" kind="primary" big busy={busy} disabled={!loginOk || !password} testID="member-submit"
        onPress={() => run(async () => { const r = await apiFetch('/auth/member/login', { body: { login: login.trim(), password, device } }); await onToken(r.token); })} />
      {err ? <Banner kind="error">{err}</Banner> : null}
      <Button label="Erstes Mal hier? Kennwort einrichten" kind="secondary" onPress={() => go('street')} testID="member-first-time" />
      <Button label="Kennwort vergessen?" kind="ghost" onPress={() => go('forgot')} testID="member-forgot" />
    </>
  );

  if (step === 'street') return (
    <>
      <Txt bold>Erstes Mal anmelden</Txt>
      <Txt muted size={14}>Zur Kontrolle, dass Sie es sind: Geben Sie Ihre Strasse ohne Hausnummer ein, so wie sie in der Mitgliederliste des Vereins steht. Danach erhalten Sie einen Code auf Ihr Handy oder an Ihre E-Mail-Adresse.</Txt>
      {loginField}
      <Field label="Strasse (ohne Hausnummer)" hint="z. B. Bahnhofstrasse" value={street} onChangeText={setStreet} autoCapitalize="words" autoCorrect={false} testID="member-street" />
      <Button label="Weiter" kind="primary" big busy={busy} disabled={!loginOk || street.trim().length < 2} testID="member-street-submit"
        onPress={() => run(async () => {
          const r = await apiFetch('/auth/member/verify-street', { body: { login: login.trim(), street: street.trim() } });
          if (r.next === 'code') { go('reset'); setFirstTime(true); setMsg(`Grüezi ${r.firstName}. Wir haben Ihnen einen 6-stelligen Code ${r.channel === 'sms' ? 'per SMS an Ihr Handy' : 'an Ihre E-Mail'} ${r.hint} gesendet (${r.validMinutes} Minuten gültig).`); }
          else setNoEmail(`Grüezi ${r.firstName}. In der Mitgliederliste ist weder Handynummer noch E-Mail-Adresse für Sie hinterlegt. Bitte holen Sie beim Vorstand einen Code und wählen Sie dann «Ich habe schon einen Code».`);
        })} />
      {noEmail ? <Banner kind="info">{noEmail}</Banner> : null}
      {noEmail ? <Button label="Ich habe schon einen Code" kind="secondary" onPress={() => { go('reset'); setFirstTime(true); }} /> : null}
      {err ? <Banner kind="error">{err}</Banner> : null}
      <Button label="Zurück zur Anmeldung" kind="ghost" onPress={() => go('login')} />
    </>
  );

  if (step === 'forgot') return (
    <>
      <Txt bold>Kennwort vergessen</Txt>
      <Txt muted size={14}>Ist in der Mitgliederliste Ihre Handynummer oder E-Mail-Adresse hinterlegt, senden wir Ihnen einen Code. Sonst erhalten Sie einen Code beim Vorstand.</Txt>
      {loginField}
      <Button label="Code senden" kind="primary" big busy={busy} disabled={!loginOk} testID="member-forgot-submit"
        onPress={() => run(async () => { const r = await apiFetch('/auth/member/forgot', { body: { login: login.trim() } }); go('reset'); setMsg(r.message); })} />
      <Button label="Ich habe schon einen Code" kind="secondary" disabled={!loginOk} onPress={() => go('reset')} />
      {err ? <Banner kind="error">{err}</Banner> : null}
      <Button label="Zurück zur Anmeldung" kind="ghost" onPress={() => go('login')} />
    </>
  );

  return (
    <>
      <Txt bold>{firstTime ? 'Kennwort festlegen' : 'Neues Kennwort setzen'}</Txt>
      {msg ? <Txt size={14}>{msg}</Txt> : null}
      {firstTime ? <Txt muted size={14}>Mit diesem Kennwort melden Sie sich künftig an.</Txt> : null}
      {demo ? <Banner kind="warn" title="Demo-Modus">Es wird keine E-Mail versendet. Den Code finden Sie im Adminbereich unter «Postausgang».</Banner> : null}
      {loginField}
      <Field label="Code" hint="6 Ziffern aus SMS oder E-Mail, oder 8 Zeichen vom Vorstand" value={code} onChangeText={(t) => setCode(t.replace(/\s/g, '').toUpperCase().slice(0, 12))} autoCapitalize="characters" autoCorrect={false} autoComplete="one-time-code" testID="member-reset-code" />
      {newPwFields}
      <Button label="Kennwort speichern und anmelden" kind="primary" big busy={busy} disabled={!pwOk || code.length < 6 || !loginOk} testID="member-reset-submit"
        onPress={() => run(async () => { const r = await apiFetch('/auth/member/reset', { body: { login: login.trim(), code, password, device } }); await onToken(r.token); })} />
      {err ? <Banner kind="error">{err}</Banner> : null}
      <Button label="Zurück zur Anmeldung" kind="ghost" onPress={() => go('login')} />
    </>
  );
}
