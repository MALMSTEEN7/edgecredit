// La copia del celular se verifica contra el servidor al entrar (claves y fechas, liviano) y se
// arregla sola: copia sin clientes (como Cúcuta), copia mezclada con otra cuenta, clientes borrados
// o creados mientras el trabajador no estaba y abonos sin señal. Además mide cuánto se descarga.
// Uso: python3 -m http.server 8099 (en la carpeta del proyecto) y luego  node copia-incompleta.js
const { chromium } = require('playwright'); const H = require('./h'); const S = require('./seed'); const F = require('./flow'); const { totp } = require('./totp');
const SECRET_T = 'MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U';
let failures = 0;
const check = (label, ok, detail = '') => { console.log(`${ok ? 'OK   ' : 'FALLA'} ${label}${detail ? ` · ${detail}` : ''}`); if (!ok) failures += 1; };

function withSecondRoute(db) {
  const copy = JSON.parse(JSON.stringify(db));
  const stamp = '2026-12-01T00:00:00.000000Z';
  copy.users.push({ id: 'u-tivo', email: 'tivo@edgecredit.app', password: 'Tivo#2026' });
  copy.factors.push({ id: 'f3', user_id: 'u-tivo', secret: SECRET_T, status: 'verified', created_at: stamp });
  copy.tables.profiles.push({ user_id: 'u-tivo', email: 'tivo@edgecredit.app', username: 'tivo', role: 'worker', route_id: 'tivasosa', access_enabled: true, data: { name: 'Tivo', route: 'tivasosa', username: 'tivo' }, updated_at: stamp });
  const route = JSON.parse(JSON.stringify(copy.tables.routes[0].data));
  copy.tables.routes.push({ id: 'tivasosa', data: { ...route, name: 'TIVASOSA', base: 300000 }, updated_at: stamp });
  copy.tables.route_state.push({ route_id: 'tivasosa', data: {}, updated_at: stamp });
  // Fotos dentro del cliente, como en producción (Cúcuta: 77 % del peso).
  const photo = `data:image/jpeg;base64,${'A'.repeat(30000)}`;
  for (let n = 1; n <= 5; n += 1) {
    const data = JSON.parse(JSON.stringify(copy.tables.clients[1].data));
    copy.tables.clients.push({ id: `client-3000000000${n}`, route_id: 'tivasosa', updated_at: stamp, data: { ...data, name: `TIVO${n} PRUEBA`, route: 'tivasosa', photoData: photo } });
  }
  copy.tables.clients.filter(c => c.route_id === 'miradores').forEach(c => { c.data.photoData = photo; });
  return copy;
}

