import { router } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { openDayPassShop, TicketScanner } from '../components/DayPass';
import { Banner, Button, Card, ClubLogo, Field, H1, Row, Txt } from '../components/ui';
import { apiFetch, ApiError } from '../lib/api';
import { API_URL } from '../lib/config';
import { kvDelete, kvGet, kvSet } from '../lib/db';
import { useApp } from '../lib/store';
import { radius, space, useColors } from '../lib/theme';

/** Auswahl auf dem ersten Bildschirm. */
type Role = 'tageskarte' | 'aktiv' | 'jugend';
/** Schritte für Tageskartenfischer: Übersicht, E-Mail vor dem Kauf, Warten auf das Ticket, schon gekauft. */
type GuestStep = 'start' | 'form' | 'wait' | 'have';
type Mode = 'email' | 'ticket' | 'access';
type Claim = { claimId: string; secret: string; email: string; startedAt: number };

/** Abfragen nach dem Kauf (Sekunden nach Rückkehr aus dem Shop). Wenige Abfragen wegen der Eventfrog-Limite. */
const POLL_AT_S = [5, 20, 45, 90, 150, 240, 360, 600];

const ROLE_INFO: Record<Role, { title: string; text: string; icon: string }> = {
  tageskarte: { title: 'Tageskartenfischer', text: 'Tageskarte Voralpsee kaufen oder eine gekaufte übernehmen. Kein Vereinskonto nötig.', icon: '🎫' },
  aktiv: { title: 'Aktivfischer (Mitglied)', text: 'Vereinsmitglied mit Jahrespatent. Anmeldung mit der E-Mail aus Fairgate.', icon: '🎣' },
  jugend: { title: 'Jungfischer (Mitglied)', text: 'Jugendmitglied des Vereins. Anmeldung mit der eigenen E-Mail oder der E-Mail der Eltern.', icon: '🐟' },
};

