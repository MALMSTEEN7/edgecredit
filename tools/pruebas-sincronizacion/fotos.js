// Fotos y firmas aparte de la ficha (supabase/fotos.sql, js/core/photos.js):
// 1. Celular del trabajador con la versión anterior de los datos (foto dentro de la ficha).
// 2. El admin abre la versión nueva: pasa las fotos a la tabla, una sola vez por foto.
// 3. El celular del paso 1 recibe las fichas ya pasadas y NO vuelve a bajar las fotos.
// 4. Celular nuevo: descarga liviana, baja las fotos de su ruta y luego las ve sin señal.
// 5. Foto tomada con señal y sin señal (se sube sola al volver), renovación sin duplicar la foto,
//    solicitud de cambio de foto, y otra ruta sin permiso para ver las fotos.
// Las firmas (al crear la cartulina) van igual: se pasan, se ven sin señal y una firma nueva se sube aparte.
// Uso: python3 -m http.server 8099 (en la carpeta del proyecto) y luego  node fotos.js
const crypto = require('crypto');
const { chromium } = require('playwright'); const H = require('./h'); const S = require('./seed'); const F = require('./flow'); const { totp } = require('./totp');
const SECRET_T = 'MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U';
let failures = 0;
const check = (label, ok, detail = '') => { console.log(`${ok ? 'OK   ' : 'FALLA'} ${label}${detail ? ` · ${detail}` : ''}`); if (!ok) failures += 1; };
const kb = bytes => `${(bytes / 1024).toFixed(1)} KB`;

const photoA = `data:image/jpeg;base64,${crypto.randomBytes(19000).toString('base64')}`;
const photoB = `data:image/jpeg;base64,${crypto.randomBytes(19000).toString('base64')}`;
const sigA = `data:image/png;base64,${crypto.randomBytes(6000).toString('base64')}`;
const sigC = `data:image/png;base64,${crypto.randomBytes(6000).toString('base64')}`;
const refOf = src => `${crypto.createHash('sha256').update(src).digest('hex').slice(0, 32)}.${src.startsWith('data:image/png') ? 'png' : 'jpg'}`;
const REF_A = refOf(photoA), REF_B = refOf(photoB), SIG_A = refOf(sigA), SIG_C = refOf(sigC);

/** Datos como estaban antes: foto y firma dentro de la ficha (foto A en dos cartulinas). Más otra ruta. */
function seedDb() {
  const db = JSON.parse(JSON.stringify(S.db));
  db.tables.clients[0].data.photoData = photoA;
  db.tables.clients[1].data.photoData = photoA;
  db.tables.clients[2].data.photoData = photoB;
  db.tables.clients[0].data.signatureData = sigA;
  db.tables.clients[2].data.signatureData = sigC;
  const stamp = '2026-12-01T00:00:00.000000Z';
  db.users.push({ id: 'u-tivo', email: 'tivo@edgecredit.app', password: 'Tivo#2026' });
  db.factors.push({ id: 'f3', user_id: 'u-tivo', secret: SECRET_T, status: 'verified', created_at: stamp });
  db.tables.profiles.push({ user_id: 'u-tivo', email: 'tivo@edgecredit.app', username: 'tivo', role: 'worker', route_id: 'tivasosa', access_enabled: true, data: { name: 'Tivo', route: 'tivasosa', username: 'tivo' }, updated_at: stamp });
  db.tables.routes.push({ id: 'tivasosa', data: { ...JSON.parse(JSON.stringify(db.tables.routes[0].data)), name: 'TIVASOSA' }, updated_at: stamp });
  db.tables.route_state.push({ route_id: 'tivasosa', data: {}, updated_at: stamp });
  db.tables.client_photos = [];
  return db;
}

