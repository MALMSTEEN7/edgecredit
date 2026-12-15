// Acciones del trabajador en la interfaz.
async function openClient(p, name) {
  await p.locator('.nav-item', { hasText: 'Directorio' }).first().click(); await p.waitForTimeout(700);
  await p.getByText(name, { exact: false }).locator('visible=true').first().click(); await p.waitForTimeout(900);
}
async function confirmModals(p) {
  for (let i = 0; i < 4; i++) { if (await p.locator('#custom-modal').isVisible().catch(() => false)) { await p.click('#custom-modal-save'); await p.waitForTimeout(500); } }
}
async function pay(p, name, thousands) {
  await openClient(p, name);
  await p.getByRole('button', { name: /Registrar Pago/i }).first().click(); await p.waitForTimeout(500);
  await p.fill('#payment-amount', String(thousands)); await p.waitForTimeout(200);
  await p.getByRole('button', { name: /Confirmar pago/i }).click(); await p.waitForTimeout(700);
  await confirmModals(p);
}
async function renew(p, name, principalThousands) {
  if (!(await p.locator('#new-client-modal.active').isVisible().catch(() => false))) {
    await openClient(p, name);
    await p.getByRole('button', { name: /Renovar/i }).first().click(); await p.waitForTimeout(700);
  }
  await p.fill('#new-client-form [name=principal]', String(principalThousands)).catch(async () => {});
  await p.locator('#new-client-submit').click(); await p.waitForTimeout(1500);
  await confirmModals(p);
}
module.exports = { openClient, pay, renew, confirmModals };
