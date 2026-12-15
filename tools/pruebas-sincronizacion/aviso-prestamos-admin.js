// Red de seguridad del admin: cartulina creada cuyo préstamo no se sumó a la ruta.
const { chromium } = require('playwright'); const H = require('./h'); const S = require('./seed');
(async () => { const b = await chromium.launch(); const { p } = await H.setup(b);
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
  await p.evaluate(today => {
    const db = JSON.parse(localStorage.getItem('mock-supabase-db'));
    const src = db.tables.clients[0];
    const ts = Date.now() - 3600e3;
    const card = JSON.parse(JSON.stringify(src.data));
    Object.assign(card, { name: 'KIMBERLY PRUEBA', principal: 600000, total: 720000, balance: 720000, insuranceAmount: 60000, insuranceCollectedAt: today, insuranceCollectedTs: ts, creditStartDate: today, renewedFrom: src.id, payments: [], totalPaidAmount: 0 });
    db.tables.clients.push({ id: `client-${ts}`, route_id: 'miradores', data: card, updated_at: new Date().toISOString() });
    src.data.renewedTo = `client-${ts}`; src.data.balance = 0;
    localStorage.setItem('mock-supabase-db', JSON.stringify(db));
  }, today);
  await H.login(p, 'admin', 'Admin#2026', S.SECRET_A, 'a'); await p.waitForTimeout(2500);
  const box = p.locator('#metric-loans-check');
  console.log('aviso visible:', await box.isVisible(), '|', (await box.innerText().catch(() => '')).replace(/\n/g, ' '));
  await box.scrollIntoViewIfNeeded(); await p.screenshot({ path: 'safety1.png', clip: await p.locator('.loans-card').boundingBox() });
  // Intentar cerrar: debe avisar
  await p.locator('#verify-close-route').scrollIntoViewIfNeeded(); await p.click('#verify-close-route'); await p.waitForTimeout(600);
  console.log('al cerrar:', (await p.locator('#custom-modal').innerText()).replace(/\n/g, ' ').slice(0, 220));
  await p.click('#custom-modal-cancel').catch(() => p.keyboard.press('Escape'));
  await p.waitForTimeout(400);
  await box.locator('button').click(); await p.waitForTimeout(3000);
  const r = await H.route(p);
  console.log('tras «Sumar»: aviso visible', await box.isVisible(), '· servidor préstamos', r.loans, 'base', r.base, 'seguros mes', r.monthlyInsurance, 'lista', r.loansNew.length, '· campo', await p.inputValue('#metric-loans'));
  await b.close(); })();
