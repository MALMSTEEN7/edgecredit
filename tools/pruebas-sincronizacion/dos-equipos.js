// Dos equipos a la vez: el trabajador con señal mala abona y renueva; el administrador, con buena
// señal, cambia la base de la misma ruta varias veces. Nada se debe perder ni contar dos veces.
const { chromium } = require('playwright'); const H = require('./h'); const F = require('./flow');
const seed = +(process.argv[2] || 1); let s = seed; const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
(async () => { const b = await chromium.launch(); const { ctx, p } = await H.setup(b);
  await H.login(p, 'pablo', 'Pablo#2026', H.S.SECRET_W, 'w'); await p.waitForTimeout(1200);
  const a = await ctx.newPage(); await a.addInitScript(() => { if (new URLSearchParams(location.search).get('mockSession') === 'a') Object.keys(localStorage).filter(k => /offline-session|last-activity/.test(k)).forEach(k => localStorage.removeItem(k)); }); await H.login(a, 'admin', 'Admin#2026', H.S.SECRET_A, 'a'); await a.waitForTimeout(2500);
  let adminAdded = 0;
  const adminEdit = async () => { const amt = 1000 * (1 + Math.floor(rnd() * 9));
    await a.evaluate(async amt => { const st = await import('./js/core/store.js'); st.routeSettlements.miradores.baseBank = (st.routeSettlements.miradores.baseBank || 0) + amt; st.persistBusinessData(); }, amt); adminAdded += amt; };
  const names = ['KIMBERLY PRUEBA', 'CLIENTE4 PRUEBA', 'CLIENTE5 PRUEBA', 'FERNELIS PRUEBA'];
  let insurance = 0, principal = 0;
  for (const name of names) {
    await p.evaluate(r => { const m = window.__mockSupabase; m.setWriteDelay(r < 0.5 ? 6000 : 0); m.setDropRate(r >= 0.5 ? 0.6 : 0); }, rnd());
    const bal = await p.evaluate(async n => { const st = await import('./js/core/store.js'); return Object.values(st.clients).find(x => x.name === n && !x.renewedTo).balance; }, name);
    const payP = F.pay(p, name, bal / 1000);
    await adminEdit(); await payP; await adminEdit();
    if (await p.locator('#new-client-modal.active').isVisible().catch(() => false)) {
      const k = [100, 200, 300][Math.floor(rnd() * 3)];
      await F.renew(p, name, k); principal += k * 1000; insurance += k * 100; await adminEdit();
    }
  }
  await p.evaluate(() => { const m = window.__mockSupabase; m.setWriteDelay(0); m.setDropRate(0); window.dispatchEvent(new Event('online')); });
  await p.waitForTimeout(45000);
  const server = (await H.db(p)).tables.routes.find(r => r.id === 'miradores').data;
  const local = async pg => pg.evaluate(async () => { const st = await import('./js/core/store.js'); const r = st.routeSettlements.miradores; return { loans: r.loans, base: r.base, bank: r.baseBank }; });
  const lw = await local(p), la = await local(a);
  const expBase = 484000 + insurance; const expBank = adminAdded;
  const ok = server.loans === principal && server.base === expBase && (server.baseBank || 0) === expBank && lw.loans === server.loans && lw.base === server.base && la.loans === server.loans && la.base === server.base;
  console.log(`dos equipos ${seed}: ${ok ? 'OK' : 'FALLA'} · préstamos servidor ${server.loans} (esperado ${principal}) · base servidor ${server.base} (esperado ${expBase}) · banco ${server.baseBank} (esperado ${expBank}) · trabajador ${JSON.stringify(lw)} · admin ${JSON.stringify(la)}`);
  await b.close(); })();