export default function Login() {
  const c = useColors();
  const { login, online, session, authProblem, pending } = useApp();
  const [role, setRoleState] = useState<Role | null>(null);
  const [roleLoaded, setRoleLoaded] = useState(false);
  const [guestStep, setGuestStep] = useState<GuestStep>('start');
  const [mode, setMode] = useState<Mode>('email');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [ticket, setTicket] = useState('');
  const [code, setCode] = useState('');
  const [access, setAccess] = useState('');
  const [step, setStep] = useState<1 | 2>(1);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [demo, setDemo] = useState<{ on: boolean; accounts: any[]; code: string | null }>({ on: false, accounts: [], code: null });
  const [shopUrl, setShopUrl] = useState<string | null>(null);
  const [demoPurchase, setDemoPurchase] = useState(false);
  const [ticketDirect, setTicketDirect] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [claim, setClaim] = useState<Claim | null>(null);
  const [polling, setPolling] = useState(false);
  const [pollGaveUp, setPollGaveUp] = useState(false);
  const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollRun = useRef(0);

  useEffect(() => {
    apiFetch('/public/config').then(async (cfg) => {
      setShopUrl(cfg?.dayPassShopUrl ?? null);
      setDemoPurchase(!!cfg?.demoPurchase);
      setTicketDirect(cfg?.ticketLogin === 'ticket_genuegt');
      if (!cfg?.demoMode) return;
      const accounts = await apiFetch('/demo/accounts').catch(() => []);
      setDemo({ on: true, accounts, code: null });
    }).catch(() => {});
    (async () => {
      const r = await kvGet<Role>('login:role').catch(() => null);
      const open = await kvGet<Claim>('purchase:claim').catch(() => null);
      if (r) setRoleState(r);
      // Kauf begonnen und App geschlossen? Dann beim nächsten Öffnen weiter nach dem Ticket suchen.
      if (open && Date.now() - open.startedAt < 24 * 3600_000) { setRoleState('tageskarte'); setClaim(open); setEmail(open.email); setGuestStep('wait'); }
      setRoleLoaded(true);
    })();
    return () => { if (pollTimer.current) clearTimeout(pollTimer.current); };
  }, []);

  function chooseRole(r: Role | null) {
    setRoleState(r); setErr(null); setMsg(null); setStep(1); setScanning(false);
    setGuestStep('start'); setMode(r === 'tageskarte' ? 'ticket' : 'email');
    if (r) kvSet('login:role', r).catch(() => {}); else kvDelete('login:role').catch(() => {});
  }

  const finishLogin = useCallback(async (token: string) => {
    await login(token);
    router.replace('/');
  }, [login]);

  // ------------------------------------------------------------ Kauf in der App

  async function startBuy() {
    setBusy(true); setErr(null);
    try {
      const r = await apiFetch('/auth/purchase/start', { body: { email: email.trim(), name: name.trim() || undefined } });
      const cl: Claim = { claimId: r.claimId, secret: r.secret, email: email.trim().toLowerCase(), startedAt: Date.now() };
      await kvSet('purchase:claim', cl);
      setClaim(cl);
      setGuestStep('wait');
      if (shopUrl) await openDayPassShop(shopUrl);
      // Zurück aus dem Shop (bzw. Demo): Suche starten
      if (shopUrl) startPolling(cl);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Anfrage fehlgeschlagen. Besteht eine Internetverbindung?');
    } finally { setBusy(false); }
  }

  /** Demo: Kauf bei Eventfrog nachstellen, danach wie im echten Ablauf weiter. */
  async function demoBuy() {
    if (!claim) return;
    setBusy(true);
    try {
      await apiFetch('/demo/eventfrog-purchase', { body: { email: claim.email, name: name.trim() || undefined } });
      startPolling(claim);
    } finally { setBusy(false); }
  }

  async function pollOnce(cl: Claim): Promise<boolean> {
    try {
      const r = await apiFetch('/auth/purchase/poll', { body: { claimId: cl.claimId, secret: cl.secret, device: `${Platform.OS}-App` } });
      if (r.status === 'angemeldet') {
        await kvDelete('purchase:claim');
        await finishLogin(r.token);
        return true;
      }
      if (r.status === 'code_gesendet') {
        await kvDelete('purchase:claim');
        setClaim(null); setEmail(r.email); setMode('email'); setStep(2); setGuestStep('have');
        setMsg('Deine Tageskarte ist da. Zur Sicherheit haben wir dir einen 6-stelligen Code an die E-Mail geschickt.');
        if (demo.on) {
          const mails = await apiFetch(`/demo/mailbox?email=${encodeURIComponent(r.email)}`).catch(() => []);
          const m = mails?.[0] && /lautet: (\d{6})/.exec(mails[0].body);
          setDemo((d) => ({ ...d, code: m ? m[1] : null }));
        }
        return true;
      }
      if (r.status === 'abgelaufen') {
        await kvDelete('purchase:claim');
        setClaim(null); setGuestStep('have');
        setErr('Wir haben zu diesem Kauf kein Ticket gefunden. Hast du schon bezahlt? Dann scanne den QR-Code auf dem Ticket oder tippe die Ticketnummer ein.');
        return true;
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        await kvDelete('purchase:claim');
        setClaim(null); setGuestStep('have'); setErr(e.message);
        return true;
      }
      // offline o. ä.: nächster Versuch nach Plan
    }
    return false;
  }

  function startPolling(cl: Claim) {
    if (pollTimer.current) clearTimeout(pollTimer.current);
    const run = ++pollRun.current;
    const t0 = Date.now();
    setPolling(true); setPollGaveUp(false); setErr(null);
    const next = (i: number) => {
      if (i >= POLL_AT_S.length) { setPolling(false); setPollGaveUp(true); return; }
      const wait = Math.max(0, t0 + POLL_AT_S[i] * 1000 - Date.now());
      pollTimer.current = setTimeout(async () => {
        if (run !== pollRun.current) return;
        if (await pollOnce(cl)) { setPolling(false); return; }
        next(i + 1);
      }, wait);
    };
    next(0);
  }

  // Wartet die App schon (z. B. nach Neustart), sofort weitersuchen
  useEffect(() => {
    if (roleLoaded && claim && guestStep === 'wait' && !polling && !pollGaveUp && Date.now() - claim.startedAt > 3000) startPolling(claim);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roleLoaded]);

  async function checkNow() {
    if (!claim) return;
    setBusy(true);
    try {
      if (!(await pollOnce(claim))) setMsg('Noch nicht gefunden. Eventfrog meldet neue Käufe manchmal erst nach einigen Minuten.');
    } finally { setBusy(false); }
  }

  async function cancelClaim() {
    pollRun.current++;
    if (pollTimer.current) clearTimeout(pollTimer.current);
    await kvDelete('purchase:claim').catch(() => {});
    setClaim(null); setPolling(false); setPollGaveUp(false); setGuestStep('start'); setMsg(null);
  }

  // ------------------------------------------------------------ Anmeldung (Code, Ticket, Zugangscode)

  async function request() {
    setBusy(true); setErr(null); setMsg(null);
    try {
      const r = await apiFetch('/auth/request-code', { body: mode === 'email' ? { email: email.trim() } : { ticketNo: ticket.trim() } });
      setMsg(r.message + (r.emailHint ? ` (an ${r.emailHint})` : ''));
      setStep(2);
      if (demo.on && mode === 'email') {
        const mails = await apiFetch(`/demo/mailbox?email=${encodeURIComponent(email.trim())}`).catch(() => []);
        const m = mails?.[0] && /lautet: (\d{6})/.exec(mails[0].body);
        setDemo((d) => ({ ...d, code: m ? m[1] : null }));
      }
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Anfrage fehlgeschlagen.');
    } finally { setBusy(false); }
  }

  /** Einstellung «Ticket genügt»: mit der Ticketnummer sofort anmelden, ohne E-Mail-Code. */
  async function ticketLogin(no = ticket) {
    setBusy(true); setErr(null);
    try {
      const r = await apiFetch('/auth/ticket-login', { body: { ticketNo: no.trim(), device: `${Platform.OS}-App` } });
      await finishLogin(r.token);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Anmeldung fehlgeschlagen.');
    } finally { setBusy(false); }
  }

  async function verify() {
    setBusy(true); setErr(null);
    try {
      const r = mode === 'access'
        ? await apiFetch('/auth/access-code', { body: { code: access.trim() } })
        : await apiFetch('/auth/verify-code', { body: { ...(mode === 'email' ? { email: email.trim() } : { ticketNo: ticket.trim() }), code: code.trim(), device: `${Platform.OS}-App` } });
      await finishLogin(r.token);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Anmeldung fehlgeschlagen.');
    } finally { setBusy(false); }
  }

  const emailOk = /\S+@\S+\.\S+/.test(email);
  const canBuy = !!shopUrl || demoPurchase;

  /** E-Mail- bzw. Ticket-Anmeldung mit Code (für Mitglieder und für Gäste mit gekaufter Karte). */
  const codeForm = (
    <>
      {mode === 'access' ? (
        <>
          <Txt>Zugangscode vom Vorstand (für Mitglieder ohne E-Mail-Adresse):</Txt>
          <Field label="Zugangscode" value={access} onChangeText={setAccess} autoCapitalize="characters" autoCorrect={false} testID="access-code" />
          <Button label="Anmelden" kind="primary" big onPress={verify} busy={busy} disabled={access.trim().length < 6} />
        </>
      ) : step === 1 ? (
        <>
          {mode === 'email' ? (
            <Field label="E-Mail-Adresse"
              hint={role === 'tageskarte' ? 'Die E-Mail, mit der du bei Eventfrog bestellt hast.' : role === 'jugend' ? 'Die in Fairgate hinterlegte E-Mail: deine eigene oder die deiner Eltern.' : 'Die in Fairgate hinterlegte E-Mail-Adresse.'}
              value={email} onChangeText={setEmail} keyboardType="email-address" autoCapitalize="none" autoComplete="email" autoCorrect={false} testID="login-email" />
          ) : scanning ? (
            <TicketScanner onCancel={() => setScanning(false)} onTicket={(no) => { setScanning(false); setTicket(no); if (ticketDirect) ticketLogin(no); }} />
          ) : (
            <>
              <Field label="Ticketnummer der Tageskarte" hint={ticketDirect ? 'Steht auf dem Eventfrog-Ticket unter dem QR-Code.' : 'Steht unter dem QR-Code. Der Code wird an die E-Mail-Adresse der Bestellung gesendet.'} value={ticket} onChangeText={setTicket} autoCapitalize="characters" autoCorrect={false} testID="login-ticket" />
              {Platform.OS !== 'web' ? <Button label="QR-Code auf dem Ticket scannen" kind="secondary" onPress={() => { setErr(null); setScanning(true); }} testID="login-ticket-scan" /> : null}
            </>
          )}
          {mode === 'ticket' && ticketDirect
            ? (!scanning ? <Button label="Anmelden" kind="primary" big onPress={() => ticketLogin()} busy={busy} disabled={ticket.trim().length < 3} testID="login-ticket-direct" /> : null)
            : (!scanning ? <Button label="Code anfordern" kind="primary" big onPress={request} busy={busy} disabled={mode === 'email' ? !emailOk : ticket.trim().length < 3} testID="login-request" /> : null)}
        </>
      ) : (
        <>
          {msg ? <Txt>{msg}</Txt> : null}
          {demo.code ? <Banner kind="warn" title="Demo-Modus">{`Es wird keine E-Mail versendet. Ihr Demo-Code: ${demo.code}`}</Banner> : null}
          <Field label="6-stelliger Code" value={code} onChangeText={(t) => setCode(t.replace(/\D/g, '').slice(0, 6))} keyboardType="number-pad" autoComplete="one-time-code" testID="login-code" />
          <Button label="Anmelden" kind="primary" big onPress={verify} busy={busy} disabled={code.length !== 6} testID="login-verify" />
          <Button label="Andere E-Mail / Code erneut anfordern" kind="ghost" onPress={() => setStep(1)} />
        </>
      )}
    </>
  );

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: c.bg }}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}>
        <ScrollView contentContainerStyle={{ padding: space.l, gap: space.m, maxWidth: 560, width: '100%', alignSelf: 'center' }} keyboardShouldPersistTaps="handled">
          <View style={{ alignItems: 'center', gap: 8, marginTop: space.l }}>
            <ClubLogo size={84} />
            <H1>Fangbuch</H1>
            <Txt muted>Fischereiverein Werdenberg</Txt>
          </View>
          {!online ? <Banner kind="warn" title="Keine Verbindung">Für die erste Anmeldung braucht es Internet. Danach funktioniert die App auch ohne Empfang.</Banner> : null}
          {authProblem && pending ? <Banner kind="info">{`${pending} Einträge sind auf diesem Gerät gespeichert und werden nach der Anmeldung übertragen.`}</Banner> : null}

          {!roleLoaded ? null : !role ? (
            // ---------------------------------------------------- Auswahl
            <View style={{ gap: space.m }} testID="login-choose">
              <Txt bold size={20} style={{ textAlign: 'center' }}>Wie möchtest du fischen?</Txt>
              {(Object.keys(ROLE_INFO) as Role[]).map((r) => (
                <Pressable key={r} accessibilityRole="button" accessibilityLabel={ROLE_INFO[r].title} onPress={() => chooseRole(r)} testID={`login-role-${r}`}
                  style={({ pressed }) => ({ borderRadius: radius.m, borderWidth: 2, borderColor: c.water, backgroundColor: c.surface, padding: space.m, gap: 4, opacity: pressed ? 0.85 : 1 })}>
                  <Txt bold size={20}>{`${ROLE_INFO[r].icon}  ${ROLE_INFO[r].title}`}</Txt>
                  <Txt muted size={15}>{ROLE_INFO[r].text}</Txt>
                </Pressable>
              ))}
            </View>
          ) : role === 'tageskarte' ? (
            // ---------------------------------------------------- Tageskartenfischer
            <>
              <Txt bold size={20}>{`${ROLE_INFO.tageskarte.icon}  Tageskarte Voralpsee`}</Txt>
              {guestStep === 'start' ? (
                <Card>
                  {canBuy ? (
                    <>
                      <Txt>Die Tageskarte kaufst du bei Eventfrog, dem Ticket-Shop des Vereins. Danach ist sie automatisch hier in der App, für die Kontrolle und zum Eintragen deiner Fänge.</Txt>
                      <Button label="Tageskarte kaufen" kind="primary" big onPress={() => { setErr(null); setGuestStep('form'); }} testID="login-buy-daypass" />
                    </>
                  ) : (
                    <Banner kind="info" title="Online-Kauf noch nicht eingerichtet">Tageskarten gibt es bei Eventfrog. Den Link zum Shop trägt der Verein im Adminbereich ein.</Banner>
                  )}
                  <Button label="Ich habe schon eine Tageskarte" kind="secondary" onPress={() => { setErr(null); setMode('ticket'); setStep(1); setGuestStep('have'); }} testID="login-have-daypass" />
                </Card>
              ) : guestStep === 'form' ? (
                <Card>
                  <Txt>Zuerst deine Angaben. So findet die App deine Tageskarte nach dem Kauf von selbst.</Txt>
                  <Field label="Vor- und Nachname" value={name} onChangeText={setName} autoComplete="name" testID="buy-name" />
                  <Field label="E-Mail-Adresse" value={email} onChangeText={setEmail} keyboardType="email-address" autoCapitalize="none" autoComplete="email" autoCorrect={false} testID="buy-email" />
                  <Banner kind="info" title="Wichtig">Verwende bei Eventfrog genau diese E-Mail-Adresse. Dort wählst du den Tag und bezahlst.</Banner>
                  <Button label={shopUrl ? 'Weiter zu Eventfrog' : 'Weiter (Demo-Shop)'} kind="primary" big onPress={startBuy} busy={busy} disabled={!emailOk || name.trim().length < 2} testID="buy-start" />
                  <Button label="Zurück" kind="ghost" onPress={() => setGuestStep('start')} />
                </Card>
              ) : guestStep === 'wait' ? (
                <Card testID="buy-wait">
                  {!shopUrl && demoPurchase && !polling && !pollGaveUp ? (
                    <>
                      <Banner kind="warn" title="Demo-Modus">Es gibt noch keinen echten Shop. Der Knopf stellt einen Kauf bei Eventfrog nach (Tageskarte für heute).</Banner>
                      <Button label="Demo: Kauf bei Eventfrog abschliessen" kind="primary" big onPress={demoBuy} busy={busy} testID="buy-demo-complete" />
                    </>
                  ) : polling ? (
                    <Row><ActivityIndicator color={c.water} /><Txt bold>Wir suchen deine Tageskarte …</Txt></Row>
                  ) : (
                    <Txt bold>Tageskarte noch nicht gefunden</Txt>
                  )}
                  <Txt muted size={14}>{`Kauf mit ${claim?.email ?? email}. Sobald Eventfrog das Ticket meldet, bist du automatisch angemeldet. Das dauert meist nur wenige Sekunden.`}</Txt>
                  {pollGaveUp ? <Banner kind="info">Eventfrog braucht manchmal länger. Die App sucht beim nächsten Öffnen nochmals. Du kannst auch den QR-Code auf dem Ticket scannen.</Banner> : null}
                  {msg ? <Txt>{msg}</Txt> : null}
                  {shopUrl ? <Button label="Shop nochmals öffnen" kind="secondary" onPress={async () => { await openDayPassShop(shopUrl); if (claim) startPolling(claim); }} /> : null}
                  {claim && (polling || pollGaveUp) ? <Button label="Jetzt nochmals prüfen" kind="secondary" onPress={checkNow} busy={busy} testID="buy-check-now" /> : null}
                  <Button label="Ticket scannen oder Nummer eingeben" kind="ghost" onPress={() => { setMode('ticket'); setStep(1); setGuestStep('have'); }} />
                  <Button label="Kauf abbrechen" kind="ghost" onPress={cancelClaim} />
                </Card>
              ) : (
                <Card>
                  <Row>
                    <Button label="Ticket" kind={mode === 'ticket' ? 'primary' : 'secondary'} onPress={() => { setMode('ticket'); setStep(1); }} style={{ flex: 1 }} />
                    <Button label="E-Mail der Bestellung" kind={mode === 'email' ? 'primary' : 'secondary'} onPress={() => { setMode('email'); setStep(1); }} style={{ flex: 1 }} />
                  </Row>
                  {codeForm}
                  <Button label="Zurück" kind="ghost" onPress={() => { setGuestStep(claim ? 'wait' : 'start'); setErr(null); }} />
                </Card>
              )}
            </>
          ) : (
            // ---------------------------------------------------- Mitglieder
            <>
              <Txt bold size={20}>{`${ROLE_INFO[role].icon}  ${ROLE_INFO[role].title}`}</Txt>
              <Card>
                {codeForm}
              </Card>
              <Button label={mode === 'access' ? 'Zurück zur Anmeldung per E-Mail' : 'Ich habe keine E-Mail-Adresse (Zugangscode)'} kind="ghost" onPress={() => { setMode(mode === 'access' ? 'email' : 'access'); setErr(null); }} />
            </>
          )}

          {err ? <Banner kind="error">{err}</Banner> : null}
          {role ? <Button label="Zurück zur Auswahl" kind="ghost" onPress={() => chooseRole(null)} testID="login-back-choose" /> : null}
          <Txt muted size={14}>Es gibt keine Passwörter. Nach der Anmeldung bleibt die App für längere Zeit angemeldet, damit sie am Wasser auch ohne Empfang funktioniert.</Txt>
          {demo.on ? (
            <Card>
              <Txt bold>Demo-Konten (fiktiv)</Txt>
              {demo.accounts.map((a) => (
                <Button key={a.email} label={`${a.display_name}${a.kind === 'guest' ? ' (Tageskarte)' : ''}${a.eligible ? '' : ' – kein Zugang'}`} kind="secondary"
                  onPress={() => { const r: Role = a.kind === 'guest' ? 'tageskarte' : 'aktiv'; chooseRole(r); setMode('email'); setStep(1); setEmail(a.email); if (r === 'tageskarte') setGuestStep('have'); }} />
              ))}
              <Txt muted size={13}>{`Server: ${API_URL}`}</Txt>
            </Card>
          ) : null}
          {session ? <Button label="Abbrechen" kind="ghost" onPress={() => router.back()} /> : null}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}
