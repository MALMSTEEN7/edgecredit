/**
 * domain/restructure · Cambios a una cartulina con saldo, hechos por el admin.
 *
 * - Financiar: se le suman intereses por pasarse de los días acordados y se le da un plazo nuevo.
 * - Retanqueo: se le presta más antes de terminar de pagar; al monto extra se le suman intereses
 *   (20 % general) y se cobran seguros (10 % general), salvo que el admin ponga otro valor.
 *
 * En los dos casos el saldo nuevo arranca un calendario nuevo desde hoy (cuotas y plazo nuevos)
 * y el total del crédito sube en lo agregado, así «abonado + saldo = total» sigue cuadrando.
 * Los abonos anteriores siguen en el historial, pero ya no cuentan para las cuotas nuevas.
 */

import { installmentCount } from '../core/config.js';
import { roundToThousand } from '../shared/math.js';
import { localDateISO } from '../shared/dates.js';
import { formatMoney } from '../shared/format.js';
import { GENERAL_INSURANCE_PERCENT } from './insurance.js';
import { paymentCycleIndex } from './loan-schedule.js';

export const RETANQUEO_INTEREST_PERCENT = 20;
export const FINANCE_INTEREST_PERCENT = 20;
/** Seguros generales sobre el monto extra de un retanqueo (los mismos 10 % de un préstamo). */
export const GENERAL_RETANQUEO = { insurancePercent: GENERAL_INSURANCE_PERCENT };

/** Valor de un porcentaje (redondeado a miles) o, si se escribió, el monto exacto. */
export function percentOrAmount(base, percent, exactAmount) {
  const exact = Number(exactAmount);
  if (String(exactAmount ?? '').trim() !== '' && Number.isFinite(exact) && exact >= 0) return Math.round(exact);
  return roundToThousand((Number(base) || 0) * (Number(percent) || 0) / 100);
}

/**
 * Inicio del calendario nuevo. Las semanales siguen pagando el mismo día de la semana
 * (y conservan su color): arrancan el último día con ese día de la semana hasta hoy.
 */
function restartDate(client, today) {
  const [year, month, day] = String(client.creditStartDate || '').split('-').map(Number);
  if ((client.frequency || 'weekly') !== 'weekly' || !year) return today;
  const [ty, tm, td] = today.split('-').map(Number);
  const start = new Date(ty, tm - 1, td);
  start.setDate(start.getDate() - ((start.getDay() - new Date(year, month - 1, day).getDay() + 7) % 7));
  return localDateISO(start);
}

/** Cómo estaba el calendario de la cartulina antes de un cambio (para poder deshacerlo). */
function scheduleBefore(client) {
  const pick = ['installment', 'installments', 'paid', 'paidPeriodIndexes', 'schedulePaidBaseline', 'routeDay', 'term', 'status', 'late', 'progress'];
  return Object.fromEntries(pick.filter(key => client[key] !== undefined).map(key => [key, Array.isArray(client[key]) ? [...client[key]] : client[key]]));
}

/** Calendario nuevo desde hoy para el saldo actual. */
function restartSchedule(client, totalDays, today) {
  const days = Math.max(1, Math.round(Number(totalDays) || Number(client.totalDays) || 30));
  const startDate = restartDate(client, today);
  const installments = installmentCount(days, client.frequency);
  // Los abonos anteriores quedan fuera de las cuotas nuevas (ciclo −1).
  (client.payments || []).forEach(payment => { payment.cycleIndex = -1; payment.beforeRestructure = true; });
  Object.assign(client, {
    creditStartDate: startDate, totalDays: days, term: `${days} días`, routeDay: 1,
    installments, installment: Math.max(1, roundToThousand(Number(client.balance) / installments)),
    paid: 0, paidPeriodIndexes: [], schedulePaidBaseline: 0, late: false, status: 'Al día', settledAt: null,
  });
}

/** Financiar: suma `interest` al saldo y da un plazo nuevo de `totalDays` días desde hoy. */
export function financeCard(client, { interest, totalDays, by = 'Administrador', today = localDateISO() }) {
  const amount = Math.max(0, Math.round(Number(interest) || 0));
  const before = { balance: Number(client.balance), total: Number(client.total), totalDays: client.totalDays, creditStartDate: client.creditStartDate, ...scheduleBefore(client) };
  client.balance = Number(client.balance) + amount;
  client.total = Number(client.total) + amount;
  client.interestHistory ||= [];
  if (amount) client.interestHistory.unshift({ date: today, amount, type: 'financiacion' });
  restartSchedule(client, totalDays, today);
  client.restructures ||= [];
  client.restructures.unshift({ type: 'financiacion', date: today, at: new Date().toISOString(), by, interest: amount, before });
  return { interest: amount, balance: client.balance };
}

/**
 * Retanqueo: presta `extra` más a la cartulina. El saldo sube en extra + intereses; los seguros
 * se cobran en efectivo hoy (entran a la base del día, como al entregar un préstamo).
 * Devuelve lo que hay que registrar en la liquidación del cobro.
 */
