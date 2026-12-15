// Prueba de estrés: acciones del trabajador con red lenta, sin señal, respuestas perdidas y recargas.
// Al final (con señal) el servidor debe tener EXACTAMENTE lo mismo que el celular, y los préstamos
// del día deben cuadrar con la lista de préstamos.
const { chromium } = require('playwright'); const H = require('./h'); const F = require('./flow');
const seed = +(process.argv[2] || 1); let s = seed; const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
const pick = a => a[Math.floor(rnd() * a.length)];
(async () => { const b = await chromium.launch(); const { ctx, p } = await H.setup(b);
  await H.login(p, 'pablo', 'Pablo#2026', H.S.SECRET_W, 'w'); await p.waitForTimeout(1500);
  const net = async kind => p.evaluate(k => {
    const m = window.__mockSupabase; m.setOffline(false); m.setWriteDelay(0); m.setDropRate(0);
    if (k === 'lenta') m.setWriteDelay(4000 + Math.random() * 6000);
    if (k === 'sin señal') m.setOffline(true);
    if (k === 'pierde respuestas') m.setDropRate(0.5);
    if (k === 'normal') window.dispatchEvent(new Event('online'));
  }, kind);
  const log = [];
  const names = ['KIMBERLY PRUEBA', 'MARIA PRUEBA', 'FERNELIS PRUEBA', 'CLIENTE4 PRUEBA', 'CLIENTE5 PRUEBA', 'CLIENTE6 PRUEBA', 'CLIENTE7 PRUEBA'];
  for (let step = 0; step < 7; step++) {
    const kind = pick(['lenta', 'lenta', 'sin señal', 'pierde respuestas', 'normal']); await net(kind);
    const name = pick(names); const local = await p.evaluate(async n => { const st = await import('./js/core/store.js'); const c = Object.values(st.clients).filter(x => x.name === n && !x.renewedTo).pop(); return c ? c.balance : null; }, name);
    if (local === null) continue;
    try {
      if (local > 0 && rnd() < 0.6) {
        const amount = rnd() < 0.5 ? local / 1000 : Math.min(local / 1000, 20);
        await F.pay(p, name, amount); log.push(`${kind}: abono ${amount} a ${name}`);
        if (await p.locator('#new-client-modal.active').isVisible().catch(() => false)) {
          await p.waitForTimeout(Math.floor(rnd() * 6000));
          await F.renew(p, name, pick([100, 200, 300])); log.push(`${kind}: renovó ${name}`);
        }
      } else if (rnd() < 0.3) { await p.reload(); await p.waitForTimeout(2500); log.push(`${kind}: recargó la app`); }
      else { await p.waitForTimeout(3000); log.push(`${kind}: espera`); }
    } catch (e) { log.push(`${kind}: FALLO ${e.message.split('\n')[0]}`); await p.keyboard.press('Escape').catch(() => {}); }
  }
  await net('normal'); await p.waitForTimeout(45000);
  const res = await p.evaluate(async () => {
    const st = await import('./js/core/store.js');
    const server = JSON.parse(localStorage.getItem('mock-supabase-db')).tables;
    const sr = server.routes.find(r => r.id === 'miradores').data;
    const lr = st.routeSettlements.miradores;
    const diffs = [];
    const keys = ['loans', 'base', 'collections', 'monthlyInsurance'];
    keys.forEach(k => { if (sr[k] !== lr[k]) diffs.push(`ruta.${k}: servidor ${sr[k]} / celular ${lr[k]}`); });
    if (JSON.stringify(sr.loansNew) !== JSON.stringify(lr.loansNew)) diffs.push('ruta.loansNew distinta');
    const sc = Object.fromEntries(server.clients.map(c => [c.id, c.data]));
    Object.entries(st.clients).forEach(([id, c]) => {
      if (!sc[id]) diffs.push(`cliente ${id} no está en el servidor`);
      else for (const k of ['balance', 'renewedTo', 'totalPaidAmount']) if ((sc[id][k] ?? null) !== (c[k] ?? null)) diffs.push(`${c.name}.${k}: servidor ${sc[id][k]} / celular ${c[k]}`);
      if (sc[id] && (sc[id].payments || []).length !== (c.payments || []).length) diffs.push(`${c.name}: abonos servidor ${(sc[id].payments||[]).length} / celular ${(c.payments||[]).length}`);
    });
    // Cuadre: préstamos del día = suma de la lista; cada renovación está en la lista
    const sumNew = (sr.loansNew || []).reduce((a, x) => a + x.amount, 0);
    if (sumNew !== sr.loans) diffs.push(`préstamos ${sr.loans} ≠ suma de la lista ${sumNew}`);
    const renewed = Object.entries(sc).filter(([, c]) => c.renewedFrom).map(([id]) => id);
    renewed.forEach(id => { if (!(sr.loansNew || []).some(x => x.clientId === id)) diffs.push(`renovación ${id} sin préstamo en la ruta`); });
    const outbox = Object.keys(localStorage).filter(k => k.includes('outbox') && !k.endsWith('-at')).map(k => k + ':' + JSON.parse(localStorage.getItem(k)).map(it => it.table + '/' + (it.key || it.row?.id || it.row?.route_id || it.row?.user_id)).join(','));
    return { diffs, renewed: renewed.length, loans: sr.loans, outbox };
  });
  console.log(`semilla ${seed}: ${res.diffs.length ? 'FALLA' : 'OK'} · renovaciones ${res.renewed} · préstamos ${res.loans} · cola ${JSON.stringify(res.outbox)}`);
  if (res.diffs.length) { console.log('  ' + res.diffs.join('\n  ')); console.log('  pasos: ' + log.join(' | ')); }
  if (res.diffs.length) { const d = await H.db(p); d.tables.audit_log.filter(x => x.table_name === 'routes').forEach(x => console.log('   ', x.at.slice(11,23), x.action, JSON.stringify(x.changes.filter(c => ['loans','loansNew'].includes(c.p[0])).map(c => [c.p[0], c.old ?? c.base ?? (c.added||[]).map(a=>a.amount), c.new ?? c.mine ?? (c.removed||[]).length, c.theirs])))); }
  await b.close(); })();
