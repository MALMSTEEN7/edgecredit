// La casilla «Cobro» de la liquidación no se escribe (es la suma de los abonos): tocarla lleva a
// «Abonos del día», y tocar un abono abre su cartulina con el historial para corregirlo.
// Uso: python3 -m http.server 8099 (en la carpeta del proyecto) y luego  node cobro-abonos.js
const { chromium } = require('playwright'); const H = require('./h'); const S = require('./seed');
let failures = 0;
const check = (label, ok, detail = '') => { console.log(`${ok ? 'OK   ' : 'FALLA'} ${label}${detail ? ` · ${detail}` : ''}`); if (!ok) failures += 1; };

(async () => {
  const b = await chromium.launch(); const { p } = await H.setup(b);
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
  await p.evaluate(today => {
    const db = JSON.parse(localStorage.getItem('mock-supabase-db'));
    const base = db.tables.clients[1].data;
    const at = new Date(Date.now() - 600e3).toISOString();
    db.tables.clients.push({ id: 'client-2000000000002', route_id: 'miradores', updated_at: new Date().toISOString(), data: Object.assign(JSON.parse(JSON.stringify(base)), {
      name: 'ABONO PRUEBA', balance: 100000, total: 160000, principal: 130000, installment: 30000, totalPaidAmount: 60000,
      payments: [{ date: today, at, amount: 60000, method: 'cash', receiptData: '', receiptName: '' }] }) });
    localStorage.setItem('mock-supabase-db', JSON.stringify(db));
  }, today);
  await H.login(p, 'admin', 'Admin#2026', S.SECRET_A, 'a'); await p.waitForTimeout(2500);

  const input = p.locator('#metric-collections');
  check('el Cobro sigue siendo de solo lectura', await input.evaluate(el => el.readOnly));
  const rows = p.locator('#day-payments-body tr[data-payment-client]');
  check('los abonos del día se pueden tocar', await rows.count() > 0, `${await rows.count()} abonos`);

  await p.locator('.collections-card').scrollIntoViewIfNeeded();
  await input.click({ force: true }); await p.waitForTimeout(500);
  const toast = await p.getByText('El Cobro es la suma de estos abonos', { exact: false }).last().innerText().catch(() => '');
  check('tocar el Cobro explica de dónde sale', /suma de estos abonos/.test(toast), toast.slice(0, 160));
  check('resalta la lista de abonos', await p.locator('.day-payments').evaluate(el => el.classList.contains('is-highlighted')));
  await p.waitForTimeout(900);
  const inView = await p.locator('.day-payments').evaluate(el => { const r = el.getBoundingClientRect(); return r.top < innerHeight && r.bottom > 0; });
  check('baja hasta la lista de abonos', inView);
  await p.screenshot({ path: 'cobro-abonos-1.png' });

  const row = p.locator('#day-payments-body tr[data-payment-client="client-2000000000002"]');
  check('el abono de prueba está en la lista', await row.count() === 1);
  await row.click(); await p.waitForTimeout(1500);
  check('abre la cartulina del cliente', await p.locator('#detalle-cliente').isVisible() && (await p.locator('#detail-name').innerText()) === 'ABONO PRUEBA');
  check('con el historial de abonos abierto', await p.locator('#payment-history').evaluate(el => el.open));
  check('con los botones para corregir el abono', await p.locator('#payment-history-list [data-payment-action]').count() > 0);
  const historyInView = await p.locator('#payment-history').evaluate(el => { const r = el.getBoundingClientRect(); return r.top < innerHeight && r.bottom > 0; });
  check('y baja hasta el historial', historyInView);
  await p.screenshot({ path: 'cobro-abonos-2.png' });

  console.log(failures ? `\n${failures} FALLA(S)` : '\nTODO OK');
  await b.close(); process.exit(failures ? 1 : 0);
})();
