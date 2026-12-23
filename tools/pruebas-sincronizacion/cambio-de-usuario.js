// Un mismo celular con dos cuentas (como el de Cúcuta y Tivasosa): se sale de una a mitad de una
// descarga lenta y se entra enseguida con la otra. La descarga de la primera no puede terminar
// dentro de la segunda (antes Cúcuta quedó con la ruta pero sin sus clientes), «Salir» espera a que
// termine la descarga y el indicador de arriba dice «Descargando…» / «Datos al día».
// Uso: python3 -m http.server 8099 (en la carpeta del proyecto) y luego  node cambio-de-usuario.js
const { chromium } = require('playwright'); const H = require('./h'); const S = require('./seed'); const { totp } = require('./totp');
const SECRET_T = 'MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U';
let failures = 0;
const check = (label, ok, detail = '') => { console.log(`${ok ? 'OK   ' : 'FALLA'} ${label}${detail ? ` · ${detail}` : ''}`); if (!ok) failures += 1; };

/** Segunda ruta y su trabajador, con clientes «pesados» (foto) como Tivasosa. */
function withSecondRoute(db) {
  const copy = JSON.parse(JSON.stringify(db));
  const stamp = '2026-12-01T00:00:00.000000Z';
  copy.users.push({ id: 'u-tivo', email: 'tivo@edgecredit.app', password: 'Tivo#2026' });
  copy.factors.push({ id: 'f3', user_id: 'u-tivo', secret: SECRET_T, status: 'verified', created_at: stamp });
  copy.tables.profiles.push({ user_id: 'u-tivo', email: 'tivo@edgecredit.app', username: 'tivo', role: 'worker', route_id: 'tivasosa', access_enabled: true, data: { name: 'Tivo', route: 'tivasosa', username: 'tivo' }, updated_at: stamp });
  const route = JSON.parse(JSON.stringify(copy.tables.routes[0].data));
  copy.tables.routes.push({ id: 'tivasosa', data: { ...route, name: 'TIVASOSA', base: 300000 }, updated_at: stamp });
  copy.tables.route_state.push({ route_id: 'tivasosa', data: {}, updated_at: stamp });
  const photo = `data:image/jpeg;base64,${'A'.repeat(30000)}`;
  for (let n = 1; n <= 5; n += 1) {
    const data = JSON.parse(JSON.stringify(copy.tables.clients[1].data));
    copy.tables.clients.push({ id: `client-3000000000${n}`, route_id: 'tivasosa', updated_at: stamp, data: { ...data, name: `TIVO${n} PRUEBA`, route: 'tivasosa', photoData: photo } });
  }
  copy.tables.clients.filter(c => c.route_id === 'miradores').forEach(c => { c.data.photoData = photo; });
  return copy;
}

/** Ingreso SIN recargar la página (lo que hace el trabajador: salir y entrar en el mismo instante). */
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

const badge = p => p.evaluate(() => { const b = [...document.querySelectorAll('.sync-status')].find(x => x.offsetParent); return b ? { state: b.dataset.state, label: b.querySelector('span').textContent, shown: getComputedStyle(b.querySelector('span')).display !== 'none' } : null; });
const waitIdle = p => p.waitForFunction(() => { const b = [...document.querySelectorAll('.sync-status')].find(x => x.offsetParent); return b && b.dataset.state !== 'downloading'; }, null, { timeout: 30000 });

/** Lo que tiene en memoria la sesión abierta. */
const memory = p => p.evaluate(async () => {
  const st = await import('./js/core/store.js');
  return { routes: Object.keys(st.routeSettlements).sort(), clientRoutes: [...new Set(Object.values(st.clients).map(c => c.route))].sort(), clients: Object.keys(st.clients).length };
});
const snapshot = (p, userId) => p.evaluate(async id => {
  const off = await import('./js/core/offline-store.js');
  const snap = await off.offlineGet(`snapshot:${id}`);
  if (!snap) return null;
  const data = JSON.parse(snap.data);
  return { routes: Object.keys(data.routeSettlements).sort(), clientRoutes: [...new Set(Object.values(data.clients).map(c => c.route))].sort(), clients: Object.keys(data.clients).length };
}, userId);

