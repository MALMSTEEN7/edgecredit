/**
 * features/admin/settlement · Liquidación (cuadre de caja) y cierre de ruta con descuadre.
 */

import { adminFeedback, routeSelect, settlementInputs } from '../../core/dom.js';
import { state } from '../../core/state.js';
import { backend, backendEnabled } from '../../core/backend.js';
import { syncActive, syncOnline } from '../../core/sync.js';
import { clients, pendingRequests, persistBusinessData, routeSettlements } from '../../core/store.js';
import { carriedBase, closureCutoff, isDayClosed, mondayBaseFor, routeCollections, unclosedPreviousDay, otherExpensesNote, paymentStamp, pendingRoutePayments, recordClosure, setOtherExpensesNote, syncRouteCollections } from '../../domain/ledger.js';
import { insurancePendingClose, pendingInsuranceEntries } from '../../domain/insurance.js';
import { baseTransfersSince } from '../../domain/base-transfer.js';
import { cardLabel } from '../../domain/person-cards.js';
import { localDateISO } from '../../shared/dates.js';
import { formatDate, formatMoney, routeKey } from '../../shared/format.js';
import { openCustomModal } from '../../ui/custom-modal.js';
import { showToast } from '../../ui/toast.js';
import { enterAdminDirectory, renderAdminRoute } from './admin-shell.js';
import { renderRoutePicker } from './route-picker.js';
import { renderClientsBulk } from '../clients/directory.js';
import { openClient } from '../clients/client-detail.js';
import { cancelledSinceClosureTotal, deliveredLoans } from '../../domain/route-day.js';

const CLOSURE_FIELDS = ['collections', 'base', 'loans', 'otherExpenses', 'cashDelivered'];

// Cobros cuyo cierre se está guardando en este momento (evita el doble toque).
const closingRoutes = new Set();
const CLOSE_BUTTON_LABEL = 'Verificar y Cerrar Ruta <span aria-hidden="true">→</span>';

/**
 * ¿El servidor ya tiene cerrado hoy este cobro? Lo pudo cerrar otra pestaña u otro equipo cuyo
 * cambio aún no llega aquí. Sin servidor, sin señal o si no responde a tiempo: null (no se sabe;
 * queda la revisión local).
 */
async function serverClosedToday(routeId, dateISO = localDateISO()) {
  if (!backendEnabled() || !syncActive() || !syncOnline()) return null;
  try {
    const db = await backend();
    const query = db.from('routes').select('data').eq('id', routeId).maybeSingle();
    const timeout = new Promise(resolve => window.setTimeout(() => resolve({ timedOut: true }), 6000));
    const result = await Promise.race([query, timeout]);
    if (result?.timedOut || result?.error || !result?.data) return null;
    return isDayClosed(result.data.data, dateISO) ? result.data.data : false;
  } catch {
    return null;
  }
}

const CLOSE_WEEKDAYS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

/** «lunes 23/11» */
function closeDayLabel(dateISO) {
  const [year, month, day] = dateISO.split('-').map(Number);
  return `${CLOSE_WEEKDAYS[new Date(year, month - 1, day).getDay()]} ${String(day).padStart(2, '0')}/${String(month).padStart(2, '0')}`;
}

/** Hora en que se guardó el cierre de hoy del cobro (texto), o '' si no se sabe. */
function closureTime(route) {
  const ts = Date.parse(route?.lastClosure?.submittedAt || '') || Number(route?.ledger?.[localDateISO()]?.closedTs) || 0;
  return ts ? new Date(ts).toLocaleTimeString('es-CO', { hour: 'numeric', minute: '2-digit' }) : '';
}

/**
 * Botón «Verificar y Cerrar Ruta»: deshabilitado si el cobro elegido ya se cerró hoy (o se
 * está cerrando). El día siguiente vuelve a habilitarse solo.
 */
export function refreshCloseButton() {
  const button = document.querySelector('#verify-close-route');
  if (!button) return;
  const routeId = routeSelect.value;
  const route = routeSettlements[routeId];
  const closed = Boolean(route) && isDayClosed(route);
  const closing = closingRoutes.has(routeId);
  button.disabled = !route || closed || closing;
  button.dataset.closed = closed ? 'true' : '';
  if (closed) {
    const time = closureTime(route);
    button.textContent = `✓ Cobro de hoy ya guardado${time ? ` (${time})` : ''}`;
    button.title = 'Este cobro ya se cerró hoy. Se puede volver a cerrar mañana. Para corregir el día guardado usa Reportes.';
  } else if (closing) {
    button.textContent = 'Guardando el cierre…';
    button.title = '';
  } else {
    if (button.innerHTML !== CLOSE_BUTTON_LABEL) button.innerHTML = CLOSE_BUTTON_LABEL;
    button.title = '';
  }
}

/** Estado del cierre de hoy: 'closed' (enviado y sin cambios), 'changed' (editado después) o null. */
function closureStatus(route) {
  const closure = route?.lastClosure;
  if (!closure || closure.date !== localDateISO()) return null;
  // Tras el cierre el día se reinicia: se compara contra los valores que quedaron después del reinicio.
  const reference = closure.after || closure.snapshot;
  return CLOSURE_FIELDS.every(field => Number(route[field] || 0) === Number(reference?.[field] || 0)) ? 'closed' : 'changed';
}

