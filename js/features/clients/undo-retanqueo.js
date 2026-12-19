/**
 * features/clients/undo-retanqueo · Deshacer el último retanqueo de una cartulina (solo el admin).
 *
 * Se abre desde la ficha (lista de retanqueos) y desde Movimientos (línea «RETANQUEO»). Antes de
 * hacerlo muestra cómo queda la cartulina y la liquidación: si el retanqueo no ha entrado a un
 * cierre, sale de «Préstamos» y de la base de hoy; si ya entró, se corrige ese cierre.
 */

import { customModalError } from '../../core/dom.js';
import { state } from '../../core/state.js';
import { clients, persistBusinessData, routeSettlements } from '../../core/store.js';
import { syncCancelledCard, undoRetanqueoInRoute } from '../../domain/accounting.js';
import { dayRecord, ledgerDifference, syncRouteCollections } from '../../domain/ledger.js';
import { undoRetanqueoCard, undoableRetanqueo } from '../../domain/restructure.js';
import { formatDate, formatMoney } from '../../shared/format.js';
import { openCustomModal } from '../../ui/custom-modal.js';
import { showToast } from '../../ui/toast.js';

const money = value => formatMoney(Number(value) || 0);
const signed = value => `${Number(value) > 0 ? '+' : Number(value) < 0 ? '−' : ''}${formatMoney(Math.abs(Number(value) || 0))}`;
/** «Etiqueta antes → después», o null si no cambia. */
const step = (label, before, after, format = money) => (format(before) === format(after) ? null : `${label} ${format(before)} → ${format(after)}`);

function cardChanges(before, after) {
  return [
    step('Préstamo', before.principal, after.principal),
    step('Total', before.total, after.total),
    step('Saldo', before.balance, after.balance),
    step('Cuota', before.installment, after.installment),
    step('Cuotas', before.installments, after.installments, String),
    step('Inicio', before.creditStartDate, after.creditStartDate, formatDate),
    step('Plazo', before.totalDays, after.totalDays, days => `${days} días`),
    step('Cuotas pagadas', before.paid, after.paid, String),
  ].filter(Boolean).join(' · ');
}

function routeChanges(route, after, result) {
  if (result.kind === 'none') return 'No se toca (este retanqueo no quedó sumado en el cobro).';
  if (result.kind === 'live') {
    return [step('Préstamos de hoy', route.loans, after.loans), step('Base de hoy', route.base, after.base), 'sale de la lista de préstamos'].filter(Boolean).join(' · ');
  }
  const day = result.date;
  const old = dayRecord(route, day);
  const now = dayRecord(after, day);
  return [
    `Cierre del ${formatDate(day)}:`,
    step('préstamos', old.loans, now.loans),
    step('seguros', old.insurance, now.insurance),
    step('base', old.base, now.base),
    step('efectivo entregado', old.cashDelivered, now.cashDelivered) || 'el efectivo entregado no cambia',
    step('diferencia', ledgerDifference(old), ledgerDifference(now), signed),
    result.days?.length || result.base ? step('base de hoy', route.base, after.base) : null,
  ].filter(Boolean).join(' · ');
}

export function openUndoRetanqueo(clientId, { onDone } = {}) {
  const client = clients[clientId];
  if (state.userRole !== 'admin' || !client) return;
  const entry = undoableRetanqueo(client);
  if (!entry) { showToast('Solo se puede deshacer el último cambio de la cartulina, y ese no es un retanqueo.'); return; }
  // Prueba en una copia: si no se puede, se dice por qué sin abrir nada.
  const preview = structuredClone(client);
  const error = undoRetanqueoCard(preview);
  if (error) { showToast(error); return; }
  const route = routeSettlements[client.route];
  const previewRoute = route ? structuredClone(route) : null;
  const result = route ? undoRetanqueoInRoute(previewRoute, clientId, entry) : { kind: 'none' };
  openCustomModal({
    title: 'Deshacer retanqueo',
    description: `${client.name}: se quita el retanqueo del ${formatDate(entry.date)} (${money(entry.extra)} más, intereses ${money(entry.interest)}, seguros ${money(entry.insurance)}${entry.by ? ` · ${entry.by}` : ''}). La cartulina vuelve a como estaba antes; los abonos que hizo después siguen descontados del saldo.`,
    submitLabel: 'Deshacer retanqueo',
    fields: [
      { type: 'note', label: 'La cartulina', value: cardChanges(client, preview) || 'sin cambios' },
      { type: 'note', label: 'La liquidación', value: route ? routeChanges(route, previewRoute, result) : 'La cartulina no tiene cobro.' },
    ],
    onSubmit: () => {
      const card = clients[clientId];
      const current = undoableRetanqueo(card);
      if (!current || current.at !== entry.at) { customModalError.textContent = 'La cartulina cambió mientras tanto: ciérrala y vuelve a abrirla.'; return false; }
      const failed = undoRetanqueoCard(card);
      if (failed) { customModalError.textContent = failed; return false; }
      const liveRoute = routeSettlements[card.route];
      const done = undoRetanqueoInRoute(liveRoute, clientId, current);
      syncCancelledCard(card, clientId);
      if (liveRoute) syncRouteCollections(clients, { [card.route]: liveRoute });
      persistBusinessData();
      onDone?.();
      const where = done.kind === 'live' ? ' Salió de Préstamos y de la base de hoy.' : done.kind === 'closed' ? ` Se corrigió el cierre del ${formatDate(done.date)}.` : '';
      showToast(`Retanqueo deshecho: saldo ${money(card.balance)}, cuota ${money(card.installment)}.${where}`);
    },
  });
}