const waitIdle = async p => {
  await p.waitForFunction(() => { const b = [...document.querySelectorAll('.sync-status')].find(x => x.offsetParent); return b && !['downloading', 'pending'].includes(b.dataset.state); }, null, { timeout: 30000 });
  await p.waitForTimeout(500);
};
const stats = p => p.evaluate(() => JSON.parse(JSON.stringify(window.__mockSupabase.stats)));
const setDb = async (p, db) => { if (!p.url().startsWith('http')) await p.goto('http://localhost:8099/manifest.webmanifest'); return p.evaluate(value => localStorage.setItem('mock-supabase-db', JSON.stringify(value)), db); };
const serverClient = (db, name) => db.tables.clients.filter(c => c.data.name === name).map(c => c.data);
/** Clientes cuya fila del directorio muestra la foto (no las iniciales). */
const avatarsWithPhoto = p => p.evaluate(() => [...new Set([...document.querySelectorAll('.client-row')]
  .filter(row => row.querySelector('.client-avatar img')?.src.startsWith('data:image/')).map(row => row.dataset.client))].sort());
const offlineKeys = p => p.evaluate(async () => {
  const off = await import('./js/core/offline-store.js');
  const out = {};
  for (const ref of window.__refs) out[ref] = Boolean(await off.offlineGet(`photo:${ref}`));
  return out;
});
async function until(fn, ms = 30000, step = 500) {
  const end = Date.now() + ms;
  for (;;) { const value = await fn(); if (value || Date.now() > end) return value; await new Promise(r => setTimeout(r, step)); }
}
/** Una imagen real (captura de pantalla) para el selector de fotos de la app. */
const realImage = (p, color) => p.evaluate(async c => {
  const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 480;
  const g = canvas.getContext('2d'); g.fillStyle = c; g.fillRect(0, 0, 640, 480); g.fillStyle = '#fff'; g.fillRect(100, 100, 200, 120);
  return canvas.toDataURL('image/png').split(',')[1];
}, color).then(b64 => ({ name: 'foto.png', mimeType: 'image/png', buffer: Buffer.from(b64, 'base64') }));
async function choosePhoto(p, name, file) {
  await F.openClient(p, name);
  await p.setInputFiles('#detail-photo-input', file);
  await p.waitForTimeout(1500);
}
async function newDevice(b) {
  const device = await H.setup(b);
  await device.ctx.addInitScript(refs => { window.__refs = refs; }, [REF_A, REF_B, SIG_A, SIG_C]);
  return device;
}
/** Firma que se ve en la ficha del cliente ('' si no se ve). */
async function shownSignature(p, name) {
  await F.openClient(p, name);
  // (la fila está en «Detalles del crédito», que viene plegado: se mira la fila, no si está a la vista)
  return until(() => p.evaluate(() => { const img = document.querySelector('#detail-signature'); return !document.querySelector('#detail-signature-row').hidden && img.src.startsWith('data:image/') ? img.src : ''; }), 8000);
}
/** Firma con el dedo en el recuadro del formulario. */
async function drawSignature(p) {
  const pad = p.locator('#client-signature');
  await pad.scrollIntoViewIfNeeded();
  const box = await pad.boundingBox();
  await p.mouse.move(box.x + 20, box.y + box.height / 2); await p.mouse.down();
  for (let i = 1; i <= 8; i += 1) await p.mouse.move(box.x + 20 + i * 18, box.y + box.height / 2 + (i % 2 ? -14 : 14));
  await p.mouse.up();
}