/** Solicitudes del trabajador de ese cobro que esperan revisión del admin. */
function pendingRequestCount(routeId) {
  return pendingRequests.filter(request => request?.status === 'pending' && routeKey(request.routeId || request.route) === routeId).length;
}

/**
 * Marca en el selector de cobros: ✓ ya cuadrado y enviado hoy (⚠ si cambió después) y un
 * punto azul neón después del nombre si el cobro tiene solicitudes pendientes por revisar.
 */
export function refreshRouteOptions() {
  [...routeSelect.options].forEach(option => {
    const route = routeSettlements[option.value];
    if (!route) return;
    const status = closureStatus(route);
    const name = route.name || option.value;
    const pending = pendingRequestCount(option.value);
    // El menú visible (route-picker.js) dibuja estos datos con el punto neón.
    option.dataset.name = name;
    option.dataset.status = status || '';
    option.dataset.pending = String(pending);
    option.textContent = `${status === 'closed' ? '✓ ' : status === 'changed' ? '⚠ ' : ''}${name}${pending ? ' (pendientes)' : ''}`;
  });
  renderRoutePicker();
  const route = routeSettlements[routeSelect.value];
  const status = closureStatus(route);
  const badge = document.querySelector('#route-closure-status');
  badge.hidden = !status;
  badge.dataset.status = status || '';
  if (status === 'closed') {
    const time = new Date(route.lastClosure.submittedAt).toLocaleTimeString('es-CO', { hour: 'numeric', minute: '2-digit' });
    badge.textContent = `✓ Cuadrado y enviado hoy, ${time}`;
  } else if (status === 'changed') {
    badge.textContent = '⚠ Cambió después del cierre de hoy: esos valores quedan para el próximo cierre. Para corregir el día guardado usa Reportes.';
  }
}

/**
 * Reinicio del día al cerrar el cobro. Lo único que pasa al día siguiente es el efectivo:
 * se convierte en la base del nuevo día. Cobros, préstamos, gastos, otros gastos, seguros
 * y efectivo entregado vuelven a 0. El sábado el efectivo se entrega, así que la base
 * del lunes arranca en 0, salvo la «Base para el lunes» que el admin asigne ese sábado.
 */
function resetRouteDay(route, routeId, transfers = 0, dateISO = localDateISO()) {
  const computedCash = Number(route.collections || 0) + Number(route.base || 0) - Number(route.loans || 0) - Number(route.otherExpenses || 0);
  const cash = Number(route.cashDelivered || 0) > 0 ? Number(route.cashDelivered) : Math.max(0, computedCash);
  const [year, month, day] = dateISO.split('-').map(Number);
  const saturday = new Date(year, month - 1, day).getDay() === 6;
  // Lo que entró por transferencia está en el banco: no pasa a la base del día siguiente.
  // El sábado solo pasa la base para el lunes que haya asignado el admin.
  const carried = saturday ? mondayBaseFor(route, dateISO) : Math.max(0, cash - transfers);
  route.collections = 0;
  route.loans = 0;
  route.otherExpenses = 0;
  route.cashDelivered = 0;
  // La base del día siguiente (la misma que ve el trabajador) arranca con ese efectivo.
  route.base = carried;
  route.baseBank = 0;
  return { cash, carried, saturday };
}

/**
 * Al empezar un día nuevo, la base de cada ruta (y la caja de su trabajador) toma el efectivo
 * del último día cerrado. Solo una vez por día y solo si hoy todavía no hay movimientos, para
 * no pisar préstamos, cobros o una base que el admin ya haya asignado. Devuelve true si cambió algo.
 */
export function applyCarriedBases(today = localDateISO()) {
  let changed = false;
  Object.entries(routeSettlements).forEach(([routeId, route]) => {
    if (!route || route.baseCarriedOn === today || route.lastClosure?.date === today) return;
    const started = ['collections', 'loans', 'otherExpenses', 'cashDelivered'].some(field => Number(route[field] || 0) !== 0);
    if (started) return;
    const carried = carriedBase(route, today, date => transfersOn(routeId, date));
    if (!carried) return;
    // Traspasos de base hechos después de ese cierre (ya movieron la base): se conservan.
    const closedTs = Number(route.ledger?.[carried.date]?.closedTs) || 0;
    route.base = carried.amount + (closedTs ? baseTransfersSince(route, closedTs) : 0);
    route.baseBank = 0;
    route.baseCarriedOn = today;
    route.baseCarriedFrom = carried.date;
    changed = true;
  });
  return changed;
}

/** Abonos de la ruta recibidos por transferencia en una fecha. */
function transfersOn(routeId, dateISO) {
  return Object.values(clients).reduce((sum, client) => {
    if (client?.route !== routeId) return sum;
    return sum + (client.payments || []).filter(payment => payment.date === dateISO && payment.method === 'transfer').reduce((total, payment) => total + (Number(payment.amount) || 0), 0);
  }, 0);
}

/**
 * Abonos de la ruta pendientes de cierre: los de hoy y los de días anteriores en que no se
 * cerró la ruta (suman en el cobro hasta el cierre). Tras «Verificar y cerrar ruta» salen.
 */
