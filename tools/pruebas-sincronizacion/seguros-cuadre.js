// «Cuadrar seguros» se lleva solo los seguros ya guardados en el cierre de caja: el cobro guardado
// después del cuadre (aunque sea del mismo día) y los seguros de hoy sin guardar pasan al próximo cuadre.
const { chromium } = require('playwright'); const H = require('./h'); const S = require('./seed');
const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
const shift = (iso, n) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const at = (iso, hour) => Date.parse(`${iso}T${String(hour).padStart(2, '0')}:00:00-05:00`);
const [d4, d3, d2] = [shift(today, -4), shift(today, -3), shift(today, -2)];
const short = iso => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const money = n => `$ ${n.toLocaleString('es-CO')}`.replace(/,/g, '.');
let fails = 0;
const check = (label, ok, extra = '') => { if (!ok) fails += 1; console.log(`${ok ? 'OK' : 'FALLA'} · ${label}${extra ? ` · ${extra}` : ''}`); };

(async () => {
  if (d4.slice(0, 7) !== today.slice(0, 7)) { console.log('OK · (se omite: la prueba necesita 4 días del mismo mes antes de hoy)'); return; }
  const b = await chromium.launch(); const { p } = await H.setup(b);
  await p.evaluate(({ today, d4, d3, d2, t }) => {
    const db = JSON.parse(localStorage.getItem('mock-supabase-db'));
    const route = db.tables.routes[0].data;
    // Tres días guardados; el cuadre del día d2 se hizo a las 10 a. m., ANTES de guardar el cobro de ese día (8 p. m.).
    route.ledger = {
      [d4]: { base: 0, collections: 0, loans: 0, otherExpenses: 0, cashDelivered: 0, insurance: 100000, closed: true, closedTs: t.d4 },
      [d3]: { base: 0, collections: 0, loans: 0, otherExpenses: 0, cashDelivered: 0, insurance: 50000, closed: true, closedTs: t.d3 },
      [d2]: { base: 0, collections: 0, loans: 0, otherExpenses: 0, cashDelivered: 0, insurance: 30000, closed: true, closedTs: t.d2 },
    };
    route.insuranceCuts = [{ ts: t.cut, date: d2, amount: 150000, by: 'Administrador' }];
    // Seguros cobrados hoy, sin cobro guardado todavía.
    const card = db.tables.clients[1].data;
    Object.assign(card, { insuranceAmount: 60000, insuranceCollectedAt: today, insuranceCollectedTs: Date.now() - 3600e3, creditStartDate: today });
    localStorage.setItem('mock-supabase-db', JSON.stringify(db));
  }, { today, d4, d3, d2, t: { d4: at(d4, 20), d3: at(d3, 20), d2: at(d2, 20), cut: at(d2, 10) } });
  await H.login(p, 'admin', 'Admin#2026', S.SECRET_A, 'a'); await p.waitForTimeout(2000);
  if (await p.locator('#admin-menu-toggle').isVisible()) await p.click('#admin-menu-toggle');
  await p.click('[data-admin-section="reports"]'); await p.waitForTimeout(600);
  await p.click('[data-report-tab="monthly"]'); await p.waitForTimeout(600);
  const text = sel => p.locator(sel).innerText().then(t => t.replace(/\s+/g, ' ').trim()).catch(() => '');

  const body = await text('#monthly-insurance-body');
  check('el cuadre viejo cubre solo lo guardado antes de cuadrar', /Cuadre: \$ 150\.000/.test(body), body);
  const foot = await text('#monthly-insurance-foot');
  check('el cobro guardado después del cuadre pasa al próximo cuadre', foot.includes(`(${short(d2)})`) && foot.includes('pasan al próximo cuadre'), foot);
  check('por cuadrar = solo lo guardado después del cuadre', (await text('#monthly-insurance')) === money(30000), await text('#monthly-insurance'));
  const note = await text('#monthly-insurance-unsaved');
  check('aviso de los seguros de hoy sin guardar', note.includes(money(60000)) && note.includes('pasan al próximo cuadre'), note);
  const button = p.locator('#insurance-cut-button');
  check('botón con lo guardado (sin lo de hoy)', (await button.innerText()).includes(money(30000)) && await button.isEnabled(), await button.innerText());

  await button.click(); await p.waitForTimeout(500);
  const modal = await text('#custom-modal');
  check('el aviso dice que lo de hoy pasa al próximo cuadre', modal.includes(`guardados hasta el ${short(d2)}`) && modal.includes(`El cobro de hoy (${short(today)}) aún no se guarda: sus seguros pasan al próximo cuadre`), modal.slice(0, 260));
  check('el aviso ya no dice que lo de hoy entra a este cuadre', !/también entran a este cuadre/.test(modal));
  await p.locator('#custom-modal button[type=submit]').click(); await p.waitForTimeout(2500);

  const route = await H.route(p);
  const cut = route.insuranceCuts.at(-1);
  check('el cuadre nuevo queda guardado con su límite', route.insuranceCuts.length === 2 && cut.amount === 30000 && cut.until === d2 && cut.date === today, JSON.stringify(cut));
  check('tras cuadrar: nada por cuadrar y botón apagado', (await text('#monthly-insurance')) === money(0) && !(await button.isEnabled()), `${await text('#monthly-insurance')} · ${await button.innerText()}`);
  check('detalle de los cuadres del mes', (await text('#insurance-cut-detail')).includes(money(30000)), await text('#insurance-cut-detail'));
  await b.close();
  console.log(fails ? `FALLA · ${fails} comprobaciones fallaron` : 'OK · todo bien');
  process.exitCode = fails ? 1 : 0;
})();
