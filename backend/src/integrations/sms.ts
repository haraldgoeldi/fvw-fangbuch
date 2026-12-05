import type { Config } from '../config';
import { one, type Queryable } from '../db';

/**
 * SMS-Versand (Code für die erste Anmeldung an die Handynummer aus der Mitgliederliste).
 * - off:   keine SMS; der Code geht per E-Mail (oder kommt vom Vorstand).
 * - draft: Testmodus. Die SMS wird nur im Postausgang gespeichert (Art «sms»), nichts wird versendet.
 * Ein echter Anbieter (Schweizer SMS-Gateway) ist noch nicht gewählt; er wird hier als weiterer Modus ergänzt.
 */
export class SmsService {
  constructor(private cfg: Config, private db: Queryable) {}

  get enabled() { return this.cfg.SMS_MODE !== 'off'; }

  describe() {
    if (this.cfg.SMS_MODE === 'off') return { mode: 'not_configured' as const, detail: 'Kein SMS-Anbieter eingerichtet – Codes gehen per E-Mail' };
    return { mode: 'test' as const, detail: 'Testmodus: SMS werden nur im Postausgang gespeichert, nicht versendet' };
  }

  async send(to: string, text: string, related: Record<string, unknown> = {}) {
    const row = await one<{ id: string }>(this.db,
      `INSERT INTO mail_outbox(kind, to_addr, subject, body, status, related) VALUES ('sms',$1,'SMS',$2,'entwurf',$3) RETURNING id`,
      [to, text, JSON.stringify(related)]);
    return { id: row!.id, status: 'entwurf' };
  }
}

/** Schweizer Handynummer vereinheitlichen: «079 123 45 67», «0041 79…», «+41 79…» → «+41791234567». Sonst null. */
export function normalizePhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let s = String(raw).replace(/[\s()./-]/g, '');
  if (s.startsWith('00')) s = `+${s.slice(2)}`;
  else if (/^0\d{9}$/.test(s)) s = `+41${s.slice(1)}`;
  else if (/^41\d{9}$/.test(s)) s = `+${s}`;
  else if (/^7\d{8}$/.test(s)) s = `+41${s}`; // Excel hat die führende 0 entfernt
  return /^\+\d{9,15}$/.test(s) ? s : null;
}
