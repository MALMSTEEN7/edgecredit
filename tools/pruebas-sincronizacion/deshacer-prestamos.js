// Borrar una cartulina creada hoy la saca de la liquidación (como si no se hubiera creado), y
// «Deshacer retanqueo» devuelve la cartulina y corrige el cobro (hoy sin cerrar o un día cerrado).
// Uso: python3 -m http.server 8099 (en la carpeta del proyecto) y luego  node deshacer-prestamos.js
const { chromium } = require('playwright'); const H = require('./h'); const S = require('./seed');
let failures = 0;
const check = (label, ok, detail = '') => { console.log(`${ok ? 'OK   ' : 'FALLA'} ${label}${detail ? ` · ${detail}` : ''}`); if (!ok) failures += 1; };
const bogota = ms => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });

(async () => {
  const b = await chromium.launch(); const { p } = await H.setup(b);
  const now = Date.now();
  const today = bogota(now);
  const yesterday = bogota(now - 86400e3);
  const yesterdayLate = Date.parse(`${yesterday}T23:00:00-05:00`);
  await p.evaluate(({ today, yesterday, now, yesterdayLate }) => {
    const db = JSON.parse(localStorage.getItem('mock-supabase-db'));
    const base = db.tables.clients[1].data;
    const card = (extra) => Object.assign(JSON.parse(JSON.stringify(base)), extra);
    const route = db.tables.routes[0].data;
    // 1) Cartulina creada hoy (préstamo 5.000, seguros 500) y ya sumada a la liquidación.
    const newTs = now - 3600e3;
    db.tables.clients.push({ id: `client-${newTs}`, route_id: 'miradores', updated_at: new Date().toISOString(), data: card({
      name: 'ELIS PRUEBA', principal: 5000, total: 6000, balance: 6000, installment: 200, installments: 30, frequency: 'daily', insuranceAmount: 500,
      creditStartDate: today, insuranceCollectedAt: today, insuranceCollectedTs: newTs, payments: [], totalPaidAmount: 0, paid: 0 }) });
    // 2) Cartulina con un retanqueo hecho AYER (día ya cerrado): 60.000 más, intereses 12.000, seguros 6.000.
    const at = new Date(yesterdayLate).toISOString();
    const payments = [['2026-11-27', 60000], ['2026-12-04', 60000], [yesterday, 60000]].map(([date, amount], i) => ({ date, at: `${date}T15:00:00.000Z`, amount, method: 'cash', cycleIndex: -1, beforeRestructure: true, receiptData: '', receiptName: '' }));
    db.tables.clients.push({ id: 'client-2000000000001', route_id: 'miradores', updated_at: new Date().toISOString(), data: card({
      name: 'HELDER PRUEBA', principal: 260000, total: 312000, balance: 132000, installment: 33000, installments: 4, totalDays: 30, term: '30 días', frequency: 'weekly',
      creditStartDate: yesterday, paid: 0, paidPeriodIndexes: [], schedulePaidBaseline: 0, payments, totalPaidAmount: 180000,
      extraInsurance: [{ date: yesterday, ts: yesterdayLate, amount: 6000, reason: 'Retanqueo' }],
      restructures: [{ type: 'retanqueo', date: yesterday, at, by: 'Administrador (solicitó Pablo)', extra: 60000, interest: 12000, insurance: 6000,
        before: { balance: 60000, total: 240000, principal: 200000, totalDays: 30, creditStartDate: '2026-11-20' } }] }) });
    // Cierre de ayer con el retanqueo adentro (no cuadró: sobraban 33.000).
    route.ledger = { [yesterday]: { closed: true, closedTs: yesterdayLate + 600e3, base: 940000, loans: 360000, insurance: 36000, collections: 161000, cashDelivered: 774000, transfers: 0, otherExpenses: 0, cashOut: 0, paymentsCount: 3 } };
    route.lastClosure = { date: yesterday, submittedAt: new Date(yesterdayLate + 600e3).toISOString(), difference: 33000, carriedBase: 774000, snapshot: {}, after: { base: 774000, loans: 0, collections: 0, cashDelivered: 0, otherExpenses: 0 } };
    Object.assign(route, { base: 774500, loans: 5000, monthlyInsurance: 6500, collections: 0,
      loansNew: [{ name: 'ELIS PRUEBA', clientId: `client-${newTs}`, amount: 5000 }, { name: 'HELDER PRUEBA (retanqueo)', clientId: 'client-2000000000001', amount: 60000 }],
      loansEntered: [{ name: 'ELIS PRUEBA', clientId: `client-${newTs}`, amount: 6000 }, { name: 'HELDER PRUEBA (retanqueo)', clientId: 'client-2000000000001', amount: 72000 }] });
    localStorage.setItem('mock-supabase-db', JSON.stringify(db));
    localStorage.setItem('test-new-id', `client-${newTs}`);
  }, { today, yesterday, now, yesterdayLate });
  await H.login(p, 'admin', 'Admin#2026', S.SECRET_A, 'a'); await p.waitForTimeout(2500);
  const newId = await p.evaluate(() => localStorage.getItem('test-new-id'));

  // ── 1) Borrar la cartulina de hoy ──
  await p.evaluate(async id => { const m = await import('/js/features/clients/directory.js'); m.removeClient(id); }, newId);
  await p.waitForTimeout(400);
  const modalText = (await p.locator('#custom-modal').innerText()).replace(/\n/g, ' ');
  check('el aviso de borrar dice qué pasa en la liquidación', /Préstamos \$\s?5\.000 → \$\s?0/.test(modalText) && /Base/.test(modalText), modalText.slice(0, 260));
  await p.click('#custom-modal-save'); await p.waitForTimeout(3000);
  let route = await H.route(p);
  check('préstamos baja 5.000', route.loans === 0, `loans ${route.loans}`);
  check('base baja los seguros (500)', route.base === 774000, `base ${route.base}`);
  check('seguros del mes baja 500', route.monthlyInsurance === 6000, `seguros mes ${route.monthlyInsurance}`);
  check('sale de las listas de préstamos', !route.loansNew.some(e => e.clientId === newId) && !route.loansEntered.some(e => e.clientId === newId));
  check('el retanqueo de otro cliente sigue en la lista', route.loansNew.some(e => e.clientId === 'client-2000000000001'));
  const warning = await p.locator('#metric-loans-check').isVisible().catch(() => false);
  check('sin aviso de «Préstamos» descuadrado', !warning);

  // ── 2) Deshacer el retanqueo de ayer (día cerrado) desde Movimientos/ficha ──
  await p.evaluate(async () => { const m = await import('/js/features/clients/undo-retanqueo.js'); m.openUndoRetanqueo('client-2000000000001'); });
  await p.waitForTimeout(400);
  const undoText = (await p.locator('#custom-modal').innerText()).replace(/\n/g, ' ');
  console.log('      modal:', undoText.slice(0, 520));
  check('el aviso muestra el cierre de ayer', /Cierre del/.test(undoText) && /préstamos \$\s?360\.000 → \$\s?300\.000/.test(undoText), '');
  await p.click('#custom-modal-save'); await p.waitForTimeout(3000);
  const db = await H.db(p);
  const helder = db.tables.clients.find(c => c.id === 'client-2000000000001').data;
  route = db.tables.routes.find(r => r.id === 'miradores').data;
  check('saldo vuelve a 60.000', helder.balance === 60000, `saldo ${helder.balance}`);
  check('préstamo y total vuelven', helder.principal === 200000 && helder.total === 240000, `${helder.principal} / ${helder.total}`);
  check('cuota y plazo vuelven', helder.installment === 60000 && helder.creditStartDate === '2026-11-20' && helder.totalDays === 30, `${helder.installment} · ${helder.creditStartDate}`);
  check('los abonos vuelven a contar', helder.payments.every(x => !x.beforeRestructure) && helder.paid === 3, `pagadas ${helder.paid} · ciclos ${helder.payments.map(x => x.cycleIndex)}`);
  check('sin retanqueo ni sus seguros', !(helder.restructures || []).length && !(helder.extraInsurance || []).length);
  const day = route.ledger[yesterday];
  check('cierre de ayer: préstamos 300.000, seguros 30.000, base 934.000', day.loans === 300000 && day.insurance === 30000 && day.base === 934000, JSON.stringify({ loans: day.loans, insurance: day.insurance, base: day.base, cash: day.cashDelivered }));
  check('el efectivo entregado de ayer no cambia (no cuadró)', day.cashDelivered === 774000);
  check('la base de hoy no cambia', route.base === 774000, `base ${route.base}`);
  check('el retanqueo sale de la lista del cobro', !route.loansNew.some(e => e.clientId === 'client-2000000000001'));

  // ── 3) Movimientos: una línea por retanqueo y texto al tocar ──
  await p.evaluate(() => document.querySelector('[data-admin-section="audit"]')?.click()); await p.waitForTimeout(2500);
  const lines = await p.locator('#audit-screen .term-line').allInnerTexts();
  console.log('      movimientos:', lines.length, 'líneas'); lines.slice(0, 12).forEach(l => console.log('       ', l.replace(/\n/g, ' | ').slice(0, 160)));
  const undoLine = p.locator('#audit-screen .term-line', { hasText: 'RETANQUEO DESHECHO' }).first();
  check('el deshacer sale en una sola línea', await p.locator('#audit-screen .term-line', { hasText: 'RETANQUEO DESHECHO' }).count() === 1);
  await undoLine.click(); await p.waitForTimeout(300);
  const detail = await p.locator('#audit-screen .term-detail').innerText().catch(() => '');
  console.log('      detalle:', detail.replace(/\n/g, ' | ').slice(0, 400));
  check('al tocar sale el texto del movimiento', /volvió a como estaba antes/.test(detail) && /lo hizo/.test(detail));
  await undoLine.click(); await p.waitForTimeout(200);

  // ── 4) Retanqueo hecho hoy y deshecho desde Movimientos (sin cerrar: vuelve Préstamos y la base) ──
  const before = await H.route(p);
  await p.evaluate(async () => {
    const store = await import('/js/core/store.js'); const r = await import('/js/domain/restructure.js');
    const id = 'client-1000000000002'; const client = store.clients[id];
    r.retanqueoCard(client, { extra: 50000, interest: 10000, insurance: 5000, totalDays: 28 });
    r.recordRetanqueoInRoute(store.routeSettlements[client.route], client, id, { extra: 50000, interest: 10000, insurance: 5000 });
    store.persistBusinessData();
  });
  await p.waitForTimeout(3000);
  const mid = await H.route(p);
  check('el retanqueo de hoy suma 50.000 a préstamos y 5.000 a la base', mid.loans === before.loans + 50000 && mid.base === before.base + 5000, `${before.loans}→${mid.loans} · ${before.base}→${mid.base}`);
  await p.evaluate(() => document.querySelector('[data-admin-section="audit"]')?.click()); await p.waitForTimeout(2500);
  const maria = await p.locator('#audit-screen .term-line', { hasText: 'MARIA PRUEBA' }).allInnerTexts();
  maria.forEach(l => console.log('       ', l.replace(/\n/g, ' | ').slice(0, 170)));
  check('el retanqueo sale en una línea por la cartulina y una por el cobro', maria.length === 2, `${maria.length} líneas`);
  await p.locator('#audit-screen .term-line', { hasText: 'MARIA PRUEBA' }).filter({ hasText: 'plazo nuevo' }).first().click(); await p.waitForTimeout(300);
  await p.locator('#audit-screen .term-detail').scrollIntoViewIfNeeded();
  await p.screenshot({ path: 'movimientos-detalle.png', fullPage: false });
  const buttons = await p.locator('#audit-screen .term-actions button').allInnerTexts();
  check('la línea ofrece «deshacer retanqueo» y no «deshacer» suelto', buttons.includes('[ deshacer retanqueo ]') && !buttons.includes('[ deshacer ]') && !buttons.includes('[ deshacer todo el movimiento ]'), buttons.join(' '));
  await p.locator('#audit-screen .term-actions button', { hasText: 'deshacer retanqueo' }).click(); await p.waitForTimeout(400);
  console.log('      modal:', (await p.locator('#custom-modal').innerText()).replace(/\n/g, ' ').slice(0, 400));
  await p.click('#custom-modal-save'); await p.waitForTimeout(3000);
  const after = await H.route(p);
  const mariaCard = (await H.db(p)).tables.clients.find(c => c.id === 'client-1000000000002').data;
  check('préstamos y base vuelven a como estaban', after.loans === before.loans && after.base === before.base, `${after.loans} · ${after.base}`);
  check('la cartulina vuelve a su saldo', mariaCard.balance === 120000 && !(mariaCard.restructures || []).length, `saldo ${mariaCard.balance}`);
  await b.close();
  console.log(failures ? `\n${failures} FALLA(S)` : '\nTODO OK');
  process.exit(failures ? 1 : 0);
})();
