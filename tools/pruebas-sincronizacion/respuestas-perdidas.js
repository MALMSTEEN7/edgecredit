// Respuestas perdidas: el servidor guarda pero el celular recibe «sin conexión». Luego se renueva.
const { chromium } = require('playwright'); const H = require('./h'); const F = require('./flow');
(async () => { const b = await chromium.launch(); const { p } = await H.setup(b);
  await H.login(p, 'pablo', 'Pablo#2026', H.S.SECRET_W, 'w'); await p.waitForTimeout(1500);
  await p.evaluate(() => { window.__mockSupabase.setDropRate(1); window.__mockSupabase.muteRealtime(true); });
  await F.pay(p, 'CLIENTE4 PRUEBA', 60); await F.renew(p, 'CLIENTE4 PRUEBA', 200);
  await p.waitForTimeout(4000);
  await F.pay(p, 'CLIENTE5 PRUEBA', 60); await F.renew(p, 'CLIENTE5 PRUEBA', 300);
  await p.evaluate(() => { window.__mockSupabase.setDropRate(0); window.__mockSupabase.muteRealtime(false); window.dispatchEvent(new Event('online')); });
  await p.waitForTimeout(40000);
  const r = await H.route(p);
  const l = await p.evaluate(async () => { const st = await import('./js/core/store.js'); const r = st.routeSettlements.miradores; return { loans: r.loans, base: r.base }; });
  const ok = r.loans === 500000 && r.base === 534000 && l.loans === r.loans && l.base === r.base;
  console.log(`respuestas perdidas: ${ok ? 'OK' : 'FALLA'} · servidor préstamos ${r.loans} (esperado 500000), base ${r.base} (esperado 534000) · celular ${JSON.stringify(l)}`);
  await b.close(); })();
