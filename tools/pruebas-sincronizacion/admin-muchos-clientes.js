// Admin con muchos datos (como producción: ~7.000 clientes en 15 cobros). La primera descarga
// trae todo por páginas sin perder filas; la verificación completa de seguro (reconcile) baja solo
// claves y fechas, y si otro equipo cambió algo, solo eso. Se mide cuánto se descarga.
// Uso: python3 -m http.server 8099 (en la carpeta del proyecto) y luego  node admin-muchos-clientes.js
const { chromium } = require('playwright'); const H = require('./h'); const S = require('./seed');
let failures = 0;
const check = (label, ok, detail = '') => { console.log(`${ok ? 'OK   ' : 'FALLA'} ${label}${detail ? ` · ${detail}` : ''}`); if (!ok) failures += 1; };
const ROUTES = 15; const CLIENTS = 7000;

(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 1280, height: 860 }, locale: 'es-CO', timezoneId: 'America/Bogota' });
  await ctx.addInitScript({ path: require('path').join(__dirname, '..', 'supabase-mock.js') });
  await ctx.addInitScript(() => { window.EDGECREDIT_BACKEND = { url: 'http://mock.local', key: 'mock-key' }; });
  // Base en memoria (no cabe en localStorage): rutas r00…r14 y 7.000 clientes con foto pequeña.
  await ctx.addInitScript(({ base, routes, total }) => {
    const db = JSON.parse(JSON.stringify(base));
    const stamp = '2026-12-01T00:00:00.000000Z';
    const route = db.tables.routes[0].data;
    db.tables.routes = []; db.tables.route_state = [];
    for (let r = 0; r < routes; r += 1) {
      const id = `r${String(r).padStart(2, '0')}`;
      db.tables.routes.push({ id, data: { ...route, name: `RUTA ${r}` }, updated_at: stamp });
      db.tables.route_state.push({ route_id: id, data: {}, updated_at: stamp });
    }
    const model = db.tables.clients[1].data;
    db.tables.clients = [];
    for (let n = 0; n < total; n += 1) {
      const id = n % 3 ? `client-${1790000000000 + n}` : `legacy-r${n}`; // claves de dos formas, como en producción
      const routeId = `r${String(n % routes).padStart(2, '0')}`;
      db.tables.clients.push({ id, route_id: routeId, updated_at: stamp, data: { ...model, name: `CLIENTE ${n}`, route: routeId, photoData: `data:image/jpeg;base64,${'A'.repeat(1200)}` } });
    }
    window.__mockMemoryDb = db;
  }, { base: S.db, routes: ROUTES, total: CLIENTS });
  const p = await ctx.newPage();
  p.on('pageerror', e => console.log('PAGEERR', e.message.slice(0, 200)));

  let t = Date.now();
  await H.login(p, 'admin', 'Admin#2026', S.SECRET_A, 'a');
  await p.waitForFunction(() => { const b = [...document.querySelectorAll('.sync-status')].find(x => x.offsetParent); return b && b.dataset.state !== 'downloading'; }, null, { timeout: 120000 });
  const first = await p.evaluate(async () => ({ clients: Object.keys((await import('./js/core/store.js')).clients).length, bytes: window.__mockSupabase.stats.bytes, selects: window.__mockSupabase.stats.selects }));
  check('primera descarga: llegan los 7.000 clientes (páginas sin perder filas)', first.clients === CLIENTS, `${first.clients} clientes · ${Math.round(first.bytes / 1024)} KB · ${first.selects} consultas · ${Date.now() - t} ms`);

  // Otro equipo cambia 3 clientes y borra 1; luego la verificación completa de seguro.
  await p.evaluate(() => {
    const db = window.__mockMemoryDb; const now = new Date().toISOString();
    ['client-1790000000001', 'client-1790000000002', 'legacy-r3000'].forEach(id => { const c = db.tables.clients.find(x => x.id === id); c.data = { ...c.data, notes: 'cambiado' }; c.updated_at = now; });
    db.tables.clients = db.tables.clients.filter(x => x.id !== 'client-1790000000004');
    window.__mockSupabase.resetStats();
  });
  t = Date.now();
  await p.evaluate(() => window.dispatchEvent(new Event('online')));
  await p.waitForTimeout(300);
  await p.waitForFunction(() => { const b = [...document.querySelectorAll('.sync-status')].find(x => x.offsetParent); return b && b.dataset.state !== 'downloading'; }, null, { timeout: 120000 });
  const again = await p.evaluate(async () => {
    const st = await import('./js/core/store.js');
    return { clients: Object.keys(st.clients).length, changed: ['client-1790000000001', 'client-1790000000002', 'legacy-r3000'].filter(id => st.clients[id]?.notes === 'cambiado').length, gone: !st.clients['client-1790000000004'], bytes: window.__mockSupabase.stats.bytes, rows: window.__mockSupabase.stats.rows, selects: window.__mockSupabase.stats.selects };
  });
  console.log(`      verificación completa: ${Math.round(again.bytes / 1024)} KB · ${again.rows} filas · ${again.selects} consultas · ${Date.now() - t} ms (antes: ${Math.round(first.bytes / 1024)} KB)`);
  check('la verificación trae los 3 cambios y quita el borrado', again.changed === 3 && again.gone && again.clients === CLIENTS - 1, JSON.stringify({ ...again, bytes: undefined }));
  check('la verificación baja mucho menos que la descarga completa', again.bytes * 4 < first.bytes, `${again.bytes} vs ${first.bytes} bytes`);

  console.log(failures ? `\n${failures} FALLA(S)` : '\nTODO OK');
  await b.close();
  process.exit(failures ? 1 : 0);
})();