export function renderDayPayments(routeId) {
  const today = localDateISO();
  const rows = pendingRoutePayments(clients, routeId, routeSettlements[routeId]);
  const total = rows.reduce((sum, row) => sum + Number(row.payment.amount), 0);
  const earlier = rows.filter(row => row.payment.date < today).length;
  const body = document.querySelector('#day-payments-body');
  body.replaceChildren(...rows.map(({ clientId, client, payment }) => {
    const row = document.createElement('tr');
    row.classList.toggle('is-earlier-day', payment.date < today);
    // Tocar el abono abre la cartulina con su historial, donde se edita o elimina.
    row.className += ' day-payment-row';
    row.dataset.paymentClient = clientId;
    row.tabIndex = 0;
    row.title = 'Abrir la cartulina para corregir este abono';
    const name = document.createElement('th');
    name.scope = 'row';
    const card = cardLabel(clients, clientId);
    name.textContent = card ? `${client.name} · ${card}` : client.name;
    const date = document.createElement('td');
    date.className = 'day-payment-date';
    date.textContent = paymentStamp(payment);
    const method = document.createElement('td');
    method.textContent = payment.method === 'transfer' ? 'Transferencia' : 'Efectivo';
    const amount = document.createElement('td');
    amount.className = 'numeric';
    amount.textContent = formatMoney(payment.amount);
    row.append(name, date, method, amount);
    return row;
  }));
  const foot = document.querySelector('#day-payments-foot');
  foot.replaceChildren();
  if (rows.length) {
    const row = document.createElement('tr');
    row.innerHTML = '<th scope="row" colspan="3">Total abonos</th><td class="numeric"></td>';
    row.lastElementChild.textContent = formatMoney(total);
    foot.append(row);
  }
  document.querySelector('#day-payments-wrap').hidden = !rows.length;
  document.querySelector('#day-payments-empty').hidden = Boolean(rows.length);
  document.querySelector('#day-payments-summary').textContent = rows.length
    ? `${rows.length} abono${rows.length === 1 ? '' : 's'} · ${formatMoney(total)}${earlier ? ` · ${earlier} de días sin cerrar` : ''}`
    : 'Sin abonos hoy';
}

/** Al tocar el Cobro: explica de dónde sale y baja a la lista de abonos, resaltándola un momento. */
function showDayPayments(event) {
  event?.target?.blur?.();
  const section = document.querySelector('.day-payments');
  const count = document.querySelectorAll('#day-payments-body tr').length;
  showToast(count
    ? 'El Cobro es la suma de estos abonos. Toca un abono para corregirlo o eliminarlo en su cartulina.'
    : 'No hay abonos desde el último cierre: el Cobro está en $0. Se suma solo al registrar abonos.');
  if (!section) return;
  section.scrollIntoView({ behavior: 'smooth', block: 'start' });
  section.classList.remove('is-highlighted');
  void section.offsetWidth; // reinicia la animación si se toca dos veces seguidas
  section.classList.add('is-highlighted');
  window.setTimeout(() => section.classList.remove('is-highlighted'), 1800);
}

const isSaturday = () => new Date().getDay() === 6;

/** Menú «Base para el lunes»: se ve siempre, pero solo se puede cambiar los sábados. */
export function renderMondayBase(routeId) {
  const route = routeSettlements[routeId];
  const panel = document.querySelector('#monday-base');
  if (!route || !panel) return;
  const editable = isSaturday();
  const input = document.querySelector('#monday-base-amount');
  // Fuera del sábado se muestra la que quedó asignada el último sábado (si ya no se usó).
  const pending = route.mondayBase?.date && (editable ? route.mondayBase.date === localDateISO() : route.mondayBase.date >= lastSaturdayISO());
  const amount = pending ? Number(route.mondayBase.amount) || 0 : 0;
  if (document.activeElement !== input) input.value = pending ? String(amount) : '';
  input.disabled = !editable;
  document.querySelector('#monday-base-save').disabled = !editable;
  document.querySelector('#monday-base-summary').textContent = pending && amount ? formatMoney(amount) : editable ? 'Sin asignar' : 'Solo los sábados';
}

function lastSaturdayISO() {
  const date = new Date();
  date.setDate(date.getDate() - ((date.getDay() + 1) % 7));
  return localDateISO(date);
}

/** Guarda la base del lunes. Si el sábado ya se cerró, la base que dejó el cierre se ajusta ya. */
function saveMondayBase() {
  const routeId = routeSelect.value;
  const route = routeSettlements[routeId];
  if (!route || !isSaturday()) { showToast('La base para el lunes solo se puede asignar los sábados.'); return; }
  const today = localDateISO();
  const amount = Math.max(0, Math.round(Number(document.querySelector('#monday-base-amount').value) || 0));
  route.mondayBase = { amount, date: today, setAt: new Date().toISOString() };
  const closedToday = route.lastClosure?.date === today && route.ledger?.[today]?.closed;
  if (closedToday) {
    route.base = amount;
    route.baseBank = 0;
    route.lastClosure.carriedBase = amount;
    if (route.lastClosure.after) route.lastClosure.after.base = amount;
  }
  persistBusinessData();
  renderAdminRoute(routeId);
  refreshRouteOptions();
  showToast(amount ? `Base para el lunes de ${route.name}: ${formatMoney(amount)}.` : `${route.name} arranca el lunes en ${formatMoney(0)}.`);
}