(async () => {
  const b = await chromium.launch();
  const start = seedDb();

  // ── 1. Celular del trabajador con los datos de antes (foto dentro de la ficha) ──
  const W = await newDevice(b);
  await setDb(W.p, start);
  await H.login(W.p, 'pablo', 'Pablo#2026', S.SECRET_W, 'w'); await waitIdle(W.p); await W.p.waitForTimeout(4000);
  const before = await stats(W.p);
  check('trabajador: ve las fotos que vienen dentro de la ficha', (await avatarsWithPhoto(W.p)).length === 3, JSON.stringify(await avatarsWithPhoto(W.p)));
  const seeded = await offlineKeys(W.p);
  check('trabajador: guarda esas fotos y firmas en el celular con su huella', Object.values(seeded).every(Boolean) && Object.keys(seeded).length === 4, JSON.stringify(seeded));
  check('trabajador: ve la firma que viene dentro de la ficha', (await shownSignature(W.p, 'KIMBERLY PRUEBA')) === sigA);
  check('trabajador: no cambia las fichas ni sube fotos (eso lo hace el admin)', (await H.db(W.p)).tables.client_photos.length === 0 && (await H.db(W.p)).tables.clients.filter(c => c.data.photoData).length === 3 && (await H.db(W.p)).tables.clients.filter(c => c.data.signatureData).length === 2);
  await W.p.close();

  // ── 2. El admin abre la versión nueva: pasa las fotos a la tabla ──
  const A = await newDevice(b);
  await setDb(A.p, start);
  await H.login(A.p, 'admin', 'Admin#2026', S.SECRET_A, 'a'); await waitIdle(A.p);
  const migrated = await until(async () => { const db = await H.db(A.p); return db.tables.clients.every(c => !c.data.photoData && !c.data.signatureData) ? db : null; }, 40000);
  check('admin: pasa las fotos y firmas de las fichas a la tabla', Boolean(migrated));
  const after = migrated || await H.db(A.p);
  const photos = after.tables.client_photos.filter(r => r.id.endsWith('.jpg'));
  const signatures = after.tables.client_photos.filter(r => r.id.endsWith('.png'));
  check('admin: la foto repetida queda una sola vez (2 fotos para 3 cartulinas)', photos.length === 2 && photos.map(r => r.id).sort().join() === [REF_A, REF_B].sort().join(), photos.map(r => r.id).join());
  check('admin: cada foto queda con su ruta y su contenido exacto', photos.every(r => r.route_id === 'miradores' && r.data === (r.id === REF_A ? photoA : photoB)));
  const [kim] = serverClient(after, 'KIMBERLY PRUEBA'), [maria] = serverClient(after, 'MARIA PRUEBA'), [fer] = serverClient(after, 'FERNELIS PRUEBA');
  check('admin: las fichas quedan con la referencia', kim.photo === REF_A && maria.photo === REF_A && fer.photo === REF_B, `${kim.photo} ${maria.photo} ${fer.photo}`);
  check('admin: las firmas quedan en la tabla, exactas, con su referencia en la ficha', signatures.length === 2 && kim.signature === SIG_A && fer.signature === SIG_C && !maria.signature
    && signatures.every(r => r.route_id === 'miradores' && r.data === (r.id === SIG_A ? sigA : sigC)), `${kim.signature} ${fer.signature}`);
  const routeData = JSON.stringify(after.tables.clients.filter(c => c.route_id === 'miradores'));
  check('admin: las fichas ya no llevan la foto ni la firma', !routeData.includes('data:image/'));
  await A.p.waitForTimeout(3000);
  check('admin: no vuelve a subir nada (una vez por foto o firma)', (await stats(A.p)).inserts === 4, String((await stats(A.p)).inserts));

  // ── 3. El celular del paso 1 recibe las fichas ya pasadas ──
  const W2 = await W.ctx.newPage();
  await setDb(W2, after);
  await W2.goto(`${H.APP}&mockSession=w`); await W2.waitForTimeout(1500); await waitIdle(W2); await W2.waitForTimeout(4000);
  const reopened = await stats(W2);
  const memoryW = await W2.evaluate(async () => { const st = await import('./js/core/store.js'); const all = Object.values(st.clients); return [all.filter(c => c.photo).length, all.filter(c => c.photoData).length, all.filter(c => c.signature).length, all.filter(c => c.signatureData).length].join('/'); });
  check('trabajador: recibe las fichas con la referencia (sin la foto ni la firma adentro)', memoryW === '3/0/2/0', memoryW);
  check('trabajador: NO vuelve a bajar las fotos ni las firmas (ya las tenía)', !(reopened.byTable.client_photos > 0), JSON.stringify(reopened.byTable));
  check('trabajador: sigue viendo las 3 fotos', (await avatarsWithPhoto(W2)).length === 3, JSON.stringify(await avatarsWithPhoto(W2)));
  check('trabajador: sigue viendo la firma', (await shownSignature(W2, 'FERNELIS PRUEBA')) === sigC);
  check('trabajador: aun así no bajó nada', !((await stats(W2)).byTable.client_photos > 0));
  await W2.close();

  // ── 4. Celular nuevo: descarga liviana, baja las fotos de su ruta, luego sin señal ──
  const N = await newDevice(b);
  await setDb(N.p, after);
  await H.login(N.p, 'pablo', 'Pablo#2026', S.SECRET_W, 'n'); await waitIdle(N.p);
  await until(async () => (await avatarsWithPhoto(N.p)).length === 3, 20000);
  const fresh = await stats(N.p);
  await until(async () => (await stats(N.p)).byTable.client_photos === 4, 15000);
  const freshAll = await stats(N.p);
  check('celular nuevo: baja las fotos y firmas de su ruta una sola vez (2 fotos + 2 firmas)', freshAll.byTable.client_photos === 4, JSON.stringify(freshAll.byTable));
  check('celular nuevo: ve las 3 fotos', (await avatarsWithPhoto(N.p)).length === 3);
  console.log(`     descarga de los clientes · antes (foto adentro) ${kb(before.bytesByTable.clients)} · ahora ${kb(fresh.bytesByTable.clients)} + fotos y firmas ${kb(freshAll.bytesByTable.client_photos || 0)} (solo la primera vez)`);
  check('celular nuevo: los clientes pesan mucho menos', fresh.bytesByTable.clients < before.bytesByTable.clients / 3);
  await N.p.evaluate(() => localStorage.setItem('mock-start-offline', '1'));
  await N.p.reload(); await N.p.waitForTimeout(4000);
  check('celular nuevo SIN señal: sigue viendo las 3 fotos', (await avatarsWithPhoto(N.p)).length === 3, JSON.stringify(await avatarsWithPhoto(N.p)));
  check('celular nuevo SIN señal: ve la firma', (await shownSignature(N.p, 'KIMBERLY PRUEBA')) === sigA);
  await N.p.evaluate(() => localStorage.removeItem('mock-start-offline'));
  await N.p.reload(); await N.p.waitForTimeout(1500); await waitIdle(N.p);
  const reopenN = await stats(N.p);
  check('celular nuevo al reabrir: no vuelve a bajar fotos', !(reopenN.byTable.client_photos > 0), JSON.stringify(reopenN.byTable));

  // ── 5a. Foto nueva con señal (cliente sin foto) ──
  await choosePhoto(N.p, 'CLIENTE4 PRUEBA', await realImage(N.p, '#2a6'));
  const withNew = await until(async () => { const db = await H.db(N.p); const c = serverClient(db, 'CLIENTE4 PRUEBA')[0]; return c?.photo && db.tables.client_photos.some(r => r.id === c.photo) ? db : null; }, 20000);
  const c4 = withNew && serverClient(withNew, 'CLIENTE4 PRUEBA')[0];
  check('foto nueva: la ficha guarda solo la referencia', Boolean(c4?.photo) && !c4.photoData, JSON.stringify(c4 && { photo: c4.photo, inline: Boolean(c4.photoData) }));
  const row4 = withNew?.tables.client_photos.find(r => r.id === c4?.photo);
  check('foto nueva: queda en la tabla con su ruta y quién la subió', row4?.route_id === 'miradores' && row4.created_by === 'u-pablo' && row4.data.startsWith('data:image/jpeg'), JSON.stringify(row4 && { route: row4.route_id, by: row4.created_by }));

  // ── 5b. Foto nueva sin señal: se ve de una vez y se sube sola al volver ──
  await N.p.evaluate(() => window.__mockSupabase.setOffline(true));
  await choosePhoto(N.p, 'CLIENTE5 PRUEBA', await realImage(N.p, '#a26'));
  const offlineState = await N.p.evaluate(async () => {
    const photos = await import('./js/core/photos.js'); const st = await import('./js/core/store.js');
    const c = Object.values(st.clients).find(x => x.name === 'CLIENTE5 PRUEBA');
    return { pending: photos.pendingPhotoUploads(), photo: c.photo || '', shown: document.querySelector('#detail-avatar img')?.src.startsWith('data:image/') || false };
  });
  check('sin señal: la foto se ve de una vez y queda en cola', offlineState.pending === 1 && Boolean(offlineState.photo) && offlineState.shown, JSON.stringify(offlineState));
  check('sin señal: el servidor aún no la tiene', !(await H.db(N.p)).tables.client_photos.some(r => r.id === offlineState.photo));
  await N.p.evaluate(() => { window.__mockSupabase.setOffline(false); window.dispatchEvent(new Event('online')); });
  const uploaded = await until(async () => { const db = await H.db(N.p); return db.tables.client_photos.some(r => r.id === offlineState.photo) && serverClient(db, 'CLIENTE5 PRUEBA')[0]?.photo === offlineState.photo; }, 30000);
  check('al volver la señal: la foto y la ficha llegan al servidor', uploaded);
  check('al volver la señal: no queda nada en cola', await N.p.evaluate(async () => (await import('./js/core/photos.js')).pendingPhotoUploads()) === 0);

  // ── 5c. Renovar (firmando): la cartulina nueva usa la misma foto, sin otra copia; la firma va aparte ──
  const photosBefore = (await H.db(N.p)).tables.client_photos.filter(r => r.id.endsWith('.jpg')).length;
  await F.pay(N.p, 'KIMBERLY PRUEBA', 150);
  if (!(await N.p.locator('#new-client-modal.active').isVisible().catch(() => false))) {
    await F.openClient(N.p, 'KIMBERLY PRUEBA'); await N.p.getByRole('button', { name: /Renovar/i }).first().click(); await N.p.waitForTimeout(700);
  }
  await N.p.fill('#new-client-form [name=principal]', '200').catch(() => {});
  await drawSignature(N.p);
  await N.p.locator('#new-client-submit').click(); await N.p.waitForTimeout(1500); await F.confirmModals(N.p);
  await waitIdle(N.p); await N.p.waitForTimeout(2000);
  const renewed = await H.db(N.p);
  const kimCards = serverClient(renewed, 'KIMBERLY PRUEBA');
  check('renovación: la cartulina nueva tiene la misma foto', kimCards.length === 2 && kimCards.every(c => c.photo === REF_A && !c.photoData), JSON.stringify(kimCards.map(c => c.photo)));
  check('renovación: no se crea otra copia de la foto', renewed.tables.client_photos.filter(r => r.id.endsWith('.jpg')).length === photosBefore, `${photosBefore} → ${renewed.tables.client_photos.filter(r => r.id.endsWith('.jpg')).length}`);
  const newCard = kimCards.find(c => !c.renewedTo);
  const newSig = renewed.tables.client_photos.find(r => r.id === newCard?.signature);
  check('firma nueva: la cartulina guarda solo la referencia', Boolean(newCard?.signature) && newCard.signature !== SIG_A && !newCard.signatureData && Boolean(newCard.signedAt), JSON.stringify(newCard && { signature: newCard.signature, inline: Boolean(newCard.signatureData), signedAt: newCard.signedAt }));
  check('firma nueva: queda en la tabla con su ruta y quién la subió', newSig?.route_id === 'miradores' && newSig.created_by === 'u-pablo' && newSig.data.startsWith('data:image/png'), JSON.stringify(newSig && { route: newSig.route_id, by: newSig.created_by }));
  const newCardId = renewed.tables.clients.find(c => c.data === newCard || (c.data.name === 'KIMBERLY PRUEBA' && !c.data.renewedTo))?.id;
  await N.p.evaluate(async id => (await import('./js/features/clients/client-detail.js')).openClient(id), newCardId);
  const newShown = await until(() => N.p.evaluate(() => document.querySelector('#detail-signature').src), 8000);
  check('firma nueva: se ve en la ficha', newShown === newSig?.data, newShown ? newShown.slice(0, 30) : 'no se ve');

  // ── 5d. Solicitud de cambio de foto (trabajador) y aprobación (admin) ──
  await choosePhoto(N.p, 'FERNELIS PRUEBA', await realImage(N.p, '#26a'));
  await waitIdle(N.p); await N.p.waitForTimeout(2500);
  let db = await H.db(N.p);
  const request = db.tables.pending_requests.map(r => r.data).find(r => r.type === 'photo-change' && r.clientName === 'FERNELIS PRUEBA');
  check('solicitud: lleva solo la referencia de la foto nueva', Boolean(request?.photo) && !request.photoData && db.tables.client_photos.some(r => r.id === request.photo), JSON.stringify(request && { photo: request.photo, inline: Boolean(request.photoData) }));
  check('solicitud: la ficha sigue con la foto anterior hasta aprobarla', serverClient(db, 'FERNELIS PRUEBA')[0].photo === REF_B);
  const A2 = await A.ctx.newPage();
  await setDb(A2, db);
  await A2.goto(`${H.APP}&mockSession=a`); await A2.waitForTimeout(1500); await waitIdle(A2);
  await A2.evaluate(() => { document.querySelector('#admin-menu-toggle')?.click(); });
  await A2.waitForTimeout(300);
  await A2.locator('[data-admin-section="pending"]').first().click({ force: true }); await A2.waitForTimeout(1500);
  const compare = await until(() => A2.evaluate(() => { const item = [...document.querySelectorAll('#pending-list > *')].find(x => x.textContent.includes('FERNELIS')); const n = item ? [...item.querySelectorAll('img')].filter(img => !img.hidden && img.src.startsWith('data:image/')).length : -1; return n === 2 ? n : 0; }), 10000);
  check('admin: ve la foto actual y la nueva para comparar', compare === 2, String(compare));
  await A2.locator(`[data-pending-action="approve"][data-pending-id="${request?.id}"]`).click(); await A2.waitForTimeout(600);
  await F.confirmModals(A2); await waitIdle(A2); await A2.waitForTimeout(1500);
  db = await H.db(A2);
  check('aprobada: la ficha queda con la foto nueva (referencia)', serverClient(db, 'FERNELIS PRUEBA')[0].photo === request?.photo && !serverClient(db, 'FERNELIS PRUEBA')[0].photoData);

  // ── 5e. Otra ruta: no puede ver las fotos de miradores ──
  const T = await newDevice(b);
  await setDb(T.p, db);
  await H.login(T.p, 'tivo', 'Tivo#2026', SECRET_T, 't'); await waitIdle(T.p);
  const seen = await T.p.evaluate(async refs => {
    const { backend } = await import('./js/core/backend.js'); const client = await backend();
    const all = await client.from('client_photos').select('id');
    const one = await client.from('client_photos').select('data').eq('id', refs[0]).maybeSingle();
    return { all: all.data?.length ?? -1, one: Boolean(one.data) };
  }, [REF_A]);
  check('otra ruta: no ve ninguna foto de miradores', seen.all === 0 && !seen.one, JSON.stringify(seen));
  const forged = await T.p.evaluate(async () => {
    const { backend } = await import('./js/core/backend.js'); const client = await backend();
    const { error } = await client.from('client_photos').insert({ id: `${'0'.repeat(32)}.jpg`, route_id: 'miradores', data: 'data:image/jpeg;base64,AAAA' });
    return error?.code || 'sin error';
  });
  check('otra ruta: no puede subir fotos a miradores', forged === '42501', forged);

  await b.close();
  console.log(failures ? `\n${failures} FALLA(S)` : '\nTodo OK');
  process.exit(failures ? 1 : 0);
})();
