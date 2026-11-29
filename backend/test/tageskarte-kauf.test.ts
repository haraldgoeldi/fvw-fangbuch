import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { q } from '../src/db';
import { addDemoPurchase, clearDemoPurchasesForTest } from '../src/integrations/eventfrog';
import { setSetting } from '../src/settings';
import { api, setup, type T } from './helpers';

/** Tageskarte in der App kaufen: E-Mail vor dem Kauf, danach holt die App das Ticket selbst ab. */
describe('Tageskarte in der App kaufen (Voralpsee)', () => {
  let t: T;
  beforeAll(async () => { t = await setup(); clearDemoPurchasesForTest(); }, 120_000);
  afterAll(async () => { await t?.ctx.db.end(); });

  const start = async (email: string, name = 'Erika Muster') => (await api(t, null, '/api/auth/purchase/start', { body: { email, name } })).data as { claimId: string; secret: string };
  const poll = (c: { claimId: string; secret: string }) => api(t, null, '/api/auth/purchase/poll', { body: { ...c, device: 'test' } });

  it('wartet, bis Eventfrog das Ticket kennt, und meldet den Gast dann sofort an', async () => {
    const claim = await start('Erika.Neu@example.ch');
    expect((await poll(claim)).data).toEqual({ status: 'warten' });
    addDemoPurchase('erika.neu@example.ch', null, 0);
    const r = await poll(claim);
    expect(r.data.status).toBe('angemeldet');
    expect(r.data.typeName).toBe('Tageskarte Voralpsee');

    const b = await api(t, r.data.token, '/api/app/bootstrap');
    expect(b.data.me).toMatchObject({ kind: 'guest', displayName: 'Erika Muster' });
    expect(b.data.permits[0]).toMatchObject({ typeName: 'Tageskarte Voralpsee', waterKeys: ['voralpsee'], mapGroup: 'aktive', currentlyValid: true });
    // Karte und Gewässerliste: nur der Voralpsee
    expect(b.data.mapAccess.groups).toEqual(['aktive']);
    expect(b.data.maps[0].title).toBe('Tageskarte Voralpsee');
    expect(b.data.waters.map((w: any) => w.key)).toEqual(['voralpsee']);
    const m = await api(t, r.data.token, '/api/app/maps/aktive');
    expect(m.status).toBe(200);
    expect(m.data.sections.length).toBeGreaterThan(0);
    expect(m.data.sections.every((s: any) => s.waterKey === 'voralpsee')).toBe(true);
    expect((await api(t, r.data.token, '/api/app/maps/jugend')).status).toBe(403);

    // Info-Mail an die Bestell-E-Mail
    const mails = (await api(t, null, '/api/demo/mailbox?email=erika.neu@example.ch')).data as any[];
    expect(mails.some((x) => x.kind === 'tageskarte')).toBe(true);
    // Kauf ist nur einmal einlösbar
    expect((await poll(claim)).status).toBe(404);
  });

  it('übernimmt kein Ticket, das schon vor dem Kauf in der App bekannt war', async () => {
    // gast@demo.fvw.invalid hat eine Demo-Tageskarte für heute aus dem Demo-Bestand
    await api(t, null, '/api/auth/request-code', { body: { email: 'gast@demo.fvw.invalid' } });
    const claim = await start('gast@demo.fvw.invalid');
    expect((await poll(claim)).data).toEqual({ status: 'warten' });
  });

  it('falsches Geheimnis: kein Zugriff', async () => {
    const claim = await start('dritte@example.ch');
    addDemoPurchase('dritte@example.ch', null, 0);
    expect((await poll({ claimId: claim.claimId, secret: 'x'.repeat(30) })).status).toBe(404);
  });

  it('Einstellung «E-Mail-Code»: nach dem Kauf kommt ein Code statt der Sofort-Anmeldung', async () => {
    await setSetting(t.ctx.db, 'guest.purchase_login', 'email_code', null);
    const claim = await start('code.gast@example.ch');
    addDemoPurchase('code.gast@example.ch', null, 3);
    const r = await poll(claim);
    expect(r.data).toEqual({ status: 'code_gesendet', email: 'code.gast@example.ch' });
    const mails = (await api(t, null, '/api/demo/mailbox?email=code.gast@example.ch')).data as any[];
    expect(mails[0].body).toMatch(/lautet: \d{6}/);
    await setSetting(t.ctx.db, 'guest.purchase_login', 'sofort', null);
  });

  it('abgelaufener Kauf meldet «abgelaufen»', async () => {
    const claim = await start('spaet@example.ch');
    await q(t.ctx.db, `UPDATE purchase_claim SET expires_at = now() - interval '1 minute' WHERE id = $1`, [claim.claimId]);
    expect((await poll(claim)).data).toEqual({ status: 'abgelaufen' });
  });
});