/**
 * Red de seguridad: «Préstamos» debe ser la suma de las cartulinas entregadas desde el último
 * cierre. Si una cartulina quedó creada pero su préstamo no se sumó (p. ej. un envío que se cortó
 * por falta de señal), se avisa aquí y el admin la suma con un toque, igual que al crearla.
 */
export function loansCheck(routeId) {
  const route = routeSettlements[routeId];
  if (!route) return null;
  const loans = deliveredLoans(clients, routeId, route);
  const listed = new Set((route.loansNew || []).map(entry => entry.clientId));
  const missing = loans.filter(loan => loan.kind !== 'Retanqueo' && !listed.has(loan.clientId) && clients[loan.clientId]);
  const expected = loans.reduce((sum, loan) => sum + loan.principal, 0);
  return { expected, current: Number(route.loans || 0), missing };
}

function addMissingLoans(routeId) {
  const route = routeSettlements[routeId];
  const check = loansCheck(routeId);
  if (!route || !check?.missing.length) return;
  route.loansNew ||= [];
  route.loansEntered ||= [];
  check.missing.forEach(loan => {
    const client = clients[loan.clientId];
    const insurance = Number(client.insuranceAmount) || 0;
    // Lo mismo que al crear la cartulina (features/clients/new-client.js).
    route.loans = Number(route.loans || 0) + loan.principal;
    route.base = Number(route.base || 0) + insurance + (client.noBaseImpact ? loan.principal : 0);
    route.monthlyInsurance = (Number(route.monthlyInsurance) || 0) + insurance;
    route.loansNew.unshift({ name: client.name, clientId: loan.clientId, amount: loan.principal });
    route.loansEntered.unshift({ name: client.name, clientId: loan.clientId, amount: Number(client.total) || loan.amount });
  });
  persistBusinessData();
  renderAdminRoute(routeId);
  showToast(`Se sumaron ${check.missing.length} préstamo(s) a Préstamos y sus seguros a la Base.`);
}

export function renderLoansCheck(routeId) {
  const box = document.querySelector('#metric-loans-check');
  if (!box) return;
  const check = loansCheck(routeId);
  box.replaceChildren();
  if (!check || (!check.missing.length && check.expected === check.current)) { box.hidden = true; return; }
  const text = document.createElement('span');
  if (check.missing.length) {
    const total = check.missing.reduce((sum, loan) => sum + loan.principal, 0);
    text.textContent = `⚠ ${check.missing.length === 1 ? 'Un préstamo no está sumado' : `${check.missing.length} préstamos no están sumados`}: ${check.missing.map(loan => `${loan.name} (${formatMoney(loan.principal)})`).join(', ')}. Faltan ${formatMoney(total)}.`;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Sumar a Préstamos';
    button.addEventListener('click', () => addMissingLoans(routeId));
    box.append(text, button);
  } else {
    text.textContent = `⚠ Las cartulinas entregadas desde el último cierre suman ${formatMoney(check.expected)}; aquí dice ${formatMoney(check.current)}. Revísalo antes de cerrar.`;
    box.append(text);
  }
  box.hidden = false;
}

/**
 * Junto al título «Base»: los seguros que ya están sumados en la base y la base sin ellos.
 * Cuentan todos los cobrados desde el último cierre, aunque sean de días anteriores en que la
 * ruta no se cerró (rutas que se pasan un día de por medio): al guardar el cobro vuelven a cero.
 */
export function renderBaseBreakdown(routeId) {
  const route = routeSettlements[routeId];
  if (!route) return;
  const insurance = insurancePendingClose(clients, routeId, closureCutoff(route), localDateISO(), route);
  document.querySelector('#base-insurance-label').textContent = insurance.count ? `Seguros (${insurance.count})` : 'Seguros';
  document.querySelector('#base-insurance').textContent = `+ ${formatMoney(insurance.total)}`;
  document.querySelector('#base-own').textContent = formatMoney(Number(route.base || 0) - insurance.total);
  document.querySelector('#base-breakdown').title = insurance.total
    ? `La base de ${formatMoney(route.base)} incluye ${formatMoney(insurance.total)} de seguros cobrados desde el último cierre`
    : 'No hay seguros cobrados desde el último cierre';
}

/**
 * Seguros adicionales del cobro (cuadre de caja): el admin suma seguros aparte de los de cada
 * préstamo, con un comentario. No tocan ninguna cartulina. Entran a la base del día, al cierre y
 * a los reportes de seguros. Aquí se ven los de los préstamos (solo lectura) y se agregan,
 * corrigen o quitan (valor 0) los adicionales desde el último cierre.
 */