export function retanqueoCard(client, { extra, interest, insurance, insuranceReason = '', totalDays, by = 'Administrador', today = localDateISO(), now = Date.now() }) {
  const amount = Math.max(0, Math.round(Number(extra) || 0));
  const interestAmount = Math.max(0, Math.round(Number(interest) || 0));
  const insuranceAmount = Math.max(0, Math.round(Number(insurance) || 0));
  const before = { balance: Number(client.balance), total: Number(client.total), principal: Number(client.principal), totalDays: client.totalDays, creditStartDate: client.creditStartDate, ...scheduleBefore(client) };
  client.principal = Number(client.principal || 0) + amount;
  client.balance = Number(client.balance) + amount + interestAmount;
  client.total = Number(client.total) + amount + interestAmount;
  client.breakdown = `${formatMoney(client.principal)} / ${formatMoney(client.total - client.principal)}`;
  if (insuranceAmount) {
    client.extraInsurance ||= [];
    client.extraInsurance.push({ date: today, ts: now, amount: insuranceAmount, reason: insuranceReason ? `Retanqueo · ${insuranceReason}` : 'Retanqueo' });
  }
  restartSchedule(client, totalDays, today);
  client.restructures ||= [];
  client.restructures.unshift({ type: 'retanqueo', date: today, at: new Date(now).toISOString(), by, extra: amount, interest: interestAmount, insurance: insuranceAmount, before });
  return { extra: amount, interest: interestAmount, insurance: insuranceAmount, balance: client.balance };
}

/**
 * Liquidación del cobro al hacer un retanqueo: el extra sale hoy como préstamo y los seguros
 * entran a la base del día (como al entregar un préstamo nuevo).
 */
export function recordRetanqueoInRoute(route, client, clientId, { extra, interest, insurance }) {
  if (!route) return;
  route.loans = Number(route.loans || 0) + extra;
  route.base = Number(route.base || 0) + insurance;
  route.monthlyInsurance = (Number(route.monthlyInsurance) || 0) + insurance;
  route.loansNew ||= [];
  route.loansEntered ||= [];
  route.loansNew.unshift({ name: `${client.name} (retanqueo)`, clientId, amount: extra });
  route.loansEntered.unshift({ name: `${client.name} (retanqueo)`, clientId, amount: extra + interest });
}

/** Retanqueo que se puede deshacer: el cambio más reciente de la cartulina (o null). */
export function undoableRetanqueo(client) {
  const last = (client?.restructures || [])[0];
  return last && last.type === 'retanqueo' ? last : null;
}

/** ¿El abono se registró antes de ese cambio de la cartulina? (por hora; sin hora, por fecha). */
function paidBefore(payment, change) {
  const paidAt = Date.parse(payment.at || '');
  const changedAt = Date.parse(change.at || '');
  if (Number.isFinite(paidAt) && Number.isFinite(changedAt)) return paidAt <= changedAt;
  return String(payment.date || '') <= String(change.date || '');
}

/**
 * Deshacer el último retanqueo: la cartulina vuelve a como estaba antes (préstamo, total, plazo,
 * fecha de inicio y cuotas). Los abonos que hizo después del retanqueo siguen descontados del
 * saldo y vuelven a contar en sus cuotas, igual que los de antes. Sus seguros se quitan.
 * La liquidación del cobro se corrige aparte (domain/accounting · undoRetanqueoInRoute).
 * Devuelve '' o el motivo por el que no se puede.
 */
export function undoRetanqueoCard(client, { today = localDateISO() } = {}) {
  const entry = undoableRetanqueo(client);
  if (!entry) return 'El último cambio de esta cartulina no es un retanqueo.';
  const extra = Number(entry.extra) || 0;
  const added = extra + (Number(entry.interest) || 0);
  const balance = Number(client.balance) - added;
  if (balance < 0) return `Después del retanqueo abonó ${formatMoney(-balance)} más de lo que debía antes: corrige esos abonos primero.`;
  const before = entry.before || {};
  client.principal = Math.max(0, Number(client.principal || 0) - extra);
  client.total = Number(client.total) - added;
  client.balance = balance;
  client.breakdown = `${formatMoney(client.principal)} / ${formatMoney(client.total - client.principal)}`;
  const insurance = Number(entry.insurance) || 0;
  if (insurance && client.extraInsurance?.length) {
    const index = client.extraInsurance.findIndex(item => item.date === entry.date && Number(item.amount) === insurance && String(item.reason || '').startsWith('Retanqueo'));
    if (index >= 0) client.extraInsurance.splice(index, 1);
  }
  client.restructures.shift();
  // Los abonos que este retanqueo dejó fuera de las cuotas vuelven a contar; los que ya estaban
  // fuera por un cambio anterior (otro retanqueo o una financiación) siguen fuera.
  const older = client.restructures[0];
  (client.payments || []).forEach(payment => {
    if (payment.beforeRestructure && !(older && paidBefore(payment, older))) delete payment.beforeRestructure;
  });
  const totalDays = Math.max(1, Math.round(Number(before.totalDays) || Number(client.totalDays) || 30));
  client.creditStartDate = before.creditStartDate || client.creditStartDate;
  client.totalDays = totalDays;
  client.term = before.term || `${totalDays} días`;
  client.installments = Number(before.installments) || installmentCount(totalDays, client.frequency);
  client.installment = Number(before.installment) || Math.max(1, roundToThousand(Number(client.total) / client.installments));
  (client.payments || []).forEach(payment => { if (!payment.beforeRestructure) payment.cycleIndex = paymentCycleIndex(client, payment.date); });
  client.paidPeriodIndexes = [...new Set((client.payments || []).filter(payment => !payment.beforeRestructure).map(payment => payment.cycleIndex))].sort((a, b) => a - b);
  client.schedulePaidBaseline = Number(before.schedulePaidBaseline) || 0;
  client.paid = balance <= 0 ? client.installments : Math.min(client.installments, client.schedulePaidBaseline + client.paidPeriodIndexes.length);
  client.progress = Math.round(client.paid / client.installments * 100);
  if (before.routeDay !== undefined) client.routeDay = before.routeDay;
  if (before.status !== undefined) client.status = before.status;
  if (before.late !== undefined) client.late = before.late;
  client.settledAt = balance <= 0 ? client.settledAt || today : null;
  return '';
}

