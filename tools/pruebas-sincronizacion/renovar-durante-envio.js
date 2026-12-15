// Red lenta: el envío del abono queda «colgado» y mientras tanto el trabajador renueva.
const { chromium } = require('playwright'); const H = require('./h'); const F = require('./flow');
(async () => { const b = await chromium.launch(); const { p } = await H.setup(b);
  await H.login(p, 'pablo', 'Pablo#2026', H.S.SECRET_W, 'w'); await p.waitForTimeout(1500);
  await p.evaluate(() => window.__mockSupabase.setWriteDelay(15000));
  await F.pay(p, 'KIMBERLY PRUEBA', 150);
  await p.waitForTimeout(+(process.argv[2] || 0));
  await F.renew(p, 'KIMBERLY PRUEBA', 600);
  await p.evaluate(() => window.__mockSupabase.setWriteDelay(0));
  await p.waitForTimeout(40000);
  const r = await H.route(p); const d = await H.db(p);
  const kim = d.tables.clients.filter(c => c.data.name === 'KIMBERLY PRUEBA').map(c => [c.id.slice(-4), c.data.balance, (c.data.renewedTo || '').slice(-4)]);
  const loc = await p.evaluate(() => 1);
  console.log('SERVIDOR loans', r.loans, 'base', r.base, 'coll', r.collections, 'loansNew', r.loansNew.length, '|', JSON.stringify(kim));
  console.log('AUDIT', JSON.stringify(d.tables.audit_log.filter(a => a.table_name === 'routes').map(a => a.changes.map(c => c.p.join('.')).join(','))));
  await b.close(); })();