function openInsuranceEditor() {
  const routeId = routeSelect.value;
  const route = routeSettlements[routeId];
  if (!route) return;
  const cutoff = closureCutoff(route);
  const today = localDateISO();
  const all = pendingInsuranceEntries(clients, routeId, cutoff, today, route);
  const loanTotal = all.filter(entry => entry.kind !== 'adicional').reduce((sum, entry) => sum + entry.amount, 0);
  const loanCount = all.filter(entry => entry.kind !== 'adicional').length;
  const extras = all.filter(entry => entry.kind === 'adicional');
  openCustomModal({
    title: `Seguros · ${route.name}`,
    description: `Seguros de los préstamos desde el último cierre: ${formatMoney(loanTotal)} (${loanCount}). Aquí puedes sumar seguros adicionales, aparte de los de cada préstamo; entran a la base del día y a los reportes.`,
    fields: [
      ...extras.map((entry, index) => ({
        name: `extra${index}`, type: 'number', money: true, thousands: true, min: 0, step: 1, value: entry.amount, required: true,
        label: `Adicional de ${formatDate(entry.date)}${entry.note ? ` · ${entry.note}` : ''} (0 = quitar)`,
      })),
      { name: 'newAmount', label: 'Nuevo seguro adicional ($)', type: 'number', money: true, thousands: true, min: 0, step: 1, value: '', placeholder: 'Ej. 200' },
      { name: 'newNote', label: 'Comentario (opcional)', type: 'text', value: '', placeholder: 'Ej. Seguros cobrados aparte' },
    ],
    submitLabel: 'Guardar seguros',
    onSubmit: values => {
      route.extraInsurance ||= [];
      let delta = 0;
      extras.forEach((entry, index) => {
        const stored = route.extraInsurance.find(item => item.id === entry.id);
        if (!stored) return;
        const amount = Math.max(0, Math.round(Number(values[`extra${index}`]) || 0));
        delta += amount - (Number(stored.amount) || 0);
        stored.amount = amount;
      });
      route.extraInsurance = route.extraInsurance.filter(item => Number(item.amount) > 0 || item.date <= (cutoff?.date || ''));
      const added = Math.max(0, Math.round(Number(values.newAmount) || 0));
      if (added > 0) {
        const now = Date.now();
        route.extraInsurance.push({ id: `extra-${now}-${Math.random().toString(36).slice(2, 6)}`, date: today, ts: now, amount: added, note: String(values.newNote || '').trim(), at: new Date(now).toISOString(), by: 'Administrador' });
        delta += added;
      }
      if (!delta && !added) return;
      route.base = Number(route.base || 0) + delta;
      route.monthlyInsurance = Math.max(0, Number(route.monthlyInsurance || 0) + delta);
      persistBusinessData();
      renderAdminRoute(routeId);
      showToast(delta >= 0 ? `Seguros adicionales: la base sube ${formatMoney(delta)}.` : `Seguros adicionales: la base baja ${formatMoney(-delta)}.`);
    },
  });
}

/**
 * Casillas informativas de la liquidación (se calculan solas):
 * - «Canceladas»: suma del abono con que se canceló cada cartulina desde el último cierre (ese
 *   dinero ya está dentro del Cobro; se muestra aparte para revisarlo).
 * - Bajo «Efectivo»: cuánto de lo cobrado llegó por transferencia (está en el banco).
 */
export function renderSettlementExtras(routeId) {
  const route = routeSettlements[routeId];
  if (!route) return;
  const cancelled = cancelledSinceClosureTotal(clients, routeId, route);
  const input = document.querySelector('#metric-cancelled');
  if (input) input.value = cancelled.total;
  document.querySelector('#metric-cancelled-label').textContent = cancelled.count ? `Canceladas (${cancelled.count})` : 'Canceladas';
  document.querySelector('#metric-cancelled-note').textContent = cancelled.count
    ? `Abono final de ${cancelled.count === 1 ? 'la cartulina cancelada' : `las ${cancelled.count} cartulinas canceladas`}`
    : 'Sin cartulinas canceladas desde el último cierre';
  const transfers = pendingRoutePayments(clients, routeId, route)
    .filter(({ payment }) => payment.method === 'transfer')
    .reduce((sum, { payment }) => sum + (Number(payment.amount) || 0), 0);
  const note = document.querySelector('#metric-transfers-note');
  note.hidden = !transfers;
  note.textContent = transfers ? `Incluye ${formatMoney(transfers)} en transferencias` : '';
  note.title = 'Abonos recibidos por transferencia: están en el banco y no pasan a la base del día siguiente.';
}

/** Comentario de «Otros gastos» del día: es el mismo que sale en Reportes financieros. */
export function renderSettlementOtherNote(routeId) {
  const route = routeSettlements[routeId];
  if (!route) return;
  const note = otherExpensesNote(route, localDateISO());
  const preview = document.querySelector('#settlement-other-note-preview');
  preview.hidden = !note;
  preview.textContent = note.replace(/\n/g, ' · ');
  preview.title = note;
  document.querySelector('#settlement-other-note').textContent = note ? '💬 Editar' : '💬 Comentario';
}

