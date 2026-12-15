const { chromium } = require('playwright'); const { totp } = require('./totp'); const S = require('./seed');
const APP = 'http://localhost:8099/index.html?dev&nosw';
async function setup(browser) {
  const ctx = await browser.newContext({ viewport: { width: 420, height: 860 }, locale: 'es-CO', timezoneId: 'America/Bogota', geolocation: { latitude: 7.9, longitude: -72.54, accuracy: 5 }, permissions: ['geolocation'] });
  await ctx.addInitScript({ path: require('path').join(__dirname, '..', 'supabase-mock.js') });
  await ctx.addInitScript(() => { window.EDGECREDIT_BACKEND = { url: 'http://mock.local', key: 'mock-key' }; });
  const p = await ctx.newPage();
  await p.goto('http://localhost:8099/manifest.webmanifest');
  await p.evaluate(db => { localStorage.clear(); localStorage.setItem('mock-supabase-db', JSON.stringify(db)); }, S.db);
  return { ctx, p };
}
async function login(p, user, pass, secret, session) {
  p.on('pageerror', e => console.log('PAGEERR', session, e.message.slice(0, 200)));
  p.on('console', m => { if (m.type() === 'error' || /Historial|choque/i.test(m.text())) console.log('CONSOLE', session, m.text().slice(0, 200)); });
  await p.goto(`${APP}&mockSession=${session}`); await p.waitForTimeout(1500);
  await p.fill('#login-user', user); await p.fill('#login-password', pass);
  await p.click('button[type=submit]'); await p.waitForTimeout(1500);
  const code = p.locator('#two-factor-form input').first();
  if (await code.isVisible().catch(() => false)) {
    await code.fill(totp(secret)); await p.locator('#two-factor-form button[type=submit]').click(); await p.waitForTimeout(2500);
  }
}
const db = p => p.evaluate(() => JSON.parse(localStorage.getItem('mock-supabase-db')));
const route = async p => (await db(p)).tables.routes.find(r => r.id === 'miradores').data;
module.exports = { setup, login, db, route, S, APP };