(async () => {
  const b = await chromium.launch(); const { p } = await H.setup(b);
  await p.evaluate(db => localStorage.setItem('mock-supabase-db', JSON.stringify(db)), withSecondRoute(S.db));
  p.on('pageerror', e => console.log('PAGEERR', e.message.slice(0, 200)));

  // Primer paso: las dos cuentas entran una vez en este celular (cada una deja su copia).
  await H.login(p, 'pablo', 'Pablo#2026', S.SECRET_W, 'cel'); await waitIdle(p);
  let mem = await memory(p);
  check('Pablo entra con sus 7 clientes', mem.clients === 7 && mem.clientRoutes.join() === 'miradores', JSON.stringify(mem));
  await p.click('#worker-logout'); await p.waitForTimeout(1500);
  await loginHere(p, 'tivo', 'Tivo#2026', SECRET_T); await waitIdle(p);
  mem = await memory(p);
  check('Tivo entra con sus 5 clientes', mem.clients === 5 && mem.clientRoutes.join() === 'tivasosa', JSON.stringify(mem));
  await p.click('#worker-logout'); await p.waitForTimeout(1500);

  // Pablo vuelve a entrar (con su copia) y queda al día.
  await loginHere(p, 'pablo', 'Pablo#2026', S.SECRET_W); await waitIdle(p); await p.waitForTimeout(1000);
  let state = await badge(p);
  check('indicador «Datos al día» con la información completa', state?.state === 'ok' && state.label === 'Datos al día', JSON.stringify(state));

  // Señal lenta: la verificación de los clientes tarda 6 s.
  await p.evaluate(() => window.__mockSupabase.setReadDelay(6000, 'clients'));
  await p.evaluate(() => window.dispatchEvent(new Event('online'))); // vuelve la señal: verificación completa
  await p.waitForTimeout(600);
  state = await badge(p);
  check('mientras descarga, el indicador dice «Descargando…» (visible en celular)', state?.state === 'downloading' && state.label === 'Descargando…' && state.shown, JSON.stringify(state));
  const waiting = await p.locator('#worker-logout').getAttribute('aria-disabled');
  check('«Salir» no está disponible mientras descarga', waiting === 'true', `aria-disabled=${waiting}`);
  await p.click('#worker-logout', { force: true, timeout: 2000 }); await p.waitForTimeout(400);
  const stillIn = await p.locator('#login-gateway').isHidden();
  const toast = await p.getByText('se está descargando la información del cobro', { exact: false }).last().innerText({ timeout: 1500 }).catch(() => '');
  check('tocar «Salir» explica que hay que esperar y no sale', stillIn && /descargando/.test(toast), `${stillIn ? 'sigue adentro' : 'SALIÓ'} · ${toast.slice(0, 120)}`);
  check('la descarga sigue en curso al forzar el cierre', (await badge(p))?.state === 'downloading');

  // Cierre forzado a mitad de la descarga (p. ej. por inactividad) y entra la otra cuenta de inmediato.
  await p.evaluate(() => { localStorage.setItem('edgecredit-last-activity', '1'); document.dispatchEvent(new Event('visibilitychange')); });
  await p.waitForFunction(() => !document.querySelector('#login-gateway')?.hidden, null, { timeout: 10000 });
  await p.evaluate(() => window.__mockSupabase.setReadDelay(0));
  await loginHere(p, 'tivo', 'Tivo#2026', SECRET_T);
  await p.waitForTimeout(9000); // llega la respuesta lenta de la sesión de Pablo
  await waitIdle(p);
  mem = await memory(p);
  check('la descarga atrasada de Pablo NO entra en la sesión de Tivo', mem.clientRoutes.join() === 'tivasosa' && mem.routes.join() === 'tivasosa' && mem.clients === 5, JSON.stringify(mem));
  const activas = await p.evaluate(() => [...document.querySelectorAll('#client-list .client-row, .client-row')].filter(r => r.offsetParent || !r.hidden).length);
  check('Tivo ve sus clientes en pantalla', activas > 0, `${activas} filas`);
  let snap = await snapshot(p, 'u-tivo');
  check('la copia guardada de Tivo solo tiene su ruta', snap && snap.clientRoutes.join() === 'tivasosa' && snap.routes.join() === 'tivasosa', JSON.stringify(snap));

  await p.click('#worker-logout'); await p.waitForTimeout(1500);
  snap = await snapshot(p, 'u-pablo');
  check('la copia guardada de Pablo sigue completa', snap && snap.clients === 7 && snap.clientRoutes.join() === 'miradores' && snap.routes.join() === 'miradores', JSON.stringify(snap));
  await loginHere(p, 'pablo', 'Pablo#2026', S.SECRET_W); await waitIdle(p);
  mem = await memory(p);
  check('Pablo vuelve a entrar con todo lo suyo', mem.clients === 7 && mem.clientRoutes.join() === 'miradores' && mem.routes.join() === 'miradores', JSON.stringify(mem));

  const server = await H.db(p);
  const tivo = server.tables.routes.find(r => r.id === 'tivasosa').data;
  const mir = server.tables.routes.find(r => r.id === 'miradores').data;
  check('el servidor no recibió datos cruzados', tivo.base === 300000 && mir.base === 484000, `tivasosa base ${tivo.base} · miradores base ${mir.base}`);

  console.log(failures ? `\n${failures} FALLA(S)` : '\nTODO OK');
  await b.close();
  process.exit(failures ? 1 : 0);
})();