function openSettlementOtherNote() {
  const routeId = routeSelect.value;
  const route = routeSettlements[routeId];
  if (!route) return;
  const today = localDateISO();
  openCustomModal({
    title: `Otros gastos · ${route.name}`,
    description: `Comentario de hoy (${formatMoney(route.otherExpenses || 0)} en otros gastos). Sale en Reportes financieros, en «Otros gastos» de este día.`,
    fields: [{ name: 'note', label: '¿En qué se gastó?', type: 'textarea', rows: 4, value: otherExpensesNote(route, today), placeholder: 'Ej. Pinchada $ 12.000, gasolina $ 20.000' }],
    submitLabel: 'Guardar comentario',
    onSubmit: values => {
      setOtherExpensesNote(route, today, values.note);
      persistBusinessData();
      renderSettlementOtherNote(routeId);
      showToast('Comentario guardado. Ya sale en Reportes financieros.');
    },
  });
}

export function renderRouteOperations(route) {
  if (!route) return;
  document.querySelector('#report-route-name').textContent = route.name.toLocaleUpperCase('es');
}

export function recalculateSettlement() {
  const route = state.activeSettlement;
  if (!route) return;
  // Efectivo entregado menos el que debía haber: positivo = sobra plata, negativo = falta.
  state.settlementDifference = Number(route.cashDelivered || 0) - (Number(route.collections || 0) + Number(route.base || 0) - Number(route.loans || 0) - Number(route.otherExpenses || 0));
  const difference = document.querySelector('#metric-difference');
  const differenceCard = document.querySelector('#difference-card');
  difference.textContent = formatMoney(state.settlementDifference);
  differenceCard.classList.toggle('is-balanced', state.settlementDifference === 0);
  differenceCard.classList.toggle('is-short', state.settlementDifference < 0);
  differenceCard.classList.toggle('is-surplus', state.settlementDifference > 0);
  document.querySelector('#difference-caption').textContent = state.settlementDifference === 0 ? 'Cuadre perfecto' : state.settlementDifference < 0 ? `Faltan ${formatMoney(Math.abs(state.settlementDifference))}` : `Sobran ${formatMoney(state.settlementDifference)}`;
  refreshCloseButton();
  const closedToday = isDayClosed(routeSettlements[routeSelect.value]);
  // Tras cerrar se conserva el mensaje del cierre (no se reemplaza por el aviso de faltante).
  if (!closedToday) adminFeedback.textContent = state.settlementDifference < 0 ? 'La ruta presenta un faltante; el envío requerirá confirmación para auditoría.' : '';
  refreshRouteOptions();
}

