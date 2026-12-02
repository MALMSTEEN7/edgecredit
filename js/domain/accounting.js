/**
 * domain/accounting · Efectos contables de altas, cambios de ruta y cancelaciones
 * sobre la liquidación de cada ruta.
 */

import { clients, routeSettlements } from '../core/store.js';
import { localDateISO } from '../shared/dates.js';
import { closureOfPayment, dayRecord, ensureLedger, ledgerDifference } from './ledger.js';

/**
 * Cierre en que entró el préstamo de una cartulina (o null si todavía no se ha cerrado).
 * Las cartulinas traídas del sistema anterior no entraron a ningún cierre de EdgeCredit.
 */
export function closedLoanDay(route, client, clientId) {
  if (!route || !client || client.importedFrom) return null;
  ensureLedger(route);
  const date = client.insuranceCollectedAt || client.deliveredOn || client.creditStartDate;
  if (!date) return null;
  const closed = Object.keys(route.ledger).filter(day => route.ledger[day]?.closed).sort();
  // Día más viejo que el libro (cierres ya depurados): no se toca ningún día.
  if (!closed.length || date < closed[0]) return null;
  const ts = Number(client.insuranceCollectedTs) || Number(String(clientId).match(/(\d{12,})/)?.[1]) || 0;
  const day = closureOfPayment(route, { date, at: ts ? new Date(ts).toISOString() : undefined });
  return day && !route.ledger[day]?.imported ? day : null;
}

/**
 * Corrige el cierre del día en que se entregó el préstamo (préstamo y seguros), no el día de
 * hoy. Igual que al corregir un abono de un día cerrado: si ese día cerró cuadrado, el efectivo
 * entregado sigue al cambio (y la base de hoy, si salió de ese cierre y no fue sábado); si no
 * cerró cuadrado, cambia el descuadre. Devuelve lo que se ajustó.
 */
function adjustClosedLoan(route, day, client, { loans = 0, insurance = 0 }) {
  const record = route.ledger[day];
  const squared = ledgerDifference(dayRecord(route, day)) === 0;
  // Préstamo «sin afectar la base»: su capital también entró a la base ese día.
  const baseChange = insurance + (client.noBaseImpact ? loans : 0);
  const cash = baseChange - loans;
  record.loans = Math.max(0, Number(record.loans || 0) + loans);
  record.insurance = Math.max(0, Number(record.insurance || 0) + insurance);
  record.base = Number(record.base || 0) + baseChange;
  const adjustment = { date: day, loans, insurance, cash: squared ? cash : 0, difference: squared ? 0 : -cash, base: false };
  if (squared && cash) record.cashDelivered = Math.max(0, Number(record.cashDelivered || 0) + cash);
  const latest = Object.keys(route.ledger).filter(date => route.ledger[date]?.closed).sort().at(-1);
  const [year, month, date] = day.split('-').map(Number);
  const saturday = new Date(year, month - 1, date).getDay() === 6;
  if (squared && cash && day === latest && !saturday) {
    route.base = Math.max(0, Number(route.base || 0) + cash);
    adjustment.base = true;
    if (route.lastClosure?.date === day && route.lastClosure.carriedBase !== undefined) route.lastClosure.carriedBase = Math.max(0, Number(route.lastClosure.carriedBase || 0) + cash);
  }
  return adjustment;
}

export function updateClientLoanAccounting(client, clientId, oldState, newState) {
  const oldRoute = routeSettlements[oldState.route];
  const newRoute = routeSettlements[newState.route];
  if (!newRoute) return;
  [oldRoute, newRoute].filter(Boolean).forEach(route => {
    route.loansEntered ||= [];
    route.loansNew ||= [];
  });
  const updateListRow = (route, listName, amount, remove = false) => {
    const list = route[listName];
    const index = list.findIndex(entry => entry.clientId === clientId);
    if (remove) {
      if (index >= 0) list.splice(index, 1);
    } else if (index >= 0) {
      list[index] = { ...list[index], name: client.name, amount };
    } else {
      list.unshift({ name: client.name, clientId, amount });
    }
  };
  const moved = oldState.route !== newState.route;
  if (moved && oldRoute) {
    oldRoute.loans = Math.max(0, Number(oldRoute.loans || 0) - oldState.principal);
    // Préstamo «sin afectar la base»: su capital también está en la base (new-client.js).
    if (client.noBaseImpact) oldRoute.base = Number(oldRoute.base || 0) - oldState.principal;
    updateListRow(oldRoute, 'loansEntered', 0, true);
    updateListRow(oldRoute, 'loansNew', 0, true);
    newRoute.loans = Number(newRoute.loans || 0) + newState.principal;
    if (client.noBaseImpact) newRoute.base = Number(newRoute.base || 0) + newState.principal;
    updateListRow(newRoute, 'loansEntered', newState.total);
    updateListRow(newRoute, 'loansNew', newState.principal);
    return;
  }
  const delta = newState.principal - oldState.principal;
  const insuranceDelta = Number(newState.insurance ?? 0) - Number(oldState.insurance ?? 0);
  // Cartulina traída del sistema anterior: su préstamo no está en ningún día de EdgeCredit.
  if (client.importedFrom) return null;
  const day = closedLoanDay(newRoute, client, clientId);
  if (day) {
    // Préstamo de un día ya cerrado: se corrige ESE día, no el de hoy.
    if (!delta && !insuranceDelta) return null;
    return adjustClosedLoan(newRoute, day, client, { loans: delta, insurance: insuranceDelta });
  }
  newRoute.loans = Math.max(0, Number(newRoute.loans || 0) + delta);
  // Los seguros se cobran al entregar el préstamo y entran a la base del día.
  newRoute.base = Number(newRoute.base || 0) + insuranceDelta + (client.noBaseImpact ? delta : 0);
  updateListRow(newRoute, 'loansEntered', newState.total);
  updateListRow(newRoute, 'loansNew', newState.principal);
  return null;
}

export function addCancelledCard(client, clientId, date = localDateISO()) {
  const route = routeSettlements[client.route];
  if (!route) return;
  route.cardsCancelled ||= [];
  if (!route.cardsCancelled.some(item => item.clientId === clientId)) {
    route.cardsCancelled.unshift({ name: client.name, clientId, amount: client.total, date });
  }
}

/**
 * Una tarjeta (cartulina) solo cuenta como CANCELADA cuando la deuda quedó en cero.
 * Si el saldo vuelve a ser mayor que cero (p. ej. el admin corrige o elimina un abono),
 * se retira de la lista de canceladas de su ruta.
 */
export function syncCancelledCard(client, clientId, date = localDateISO()) {
  if (!client) return;
  if (Number(client.balance) <= 0) { addCancelledCard(client, clientId, client.settledAt || date); return; }
  Object.values(routeSettlements).forEach(route => {
    if (route.cardsCancelled?.length) route.cardsCancelled = route.cardsCancelled.filter(entry => entry.clientId !== clientId);
  });
}

/** Limpia las listas: quita tarjetas cuyo cliente aún debe y agrega las saldadas que falten. */
export function normalizeCancelledCards() {
  Object.values(routeSettlements).forEach(route => {
    route.cardsCancelled = (route.cardsCancelled || []).filter(entry => {
      const client = clients[entry.clientId];
      return !client || Number(client.balance) <= 0; // cliente eliminado: se conserva el registro histórico
    });
  });
  Object.entries(clients).forEach(([clientId, client]) => { if (Number(client.balance) <= 0) addCancelledCard(client, clientId, client.settledAt || localDateISO()); });
}