/** Solicitud pendiente de financiar o retanquear esta cartulina (o undefined). */
export function pendingRestructure(requests, clientId) {
  return requests.find(request => request.status === 'pending' && request.clientId === clientId && (request.type === 'finance' || request.type === 'retanqueo'));
}

/**
 * Reducción de intereses al cancelar antes de tiempo: el trabajador registró el último abono por
 * el valor completo, pero el cliente pagó menos porque se le descontaron intereses. Ese descuento
 * no es plata que entra: se resta del abono final (y así del cobro de la ruta) y del total de la
 * cartulina, que sigue cancelada (saldo 0). Devuelve el error o '' si se aplicó.
 */
export function maxInterestReduction(client, payment) {
  const interest = Math.max(0, Number(client.total) - Number(client.principal || 0));
  return Math.max(0, Math.min(Number(payment?.amount) || 0, interest));
}

/** Días entre la entrega de la cartulina y el abono final. */
function daysFromStart(client, payment) {
  const start = Date.parse(`${client.creditStartDate}T12:00:00`);
  const paid = Date.parse(`${payment?.date}T12:00:00`);
  return Number.isFinite(start) && Number.isFinite(paid) ? Math.round((paid - start) / 86400000) : null;
}

/**
 * ¿Se puede reducir intereses? Solo si la cartulina se canceló antes de la mitad del plazo
 * (30 días → antes del día 15), y si queda algo que reducir.
 */
export function reductionAllowed(client, payment) {
  const days = daysFromStart(client, payment);
  const term = Number(client.totalDays) || 0;
  return days !== null && term > 0 && days < term / 2 && maxInterestReduction(client, payment) > 0;
}

/** Día límite (mitad del plazo) para ofrecer la reducción, como texto «día 15 de 30». */
export function reductionDeadlineLabel(client) {
  const term = Number(client.totalDays) || 0;
  return `antes del día ${Math.ceil(term / 2)} de ${term}`;
}

/**
 * Rechazo de una reducción solicitada: ese abono final no se recibe así; se elimina y la
 * cartulina vuelve a tener saldo (deja de estar cancelada).
 */
export function removePayment(client, payment) {
  const index = (client.payments || []).indexOf(payment);
  if (index < 0) return false;
  client.payments.splice(index, 1);
  client.balance = Number(client.balance) + (Number(payment.amount) || 0);
  client.settledAt = Number(client.balance) <= 0 ? client.settledAt : null;
  client.totalPaidAmount = client.payments.reduce((sum, item) => sum + (Number(item.amount) || 0), 0);
  return true;
}

export function applyInterestReduction(client, payment, amount, { by = 'Administrador', today = localDateISO(), now = Date.now() } = {}) {
  const value = Math.round(Number(amount) || 0);
  if (!payment || Number(client.balance) > 0) return 'La reducción solo se aplica al abono con que se canceló la cartulina.';
  if (!(value > 0)) return 'Escribe el valor de la reducción.';
  const max = maxInterestReduction(client, payment);
  if (value > max) return `La reducción no puede pasar de ${formatMoney(max)} (el abono final y los intereses de la cartulina).`;
  payment.amount = Number(payment.amount) - value;
  payment.interestReduction = Number(payment.interestReduction || 0) + value;
  client.total = Number(client.total) - value;
  client.breakdown = `${formatMoney(client.principal)} / ${formatMoney(client.total - Number(client.principal || 0))}`;
  client.interestReductions ||= [];
  client.interestReductions.unshift({ date: today, at: new Date(now).toISOString(), amount: value, by, paymentDate: payment.date });
  delete payment.reductionRequest;
  client.totalPaidAmount = (client.payments || []).reduce((sum, item) => sum + (Number(item.amount) || 0), 0);
  return '';
}