/** Registra los listeners del módulo. Se invoca una sola vez desde app.js. */
export function mount() {
  document.querySelector('#monday-base-save').addEventListener('click', saveMondayBase);
  document.querySelector('#settlement-other-note').addEventListener('click', openSettlementOtherNote);
  document.querySelector('#base-insurance-edit').addEventListener('click', openInsuranceEditor);
  // El Cobro no se escribe: es la suma de los abonos. Tocarlo lleva a «Abonos del día».
  document.querySelector('.collections-card').addEventListener('click', showDayPayments);
  // Un abono de la lista abre la cartulina con el historial de abonos desplegado.
  const dayPaymentsBody = document.querySelector('#day-payments-body');
  const openPaymentClient = row => {
    const clientId = row?.dataset.paymentClient;
    if (!clientId || !clients[clientId]) return;
    // La cartulina vive en la vista de clientes (con «Volver al panel»), como «abrir cliente» de Movimientos.
    enterAdminDirectory();
    openClient(clientId);
    const history = document.querySelector('#payment-history');
    if (!history) return;
    history.open = true;
    // Después de que la vista de la cartulina termine de pintarse (y de volver arriba).
    window.setTimeout(() => history.scrollIntoView({ behavior: 'smooth', block: 'start' }), 350);
  };
  dayPaymentsBody.addEventListener('click', event => openPaymentClient(event.target.closest('tr[data-payment-client]')));
  dayPaymentsBody.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    openPaymentClient(event.target.closest('tr[data-payment-client]'));
  });
  // El cuadre se recalcula con cada número; se guarda (y se sube) cuando se deja de escribir.
  let saveTimer = null;
  settlementInputs.forEach(input => input.addEventListener('input', () => {
    const field = input.dataset.settlementField;
    // Se escribe en la ruta vigente (la de la lista de cobros), no en una copia: si mientras tanto
    // llegó una descarga del servidor (p. ej. al volver el internet), lo escrito no se pierde.
    const route = routeSettlements[routeSelect.value] || state.activeSettlement;
    if (field === 'collections' || !route) return; // el cobro se calcula de los abonos
    state.activeSettlement = route;
    const amount = Number(input.value);
    route[field] = Number.isFinite(amount) && amount >= 0 ? amount : 0;
    if (field === 'base') {
      // Base puesta a mano: el paso automático de la base del último cierre ya no la reemplaza hoy.
      route.baseCarriedOn = localDateISO();
      route.baseCarriedFrom = 'manual';
      renderBaseBreakdown(routeSelect.value);
    }
    recalculateSettlement();
    window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(persistBusinessData, 700);
  }));
  settlementInputs.forEach(input => input.addEventListener('change', () => { window.clearTimeout(saveTimer); persistBusinessData(); }));
  // El botón se revisa cada minuto y al volver a la app: a medianoche se habilita solo.
  window.setInterval(refreshCloseButton, 60000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshCloseButton(); });
  /** Aviso cuando se intenta cerrar un cobro que ya se cerró hoy. */
  const alreadyClosed = (route, dateISO = localDateISO()) => {
    const time = dateISO === localDateISO() ? closureTime(route) : '';
    const when = dateISO === localDateISO() ? 'hoy' : `el ${closeDayLabel(dateISO)}`;
    showToast(`El cobro de ${route.name} ya se guardó ${when}${time ? ` (${time})` : ''}. No se puede guardar dos veces el mismo día.`);
    refreshCloseButton();
  };
  document.querySelector('#verify-close-route').addEventListener('click', () => {
    const clickedRouteId = routeSelect.value;
    const clickedRoute = routeSettlements[clickedRouteId];
    if (!clickedRoute) return;
    if (isDayClosed(clickedRoute)) { alreadyClosed(clickedRoute); return; }
    if (closingRoutes.has(clickedRouteId)) return;
    // Cierre en la mañana con el cobro de anoche sin cerrar: ¿es el de ese día o el de hoy?
    // La respuesta se recuerda unos minutos (el aviso de préstamos vuelve a tocar el botón).
    const today = localDateISO();
    const previousDay = unclosedPreviousDay(clickedRoute);
    const choice = state.closeDateChoice;
    const chosen = choice && choice.routeId === clickedRouteId && Date.now() - choice.at < 5 * 60000
      && (choice.date === today || (choice.date < today && !isDayClosed(clickedRoute, choice.date))) ? choice.date : null;
    if (previousDay && !chosen) {
      openCustomModal({
        title: '¿De qué día es este cierre?',
        description: `El cobro de ${clickedRoute.name} del ${closeDayLabel(previousDay)} no se cerró. Si lo estás cerrando ahora, guárdalo con esa fecha: así esta noche se puede cerrar el cobro de hoy. Solo entran los abonos con fecha hasta ese día.`,
        fields: [{ name: 'closeDate', label: 'Fecha del cierre', type: 'select', value: previousDay, options: [
          { value: previousDay, label: `${closeDayLabel(previousDay)} · el cobro que no se cerró` },
          { value: today, label: `Hoy, ${closeDayLabel(today)}` },
        ] }],
        submitLabel: 'Continuar',
        onSubmit: values => {
          state.closeDateChoice = { routeId: clickedRouteId, date: values.closeDate === previousDay ? previousDay : today, at: Date.now() };
          window.setTimeout(() => document.querySelector('#verify-close-route').click(), 60);
        }
      });
      return;
    }
    const closeDate = chosen || today;
    const submitRouteClosure = async () => {
      // Se vuelve a revisar justo antes de guardar: el aviso de diferencia pudo quedar abierto
      // mientras el cierre se guardaba por otro lado (otra pestaña, otro equipo o un doble toque).
      const routeId = clickedRouteId;
      const route = routeSettlements[routeId];
      if (!route) return;
      if (isDayClosed(route) || isDayClosed(route, closeDate)) { alreadyClosed(route, isDayClosed(route) ? today : closeDate); return; }
      if (closingRoutes.has(routeId)) return;
      closingRoutes.add(routeId);
      refreshCloseButton();
      try {
        const remote = await serverClosedToday(routeId, closeDate);
        if (remote) {
          showToast(`El cobro de ${remote.name || route.name} ya se guardó ${closeDate === today ? 'hoy' : `el ${closeDayLabel(closeDate)}`} desde otra pestaña u otro equipo. No se guardó de nuevo; en un momento se ve aquí.`);
          return;
        }
        // Mientras se consultaba el servidor pudo llegar el cierre por el tiempo real.
        const current = routeSettlements[routeId];
        if (!current) return;
        if (isDayClosed(current, closeDate)) { alreadyClosed(current, closeDate); return; }
        closeRouteDay(current, routeId, closeDate);
      } finally {
        if (state.closeDateChoice?.routeId === routeId) state.closeDateChoice = null;
        closingRoutes.delete(routeId);
        refreshCloseButton();
      }
    };
    const closeRouteDay = (route, routeId, dateISO) => {
      state.activeSettlement = route;
      const pastDay = dateISO !== localDateISO();
      // Cobro del cierre: los abonos registrados desde el cierre anterior (con fecha hasta la del cierre).
      syncRouteCollections(clients, { [routeId]: route }, dateISO);
      // Diferencia del cobro que se cierra (la misma cuenta de recalculateSettlement).
      const difference = Number(route.cashDelivered || 0) - (Number(route.collections || 0) + Number(route.base || 0) - Number(route.loans || 0) - Number(route.otherExpenses || 0));
      const payload = {
        route: route.name,
        collections: route.collections,
        base: route.base,
        loans: route.loans,
        otherExpenses: route.otherExpenses,
        cashDelivered: route.cashDelivered,
        difference,
        submittedAt: new Date().toISOString()
      };
      // Punto de integración para el POST del backend cuando la API esté disponible.
      window.dispatchEvent(new CustomEvent('edgecredit:route-close', { detail: payload }));
      // Seguros que entran a este cierre: todos los cobrados desde el cierre anterior (también los
      // de días en que no se cerró la ruta). Se toma antes de anotar este cierre.
      const insurance = insurancePendingClose(clients, routeId, closureCutoff(route), dateISO, route).total;

      // Transferencias que entran a este cierre: también las de días anteriores sin cerrar.
      const transfers = pendingRoutePayments(clients, routeId, route, dateISO)
        .filter(({ payment }) => payment.method === 'transfer')
        .reduce((sum, { payment }) => sum + Number(payment.amount), 0);
      // Libro diario: el día queda guardado con su fecha antes de reiniciar el resumen. Si ese
      // día ya estaba cerrado no se toca nada (ni el libro ni el resumen).
      if (!recordClosure(route, dateISO, { ...route, insurance, transfers }, Date.parse(payload.submittedAt))) { alreadyClosed(route, dateISO); return; }
      route.lastClosure = {
        date: dateISO, submittedAt: payload.submittedAt, difference: payload.difference,
        snapshot: Object.fromEntries(CLOSURE_FIELDS.map(field => [field, Number(route[field] || 0)]))
      };
      // Número de abonos del día (Reportes financieros): se guarda porque los abonos de las
      // cartulinas canceladas se archivan a la semana.
      route.ledger[dateISO].paymentsCount = Object.values(clients).reduce((sum, client) => client?.route === routeId
        ? sum + (client.payments || []).filter(payment => payment.date === dateISO && Number(payment.amount) > 0).length : sum, 0);
      const reset = resetRouteDay(route, routeId, transfers, dateISO);
      if (pastDay) {
        // La base de hoy ya sale de este cierre: que no se vuelva a calcular encima.
        route.baseCarriedOn = localDateISO();
        route.baseCarriedFrom = dateISO;
        // Los abonos de hoy (si ya hay) quedan para el cierre de esta noche.
        syncRouteCollections(clients, { [routeId]: route });
      }
      route.lastClosure.carriedBase = reset.carried;
      route.lastClosure.after = Object.fromEntries(CLOSURE_FIELDS.map(field => [field, Number(route[field] || 0)]));
      persistBusinessData();
      renderAdminRoute(routeId);
      refreshRouteOptions();
      // Los abonos ya entraron al cierre: se quita el indicador «Abono por cerrar» de sus clientes.
      renderClientsBulk(Object.keys(clients).filter(id => clients[id]?.route === routeId));
      const nextBase = reset.saturday
        ? `Sábado: el efectivo (${formatMoney(reset.cash)}) se entrega y la base del lunes arranca en ${formatMoney(reset.carried)}.`
        : transfers
          ? `El efectivo del día (${formatMoney(reset.cash)}) menos ${formatMoney(transfers)} de transferencias pasa como base del día siguiente: ${formatMoney(reset.carried)}. El resto del resumen quedó en 0.`
          : `El efectivo del día (${formatMoney(reset.cash)}) pasa como base del día siguiente; el resto del resumen quedó en 0.`;
      adminFeedback.textContent = `Cierre de ${route.name}${pastDay ? ` del ${closeDayLabel(dateISO)}` : ''} enviado para auditoría. Diferencia: ${formatMoney(payload.difference)}. ${nextBase}`;
      const closedLabel = pastDay ? ` (cobro del ${closeDayLabel(dateISO)}; esta noche se cierra el de hoy)` : '';
      showToast(payload.difference === 0 ? `Ruta cerrada${closedLabel}. ${nextBase}` : `Cierre enviado con diferencia para auditoría${closedLabel}. ${nextBase}`);
    };
    const check = loansCheck(routeSelect.value);
    if (check?.missing.length && !state.closeWithMissingLoans) {
      openCustomModal({
        title: 'Hay préstamos sin sumar',
        description: `${check.missing.map(loan => `${loan.name} (${formatMoney(loan.principal)})`).join(', ')} ${check.missing.length === 1 ? 'tiene la cartulina creada pero su préstamo no está' : 'tienen la cartulina creada pero su préstamo no está'} en «Préstamos». Súmalos con el botón de la tarjeta Préstamos antes de cerrar, o cierra así.`,
        submitLabel: 'Cerrar así',
        onSubmit: () => { window.setTimeout(() => { state.closeWithMissingLoans = true; document.querySelector('#verify-close-route').click(); state.closeWithMissingLoans = false; }, 60); }
      });
      return;
    }
    // Cierre de un día anterior: el cuadre se hace con los abonos hasta esa fecha.
    const closeDifference = closeDate === today ? state.settlementDifference
      : Number(clickedRoute.cashDelivered || 0) - (routeCollections(clients, clickedRouteId, clickedRoute, closeDate) + Number(clickedRoute.base || 0) - Number(clickedRoute.loans || 0) - Number(clickedRoute.otherExpenses || 0));
    if (closeDifference !== 0) {
      const amount = formatMoney(Math.abs(closeDifference));
      const direction = closeDifference < 0 ? 'faltante' : 'sobrante';
      openCustomModal({
        title: 'Enviar cierre con diferencia',
        description: `Existe un descuadre de ${amount} (${direction}). ¿Desea enviar el cierre con esta diferencia para auditoría posterior?`,
        submitLabel: 'Enviar a auditoría',
        onSubmit: submitRouteClosure
      });
      return;
    }
    submitRouteClosure();
  });
}