async function loginHere(p, user, pass, secret) {
  await p.fill('#login-user', user); await p.fill('#login-password', pass);
  await p.click('#login-submit');
  const code = p.locator('#two-factor-form input').first();
  for (let i = 0; i < 30; i += 1) {
    if (await code.isVisible().catch(() => false)) { await code.fill(totp(secret)); await p.locator('#two-factor-form button[type=submit]').click(); break; }
    if (await p.locator('#login-gateway').isHidden().catch(() => false)) break;
    await p.waitForTimeout(200);
  }
  await p.waitForFunction(() => document.querySelector('#login-gateway')?.hidden, null, { timeout: 20000 });
}
const waitIdle = async p => { await p.waitForTimeout(300); await p.waitForFunction(() => { const b = [...document.querySelectorAll('.sync-status')].find(x => x.offsetParent); return b && !['downloading', 'pending'].includes(b.dataset.state); }, null, { timeout: 30000 }); await p.waitForTimeout(800); };
const logout = async p => { await p.waitForFunction(() => document.querySelector('#worker-logout')?.getAttribute('aria-disabled') !== 'true', null, { timeout: 30000 }); await p.click('#worker-logout'); await p.waitForFunction(() => !document.querySelector('#login-gateway')?.hidden); await p.waitForTimeout(800); };
const memory = p => p.evaluate(async () => {
  const st = await import('./js/core/store.js');
  const mine = Object.values(st.clients);
  return { routes: Object.keys(st.routeSettlements).sort(), clientRoutes: [...new Set(mine.map(c => c.route))].sort(), clients: mine.length, names: mine.map(c => c.name).sort() };
});
const serverDb = p => H.db(p);
/** Cambia la copia guardada de un usuario (como quedó en el celular de Cúcuta). */
const tamperSnapshot = (p, userId, fn) => p.evaluate(async ({ userId, fn }) => {
  const off = await import('./js/core/offline-store.js');
  const snap = await off.offlineGet(`snapshot:${userId}`);
  const other = await off.offlineGet('snapshot:u-tivo');
  new Function('snap', 'other', fn)(snap, other);
  off.offlinePut(`snapshot:${userId}`, snap);
  await off.offlineSaved();
}, { userId, fn: fn.toString().replace(/^[^{]*{|}$/g, '') });
const routeWrites = (db, routeId) => db.tables.audit_log.filter(a => a.table_name === 'routes' && a.row_key === routeId && a.action !== 'merge');
const bytes = p => p.evaluate(() => ({ ...window.__mockSupabase.stats, byTable: undefined }));

(async () => {
  const b = await chromium.launch(); const { p } = await H.setup(b);
  await p.evaluate(db => localStorage.setItem('mock-supabase-db', JSON.stringify(db)), withSecondRoute(S.db));
  p.on('pageerror', e => console.log('PAGEERR', e.message.slice(0, 200)));

  // ── Medición: primer ingreso (descarga completa) y reingreso (verificación liviana) ──
  await p.goto(`${H.APP}&mockSession=cel`); await p.waitForTimeout(1500);
  await p.evaluate(() => window.__mockSupabase.resetStats());
  await loginHere(p, 'pablo', 'Pablo#2026', S.SECRET_W); await waitIdle(p);
  const first = await bytes(p);
  await logout(p);
  await p.evaluate(() => window.__mockSupabase.resetStats());
  await loginHere(p, 'pablo', 'Pablo#2026', S.SECRET_W); await waitIdle(p);
  const again = await bytes(p);
  console.log(`      descarga · primer ingreso ${Math.round(first.bytes / 1024)} KB (${first.rows} filas) · reingreso ${Math.round(again.bytes / 1024)} KB (${again.rows} filas)`);
  check('al volver a entrar se descarga mucho menos que la primera vez', again.bytes * 5 < first.bytes, `${again.bytes} vs ${first.bytes} bytes`);
  const fullAgain = await p.evaluate(async () => { window.__mockSupabase.resetStats(); window.dispatchEvent(new Event('online')); await new Promise(r => setTimeout(r, 2500)); return window.__mockSupabase.stats.bytes; });
  check('la verificación completa de seguro tampoco baja las fotos otra vez', fullAgain * 5 < first.bytes, `${fullAgain} bytes`);
  await logout(p);
  const collectionsBefore = (await serverDb(p)).tables.routes.find(r => r.id === 'miradores').data.collections;

  // ── Caso Cúcuta 1: la copia tiene la ruta pero perdió los clientes (con fecha reciente) ──
  await tamperSnapshot(p, 'u-pablo', (snap) => { const data = JSON.parse(snap.data); data.clients = {}; snap.data = JSON.stringify(data); snap.cursor = new Date().toISOString(); });
  let writesBefore = routeWrites(await serverDb(p), 'miradores').length;
  await loginHere(p, 'pablo', 'Pablo#2026', S.SECRET_W); await waitIdle(p);
  let mem = await memory(p);
  check('copia sin clientes: al entrar vuelven los 7 clientes', mem.clients === 7 && mem.clientRoutes.join() === 'miradores', JSON.stringify(mem.clients));
  let db = await serverDb(p);
  let mir = db.tables.routes.find(r => r.id === 'miradores').data;
  const zeroWrites = routeWrites(db, 'miradores').slice(writesBefore).filter(a => a.changes.some(c => c.p[0] === 'collections' && c.new === 0));
  check('el Cobro del servidor no se pisó con $0', mir.collections === collectionsBefore && !zeroWrites.length, `cobro ${mir.collections} (antes ${collectionsBefore}) · escrituras en 0: ${zeroWrites.length}`);
  await logout(p);

  // ── Caso Cúcuta 2: copia mezclada con otra cuenta (clientes de Tivasosa, ruta vieja sin versión) ──
  await loginHere(p, 'tivo', 'Tivo#2026', SECRET_T); await waitIdle(p); await logout(p);
  await tamperSnapshot(p, 'u-pablo', (snap, other) => {
    const data = JSON.parse(snap.data); const theirs = JSON.parse(other.data);
    data.clients = theirs.clients;
    data.routeSettlements.tivasosa = theirs.routeSettlements.tivasosa;
    data.routeSettlements.miradores.base = 999; // dato viejo de este celular
    data.routeSettlements.miradores.baseCarriedOn = '2026-11-24';
    snap.data = JSON.stringify(data); snap.synced = other.synced; snap.versions = other.versions;
  });
  await p.evaluate(() => {
    // En la cola quedó la ruta vieja sin versión conocida (así se devolvió la «base pasada» de Cúcuta).
    const snapRoute = { id: 'miradores', data: { name: 'MIRADORES', base: 999, baseCarriedOn: '2026-11-24', collections: 0 } };
    localStorage.setItem('edgecredit-outbox-u-pablo', JSON.stringify([{ table: 'routes', op: 'upsert', row: snapRoute, id: 'routes:miradores', base: null }]));
    localStorage.setItem('edgecredit-outbox-u-pablo-at', String(Date.now()));
  });
  writesBefore = routeWrites(await serverDb(p), 'miradores').length;
  await loginHere(p, 'pablo', 'Pablo#2026', S.SECRET_W); await waitIdle(p);
  mem = await memory(p);
  check('copia mezclada: entra solo con lo suyo (7 clientes, su ruta)', mem.clients === 7 && mem.clientRoutes.join() === 'miradores' && mem.routes.join() === 'miradores', JSON.stringify({ ...mem, names: undefined }));
  db = await serverDb(p);
  mir = db.tables.routes.find(r => r.id === 'miradores').data;
  check('copia mezclada: el dato viejo del celular no pisa el servidor', mir.base === 484000 && mir.baseCarriedOn !== '2026-11-24', `base ${mir.base} · baseCarriedOn ${mir.baseCarriedOn ?? '—'} · escrituras ${routeWrites(db, 'miradores').length - writesBefore}`);
  const local = await p.evaluate(async () => (await import('./js/core/store.js')).routeSettlements.miradores.base);
  check('copia mezclada: el celular muestra la base del servidor', local === 484000, `base ${local}`);
  await logout(p);

  // ── Mientras no estaba: otro equipo borró un cliente (sin rastro en deleted_rows), creó otro y cambió un tercero ──
  await p.evaluate(() => {
    const db = JSON.parse(localStorage.getItem('mock-supabase-db'));
    const list = db.tables.clients;
    const now = new Date().toISOString();
    db.tables.clients = list.filter(c => c.id !== 'client-1000000000007');
    const copy = JSON.parse(JSON.stringify(list.find(c => c.id === 'client-1000000000002')));
    db.tables.clients.push({ ...copy, id: 'client-1000000000009', updated_at: now, data: { ...copy.data, name: 'NUEVO PRUEBA' } });
    const changed = db.tables.clients.find(c => c.id === 'client-1000000000003');
    changed.data.notes = 'Nota del admin'; changed.updated_at = now;
    localStorage.setItem('mock-supabase-db', JSON.stringify(db));
  });
  await loginHere(p, 'pablo', 'Pablo#2026', S.SECRET_W); await waitIdle(p);
  mem = await memory(p);
  const notes = await p.evaluate(async () => (await import('./js/core/store.js')).clients['client-1000000000003']?.notes);
  check('se quita el cliente borrado en otro equipo', !mem.names.includes('CLIENTE7 PRUEBA'), mem.names.join(', '));
  check('llega el cliente nuevo', mem.names.includes('NUEVO PRUEBA'));
  check('llega el cambio hecho en otro equipo', notes === 'Nota del admin', String(notes));

  // ── Abono sin señal + cambio de otro equipo en el mismo cliente: se combinan al volver la señal ──
  await p.evaluate(() => { window.__mockSupabase.setOffline(true); window.dispatchEvent(new Event('offline')); });
  await F.pay(p, 'MARIA PRUEBA', 20);
  await p.reload(); await p.waitForTimeout(2500); // se cierra la app sin señal: queda en la cola
  await p.evaluate(() => {
    const db = JSON.parse(localStorage.getItem('mock-supabase-db'));
    const maria = db.tables.clients.find(c => c.id === 'client-1000000000002');
    maria.data.phone = '3111111111'; maria.updated_at = new Date().toISOString();
    localStorage.setItem('mock-supabase-db', JSON.stringify(db));
    window.__mockSupabase.setOffline(false); window.dispatchEvent(new Event('online'));
  });
  await p.waitForTimeout(3000); await waitIdle(p); await p.waitForTimeout(2000);
  db = await serverDb(p);
  const maria = db.tables.clients.find(c => c.id === 'client-1000000000002').data;
  check('el abono hecho sin señal llega al servidor', maria.payments.some(x => x.amount === 20000), `${maria.payments.length} abonos · saldo ${maria.balance}`);
  check('y se conserva el cambio del otro equipo', maria.phone === '3111111111', maria.phone);
  const phoneLocal = await p.evaluate(async () => (await import('./js/core/store.js')).clients['client-1000000000002']?.phone);
  check('el celular queda igual al servidor', phoneLocal === '3111111111', phoneLocal);

  console.log(failures ? `\n${failures} FALLA(S)` : '\nTODO OK');
  await b.close();
  process.exit(failures ? 1 : 0);
})();
