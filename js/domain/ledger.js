/**
 * domain/ledger · Libro diario de cada cobro (ruta) y caja del cobro.
 *
 * - `route.ledger[yyyy-mm-dd]` guarda los datos de cada día: base, cobro, préstamos,
 *   gastos, otros gastos, efectivo, salida de caja y seguros. Se escribe al cerrar el
 *   cobro («Verificar y cerrar ruta») y se puede corregir desde Reportes (gastos, otros
 *   gastos y salida de caja). Nada se borra: cualquier fecha se puede consultar después.
 * - El día de hoy, mientras no se cierre, se lee de los valores vivos de la ruta.
 * - `route.cashBox` es la CAJA del cobro: el monto de apertura (dinero disponible para
 *   prestar). No se reinicia nunca; cada día suma el cobro y resta préstamos, gastos,
 *   otros gastos y salidas de caja, y suma las ENTRADAS de caja (capital que se inyecta:
 *   `ledger[día].cashIn`, con su detalle en `route.cashEntries`). La apertura no se edita:
 *   un cobro sin apertura empieza en $0 y su capital inicial entra como una entrada.
 * - Solo se guardan los cierres de los últimos LEDGER_MONTHS_KEPT meses (pruneOldLedger):
 *   lo que movieron los días borrados queda sumado en la apertura, así la caja no cambia.
 * - `route.insuranceCuts` registra cada «Cuadrar seguros».
 * - Días traídos del sistema anterior (Excel): `cashAdjustment` es el ajuste de caja de ese
 *   día (descuadre entregado de más o de menos, o un ingreso de capital) para que la caja
 *   quede igual a la del Excel. Lo explica `adjustmentNote`. Los días de EdgeCredit no lo usan.
 */

import { localDateISO, shiftDateISO } from '../shared/dates.js';
import { formatMoney } from '../shared/format.js';

export const DAY_FIELDS = ['base', 'collections', 'loans', 'expenses', 'otherExpenses', 'cashDelivered', 'cashOut', 'cashIn', 'insurance'];
// «Gastos» se quitó (todo va en «Otros gastos»): `expenses` solo se lee de días antiguos guardados (0 si no hay).
const LIVE_FIELDS = ['base', 'collections', 'loans', 'otherExpenses', 'cashDelivered'];
export const EDITABLE_FIELDS = ['base', 'collections', 'loans', 'otherExpenses', 'cashOut', 'cashIn', 'cashDelivered'];

export function ensureLedger(route) {
  if (!route) return route;
  route.ledger ||= {};
  route.cashBox ||= { opening: 0, openingDate: null };
  route.insuranceCuts ||= [];
  route.cashEntries ||= [];
  return route;
}

function closedToday(route) {
  return route.lastClosure?.date === localDateISO();
}

/**
 * Datos de un día. Hoy sin cerrar = valores vivos de la ruta (+ salida de caja anotada).
 * `otherExpenses` incluye el sueldo del trabajador que anotó el admin (`salary`): lo paga la
 * caja del cobro, pero no hace parte de lo que entrega el trabajador (no genera descuadre).
 */
export function dayRecord(route, dateISO, liveInsurance = 0) {
  ensureLedger(route);
  const stored = route.ledger[dateISO];
  const today = localDateISO();
  const salary = Number(stored?.salary || 0);
  if (dateISO === today && !closedToday(route)) {
    const live = Object.fromEntries(LIVE_FIELDS.map(field => [field, Number(route[field] || 0)]));
    return { ...live, expenses: 0, otherExpenses: live.otherExpenses + salary, salary, cashOut: Number(stored?.cashOut || 0), cashIn: Number(stored?.cashIn || 0), insurance: liveInsurance, closed: false, live: true };
  }
  if (!stored) return { ...Object.fromEntries(DAY_FIELDS.map(field => [field, 0])), salary: 0, closed: false, empty: true };
  const record = Object.fromEntries(DAY_FIELDS.map(field => [field, Number(stored[field] || 0)]));
  return {
    ...record, otherExpenses: record.otherExpenses + salary, salary,
    cashAdjustment: Number(stored.cashAdjustment || 0), adjustmentNote: stored.adjustmentNote || '',
    closed: Boolean(stored.closed), demo: Boolean(stored.demo),
  };
}

/**
 * Descuadre del día (fórmula de la liquidación): efectivo entregado menos el que debía haber.
 * Positivo = sobra plata, negativo = falta (igual que la columna DESCUADRE del Excel).
 * Solo aplica a días cerrados; el sueldo no cuenta.
 */
export function ledgerDifference(record) {
  if (!record.closed) return null;
  return record.cashDelivered - (record.collections + record.base - record.loans - record.expenses - (record.otherExpenses - Number(record.salary || 0)));
}

/** Movimiento de la caja del cobro en un día. */
export function cashBoxMovement(record) {
  return record.collections - record.loans - record.expenses - record.otherExpenses - record.cashOut + Number(record.cashIn || 0) + Number(record.cashAdjustment || 0);
}

/** Caja al cierre del día indicado (incluye hoy en vivo si la fecha llega a hoy). */
export function cashBoxAt(route, dateISO, liveInsurance = 0) {
  ensureLedger(route);
  const { opening, openingDate } = route.cashBox;
  if (openingDate && dateISO < openingDate) return null; // sin apertura: desde el primer cierre, en $0
  const today = localDateISO();
  let total = Number(opening || 0);
  Object.keys(route.ledger).forEach(date => {
    if ((openingDate && date < openingDate) || date > dateISO) return;
    if (date === today && !closedToday(route)) return; // hoy se suma en vivo abajo
    total += cashBoxMovement(dayRecord(route, date));
  });
  if ((!openingDate || today >= openingDate) && today <= dateISO && !closedToday(route)) total += cashBoxMovement(dayRecord(route, today, liveInsurance));
  return total;
}

export const LEDGER_MONTHS_KEPT = 4;

/** Primer día que se conserva: el mismo día de hace 4 meses (24-oct → 24-jun). */
export function ledgerCutoff(today = localDateISO()) {
  const [year, month, day] = today.split('-').map(Number);
  const lastDay = new Date(year, month - 1 - LEDGER_MONTHS_KEPT + 1, 0).getDate();
  return localDateISO(new Date(year, month - 1 - LEDGER_MONTHS_KEPT, Math.min(day, lastDay)));
}

/**
 * Borra los cierres de más de 4 meses. Lo que movieron esos días pasa a la apertura y la
 * apertura se corre a la fecha de corte: la caja de hoy (y la de los días que quedan) no
 * cambia. Devuelve true si borró algo.
 */
export function pruneOldLedger(route, today = localDateISO()) {
  ensureLedger(route);
  const cutoff = ledgerCutoff(today);
  const old = Object.keys(route.ledger).filter(date => date < cutoff).sort();
  if (!old.length) return false;
  const { openingDate } = route.cashBox;
  if (!openingDate || openingDate < cutoff) {
    const opening = old.filter(date => !openingDate || date >= openingDate)
      .reduce((total, date) => total + cashBoxMovement(dayRecord(route, date)), Number(openingDate ? route.cashBox.opening || 0 : 0));
    route.cashBox = { ...route.cashBox, opening, openingDate: cutoff, prunedBefore: cutoff };
  }
  old.forEach(date => { delete route.ledger[date]; });
  route.cashEntries = route.cashEntries.filter(entry => entry.date >= cutoff);
  Object.entries(route.weeklySalaries || {}).forEach(([week, salary]) => { if (salary.date < cutoff) delete route.weeklySalaries[week]; });
  return true;
}

/**
 * Entrada de caja: capital que se inyecta al cobro (o el capital con que se abre un cobro
 * nuevo). Suma a la caja ese día y queda el detalle de quién, cuándo y por qué.
 */
export function addCashEntry(route, amount, { date = localDateISO(), by = 'Administrador', note = '' } = {}) {
  ensureLedger(route);
  const value = Math.round(Number(amount) || 0);
  if (value <= 0) return null;
  route.ledger[date] ||= { closed: false };
  route.ledger[date].cashIn = Number(route.ledger[date].cashIn || 0) + value;
  const entry = { id: `entry-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, date, amount: value, by, note: String(note || '').trim(), ts: Date.now() };
  route.cashEntries.push(entry);
  return entry;
}

/**
 * ¿El cobro ya se cerró (se guardó) en esa fecha? Un día cerrado no se vuelve a cerrar: al
 * cerrar, el resumen del día se reinicia, y un segundo cierre guardaba ceros encima del día.
 */
export function isDayClosed(route, dateISO = localDateISO()) {
  if (!route || !dateISO) return false;
  return route.lastClosure?.date === dateISO || route.ledger?.[dateISO]?.closed === true;
}

/**
 * Cierre hecho en la mañana con el cobro de anoche sin cerrar: antes del mediodía, si el día de
 * cobro anterior (el sábado, si hoy es lunes) no está cerrado y hoy tampoco, devuelve su fecha
 * para preguntar de qué día es el cierre. Guardarlo con la fecha de hoy bloqueaba el cierre de
 * esta noche (un día cerrado no se vuelve a cerrar). Si no hay que preguntar, null.
 */
export function unclosedPreviousDay(route, now = new Date()) {
  if (!route || now.getHours() >= 12) return null;
  const previous = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (previous.getDay() === 0) previous.setDate(previous.getDate() - 1);
  const day = localDateISO(previous);
  if (isDayClosed(route, localDateISO(now)) || isDayClosed(route, day)) return null;
  // Ya hay un cierre más reciente que ese día (no debería pasar): nada que preguntar.
  if (String(route.lastClosure?.date || '') > day) return null;
  return day;
}

/**
 * Guarda el día al cerrar el cobro (antes de reiniciar los valores vivos). Un día que ya está
 * cerrado no se sobrescribe: devuelve false y no cambia nada (doble toque, dos pestañas o dos
 * equipos). Las correcciones de un día cerrado se hacen en Reportes.
 */
export function recordClosure(route, dateISO, values, closedTs) {
  ensureLedger(route);
  if (route.ledger[dateISO]?.closed === true) return false;
  const previous = route.ledger[dateISO] || {};
  route.ledger[dateISO] = {
    ...previous,
    ...Object.fromEntries(LIVE_FIELDS.map(field => [field, Number(values[field] || 0)])),
    insurance: Number(previous.closed ? previous.insurance || 0 : 0) + Number(values.insurance || 0),
    cashOut: Number(previous.cashOut || 0),
    // Abonos del día recibidos por transferencia: no pasan a la base del día siguiente.
    transfers: Number(values.transfers || 0),
    closed: true,
    closedTs,
    demo: false,
  };
  return true;
}

/** Efectivo con que terminó un día cerrado: el entregado o, si no se anotó, el calculado. */
export function closedDayCash(record) {
  const computed = record.collections + record.base - record.loans - record.expenses - (record.otherExpenses - Number(record.salary || 0));
  return Number(record.cashDelivered || 0) > 0 ? Number(record.cashDelivered) : Math.max(0, computed);
}

/**
 * Base que le toca hoy a la ruta: el efectivo del último día cerrado antes de hoy (sirve
 * también para los días traídos del Excel), sin los abonos de ese día que llegaron por
 * transferencia: esa plata está en el banco, no en la mano del trabajador. Si ese día fue
 * sábado el efectivo se entregó y la base arranca en 0 (o en la base para el lunes que el
 * admin asignó ese sábado), igual que al cerrar en Liquidación.
 * `transfersOn(fecha)` da las transferencias de un cierre que no las guardó. Devuelve null
 * sin cierres previos.
 */
export function carriedBase(route, today = localDateISO(), transfersOn = () => 0) {
  ensureLedger(route);
  const last = Object.keys(route.ledger).filter(date => date < today && route.ledger[date]?.closed).sort().at(-1);
  if (!last) return null;
  const [year, month, day] = last.split('-').map(Number);
  const saturday = new Date(year, month - 1, day).getDay() === 6;
  const stored = route.ledger[last].transfers;
  const transfers = Number(stored ?? transfersOn(last)) || 0;
  const amount = saturday ? mondayBaseFor(route, last) : Math.max(0, closedDayCash(dayRecord(route, last)) - transfers);
  return { date: last, amount, transfers, saturday };
}

/**
 * Cierre (fecha del libro) en el que entró un abono, o null si sigue pendiente de cierre.
 * Mismas reglas que «Abonos del día»: entra al primer cierre posterior a su fecha, o al de
 * su mismo día si se registró antes de cerrar.
 */
export function closureOfPayment(route, payment) {
  ensureLedger(route);
  if (!payment?.date) return null;
  const closed = Object.keys(route.ledger).filter(date => route.ledger[date]?.closed).sort();
  for (const date of closed) {
    if (payment.date < date) return date;
    if (payment.date === date) {
      const ts = Number(route.ledger[date].closedTs) || 0;
      if (payment.backdated || !ts || !payment.at || Date.parse(payment.at) <= ts) return date;
    }
  }
  return null;
}

/**
 * El admin corrigió un abono que ya entró a un cierre (monto, forma de pago, fecha o lo
 * borró). Se corrige ese día guardado y, si la base de hoy salió de ese cierre, también la base:
 * - Cobro del día: sube o baja con el monto.
 * - Transferencias: lo que pasa a transferencia está en el banco; lo que pasa a efectivo vuelve.
 * - Efectivo entregado: si el día cerró cuadrado (se entregó lo calculado), sigue al cobro; si el
 *   trabajador entregó otra cifra, esa cifra no se toca y lo que cambia es el descuadre.
 * - Base de hoy (efectivo del cierre menos transferencias): cambia en lo que cambió ese efectivo.
 * `before`/`after`: el abono antes y después (null si no existe). Devuelve los ajustes
 * [{ date, collections, transfers, cash, base }].
 */
export function adjustClosedTransfers(route, before, after) {
  if (!route) return [];
  ensureLedger(route);
  const changes = new Map();
  const add = (payment, sign) => {
    if (!payment) return;
    const date = closureOfPayment(route, payment);
    if (!date) return;
    const amount = sign * (Number(payment.amount) || 0);
    const entry = changes.get(date) || { collections: 0, transfers: 0 };
    entry.collections += amount;
    if (payment.method === 'transfer') entry.transfers += amount;
    changes.set(date, entry);
  };
  add(before, -1);
  add(after, 1);
  const adjustments = [];
  [...changes.entries()].sort(([a], [b]) => a.localeCompare(b)).forEach(([date, { collections, transfers }]) => {
    if (!collections && !transfers) return;
    const squared = ledgerDifference(dayRecord(route, date)) === 0;
    const delivered = squared ? collections : 0;
    // La base del día siguiente (o la de hoy) sigue al efectivo de ese cierre (carryCashChange;
    // el sábado no: la base del lunes la asigna el admin).
    const carried = changeClosedDay(route, date, record => {
      record.collections = Number(record.collections || 0) + collections;
      if (delivered) record.cashDelivered = Math.max(0, Number(record.cashDelivered || 0) + delivered);
      record.transfers = Math.max(0, Number(record.transfers || 0) + transfers);
    });
    adjustments.push({ date, collections, transfers, cash: carried.cash, delta: transfers, base: carried.live, days: carried.days });
  });
  return adjustments;
}

/**
 * Base para el lunes que el admin dejó asignada el sábado `saturdayISO` (0 si no dejó ninguna).
 * Es la única forma de que un trabajador empiece la semana con base.
 */
export function mondayBaseFor(route, saturdayISO) {
  return route?.mondayBase?.date === saturdayISO ? Math.max(0, Number(route.mondayBase.amount) || 0) : 0;
}

/**
 * Comentario de «otros gastos» de un día: el que dejó el admin o, si no lo ha cambiado, lo que
 * anotó el trabajador al registrar cada gasto («Pinchada ($ 12.000)»). El sueldo va aparte (daySalary).
 */
export function otherExpensesNote(route, dateISO) {
  ensureLedger(route);
  const stored = route.ledger[dateISO]?.otherExpensesNote;
  if (typeof stored === 'string') return stored;
  return (route.otherExpenseEntries || [])
    .filter(entry => (entry.date || String(entry.createdAt || '').slice(0, 10)) === dateISO)
    .map(entry => `${entry.note || 'Sin descripción'} (${formatMoney(entry.amount)})`)
    .join('\n');
}

/**
 * «Gastos» se quitó del sistema: lo que haya quedado anotado ahí (hoy o en días guardados) pasa a
 * «Otros gastos» con una nota, así la caja y el cuadre no cambian. Devuelve true si movió algo.
 */
export function mergeExpensesIntoOther(route) {
  ensureLedger(route);
  let changed = false;
  const live = Number(route.expenses || 0);
  if (live) {
    route.otherExpenses = Number(route.otherExpenses || 0) + live;
    route.otherExpenseEntries ||= [];
    route.otherExpenseEntries.push({ amount: live, note: 'Gastos', date: localDateISO(), createdAt: new Date().toISOString() });
    changed = true;
  }
  delete route.expenses; // un 0 no cambia nada: se quita sin contarlo como cambio
  Object.entries(route.ledger).forEach(([dateISO, record]) => {
    if (!record || !('expenses' in record)) return;
    const amount = Number(record.expenses || 0);
    if (amount) {
      const note = otherExpensesNote(route, dateISO);
      record.otherExpenses = Number(record.otherExpenses || 0) + amount;
      record.otherExpensesNote = [note, `Gastos (${formatMoney(amount)})`].filter(Boolean).join('\n');
      changed = true;
    }
    delete record.expenses;
  });
  return changed;
}

export function setOtherExpensesNote(route, dateISO, text) {
  ensureLedger(route);
  route.ledger[dateISO] ||= { closed: false };
  route.ledger[dateISO].otherExpensesNote = String(text || '').trim();
}

/** Comentario de la salida de caja de un día (a dónde o para qué salió la plata). */
export function cashOutNote(route, dateISO) {
  ensureLedger(route);
  return String(route.ledger[dateISO]?.cashOutNote || '');
}

export function setCashOutNote(route, dateISO, text) {
  ensureLedger(route);
  route.ledger[dateISO] ||= { closed: false };
  route.ledger[dateISO].cashOutNote = String(text || '').trim();
}

/** Sueldo del trabajador anotado ese día (ya está sumado en «otros gastos»). */
export function daySalary(route, dateISO) {
  ensureLedger(route);
  return Number(route.ledger[dateISO]?.salary || 0);
}

/**
 * Sueldo de la semana que empieza en `weekFrom`. Queda en el día `dateISO` (el sábado, o hoy
 * si la semana va en curso) y se ve sumado a «otros gastos» de ese día (dayRecord). Al
 * cambiarlo se reemplaza en el mismo día. Devuelve la fecha donde quedó.
 */
export function setWeekSalary(route, weekFrom, dateISO, amount) {
  ensureLedger(route);
  route.weeklySalaries ||= {};
  const previous = route.weeklySalaries[weekFrom];
  const date = previous?.date || dateISO;
  const value = Math.max(0, Math.round(Number(amount) || 0));
  route.ledger[date] ||= { closed: false };
  route.ledger[date].salary = value;
  if (value) route.weeklySalaries[weekFrom] = { amount: value, date };
  else delete route.weeklySalaries[weekFrom];
  return date;
}

const isSaturdayISO = dateISO => {
  const [year, month, day] = dateISO.split('-').map(Number);
  return new Date(year, month - 1, day).getDay() === 6;
};

/** Efectivo que un día cerrado pasa como base al siguiente (sin transferencias), o null si no está cerrado. */
function carryOf(route, dateISO) {
  const stored = route.ledger[dateISO];
  if (!stored?.closed) return null;
  return Math.max(0, closedDayCash(dayRecord(route, dateISO)) - Number(stored.transfers || 0));
}

/**
 * Cambió el efectivo con que terminó el día cerrado `dateISO` (lo corrigió el admin en Reportes,
 * se corrigió un abono o un préstamo de ese día…): ese efectivo es la base del día siguiente, así
 * que la base sigue al cambio.
 * - Siguiente día cerrado: su base cambia. Si había cerrado cuadrado, su efectivo entregado
 *   también (sigue cuadrado) y el cambio sigue al día después; si tenía descuadre, lo que cambia
 *   es el descuadre y ahí para. Sin efectivo anotado (se usa el calculado) también sigue.
 * - Sin día cerrado después: la base de hoy (`route.base`, la que ve el trabajador).
 * - El sábado el efectivo se entrega: la base del lunes es la que asigna el admin, no cambia.
 * Devuelve { days: [fechas cuya base cambió], live: ¿cambió la base de hoy?, saturday: ¿se
 * detuvo por un sábado? }.
 */
export function carryCashChange(route, dateISO, cash) {
  ensureLedger(route);
  const result = { days: [], live: false, saturday: false };
  let amount = Math.round(Number(cash) || 0);
  let date = dateISO;
  const closed = Object.keys(route.ledger).filter(day => route.ledger[day]?.closed).sort();
  while (amount) {
    if (isSaturdayISO(date)) { result.saturday = true; break; }
    const next = closed.find(day => day > date);
    if (!next) {
      route.base = Math.max(0, Number(route.base || 0) + amount);
      result.live = true;
      if (route.lastClosure?.date === date) {
        if (route.lastClosure.carriedBase !== undefined) route.lastClosure.carriedBase = Math.max(0, Number(route.lastClosure.carriedBase || 0) + amount);
        // Así el cierre de hoy no sale como «cambió después del cierre».
        if (route.lastClosure.after) route.lastClosure.after.base = Number(route.base);
      }
      break;
    }
    const record = route.ledger[next];
    if (record.imported) break; // días del Excel: no se tocan
    const before = carryOf(route, next);
    const squared = ledgerDifference(dayRecord(route, next)) === 0;
    record.base = Math.max(0, Number(record.base || 0) + amount);
    if (squared && Number(record.cashDelivered || 0) > 0) record.cashDelivered = Math.max(0, Number(record.cashDelivered) + amount);
    result.days.push(next);
    amount = carryOf(route, next) - before;
    date = next;
  }
  return result;
}

/**
 * Aplica `change(record)` al día cerrado `dateISO` y lleva a la base lo que cambió su efectivo
 * (carryCashChange). Devuelve { cash, ...resultado de carryCashChange }.
 */
export function changeClosedDay(route, dateISO, change) {
  ensureLedger(route);
  const before = carryOf(route, dateISO);
  change(route.ledger[dateISO]);
  const after = carryOf(route, dateISO);
  const cash = before === null || after === null ? 0 : after - before;
  return { cash, ...carryCashChange(route, dateISO, cash) };
}

/**
 * Corrige un valor de un día desde Reportes. Hoy sin cerrar: va a la ruta viva. Si cambia el
 * efectivo con que terminó un día cerrado, la base del día siguiente (o la de hoy) sigue al
 * cambio (carryCashChange). Devuelve ese resultado, o null si no movió ninguna base.
 */
export function setDayField(route, dateISO, field, value) {
  if (!EDITABLE_FIELDS.includes(field)) return null;
  ensureLedger(route);
  // En la tabla «otros gastos» se ve con el sueldo incluido: se guarda sin él.
  const salary = field === 'otherExpenses' ? Number(route.ledger[dateISO]?.salary || 0) : 0;
  const amount = Math.max(0, Math.round(Number(value) || 0) - salary);
  const today = localDateISO();
  const liveDay = dateISO === today && !closedToday(route);
  // Hoy sin cerrar: el cobro sale de los abonos registrados (no se escribe a mano).
  if (liveDay && field === 'collections') return null;
  if (liveDay && !LEDGER_ONLY_FIELDS.includes(field)) {
    route[field] = amount;
    if (field === 'base') {
      // Base puesta a mano: el paso automático de la base del último cierre ya no la reemplaza hoy.
      route.baseCarriedOn = today;
      route.baseCarriedFrom = 'manual';
    }
    return null;
  }
  route.ledger[dateISO] ||= { closed: false };
  const result = changeClosedDay(route, dateISO, record => {
    record[field] = amount;
    if (record.demo) record.edited = true;
  });
  if (field === 'cashIn') syncCashEntriesOf(route, dateISO, amount);
  return result.cash ? { date: dateISO, ...result } : null;
}

/** Campos que hoy (sin cerrar) también se guardan en el libro y no en los valores vivos de la ruta. */
const LEDGER_ONLY_FIELDS = ['cashOut', 'cashIn'];

/**
 * Al corregir la «Entrada a caja» de un día desde el reporte, el detalle de entradas
 * (route.cashEntries) queda igual al total: si había una sola entrada ese día se corrige su
 * monto (o se quita si queda en 0); si no había, se registra una; si había varias, se agrega
 * una corrección por la diferencia.
 */
function syncCashEntriesOf(route, dateISO, total) {
  const sameDay = route.cashEntries.filter(entry => entry.date === dateISO);
  const current = sameDay.reduce((sum, entry) => sum + Number(entry.amount || 0), 0);
  if (current === total) return;
  if (sameDay.length === 1) {
    if (total > 0) sameDay[0].amount = total;
    else route.cashEntries = route.cashEntries.filter(entry => entry !== sameDay[0]);
    return;
  }
  route.cashEntries.push({
    id: `entry-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, date: dateISO, amount: total - current,
    by: 'Administrador', note: sameDay.length ? 'Corrección desde el reporte' : 'Registrada desde el reporte', ts: Date.now(),
  });
}

// ── Seguros: entradas por día y cortes («Cuadrar seguros») ──

function previousMonth(monthValue) {
  const [year, month] = monthValue.split('-').map(Number);
  const date = new Date(year, month - 2, 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

/**
 * Cuadres de seguros: cada cuadre se lleva solo los seguros que YA estaban guardados en un
 * cierre de caja («Verificar y cerrar ruta») cuando se cuadró. El cobro que se guarde después
 * (aunque sea del mismo día del cuadre) pasa al cuadre siguiente, que suele ser el del mes
 * siguiente. Solo cuentan los días con cobro guardado (cerrados).
 */
const cutDay = cut => cut.date || localDateISO(new Date(cut.ts));

/** ¿El día ya estaba guardado en el momento `ts`? Los días sin hora de cierre (Excel) sí. */
const savedBy = (record, ts) => !Number(record.closedTs) || Number(record.closedTs) <= Number(ts);

/**
 * Último día que cubre un cuadre: el último día con cobro guardado antes de cuadrar (hasta el
 * día del cuadre). Los cuadres nuevos lo guardan en `until`; en los anteriores se deduce de la
 * hora de cada cierre, con la misma regla.
 */
function savedUntil(route, day, ts) {
  const saved = Object.keys(route.ledger)
    .filter(date => date <= day && route.ledger[date]?.closed && !route.ledger[date].demo && savedBy(route.ledger[date], ts))
    .sort().at(-1);
  return saved || shiftDateISO(day, -1);
}

const cutLimit = (route, cut) => cut.until || savedUntil(route, cutDay(cut), cut.ts);

function lastDayOfMonth(monthValue) {
  const [year, month] = monthValue.split('-').map(Number);
  return `${monthValue}-${String(new Date(year, month, 0).getDate()).padStart(2, '0')}`;
}

/** Días con cobro guardado y sus seguros (incluye los días con 0). */
export function insuranceDays(route) {
  ensureLedger(route);
  return Object.entries(route.ledger)
    .filter(([, record]) => record && record.closed && !record.demo)
    .map(([date, record]) => ({ date, amount: Number(record.insurance) || 0 }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

/** Cuadres hechos en el mes (por el día en que se hicieron), en orden. */
function monthCuts(route, monthValue) {
  return route.insuranceCuts.filter(cut => cutDay(cut).slice(0, 7) === monthValue)
    .sort((a, b) => cutDay(a).localeCompare(cutDay(b)) || a.ts - b.ts);
}

/** Último día que cubren los cuadres del mes o, si no hubo cuadre, fin de mes. */
function periodEndDay(route, monthValue) {
  const limits = monthCuts(route, monthValue).map(cut => cutLimit(route, cut)).sort();
  return limits.length ? limits.at(-1) : lastDayOfMonth(monthValue);
}

/**
 * Bolsa de seguros del mes: los días con cobro guardado desde el día siguiente a lo que cubrió
 * el cuadre del mes anterior (o desde el 1) hasta lo que cubre el último cuadre del mes (o fin
 * de mes). `cuts` trae lo que cubre cada cuadre (`covered`), su último día (`date`) y el día en
 * que se hizo (`madeOn`). `after`: días del mes que no alcanzó a cubrir el último cuadre (por
 * ejemplo, el cobro del mismo día guardado después de cuadrar): pasan al cuadre siguiente.
 */
export function insurancePeriod(route, monthValue) {
  ensureLedger(route);
  const from = periodEndDay(route, previousMonth(monthValue)); // excluido
  const to = periodEndDay(route, monthValue); // incluido
  const all = insuranceDays(route);
  const days = all.filter(day => day.date > from && day.date <= to);
  const start = `${monthValue}-01`;
  const carried = days.filter(day => day.date < start).reduce((sum, day) => sum + day.amount, 0);
  const total = days.reduce((sum, day) => sum + day.amount, 0);
  let since = from;
  const cuts = monthCuts(route, monthValue).map(cut => {
    const until = cutLimit(route, cut);
    const covered = all.filter(day => day.date > since && day.date <= until).reduce((sum, day) => sum + day.amount, 0);
    since = until > since ? until : since;
    return { ...cut, madeOn: cutDay(cut), date: until, covered };
  });
  const lastCut = cuts.at(-1) || null;
  const after = lastCut ? all.filter(day => day.date > to && day.date <= lastDayOfMonth(monthValue)) : [];
  return { days, total, carried, cuts, lastCut, after, from, to };
}

/** Seguros guardados que aún no entran a ningún cuadre (desde el último límite hasta `today`). */
export function insuranceNotCut(route, today = localDateISO()) {
  ensureLedger(route);
  const monthValue = today.slice(0, 7);
  const since = periodEndDay(route, monthCuts(route, monthValue).length ? monthValue : previousMonth(monthValue));
  return insuranceDays(route).filter(day => day.date > since && day.date <= today).reduce((sum, day) => sum + day.amount, 0);
}

/** Seguros que cubriría un cuadre hecho el día `dateISO` a la hora `ts` (modo de prueba). */
export function insuranceDueAt(route, dateISO, ts = Date.parse(`${dateISO}T23:59:59`)) {
  ensureLedger(route);
  const monthValue = dateISO.slice(0, 7);
  const before = monthCuts(route, monthValue).filter(cut => cut.ts < ts).map(cut => cutLimit(route, cut)).sort();
  const since = before.length ? before.at(-1) : periodEndDay(route, previousMonth(monthValue));
  return insuranceDays(route)
    .filter(day => day.date > since && day.date <= dateISO && savedBy(route.ledger[day.date], ts))
    .reduce((sum, day) => sum + day.amount, 0);
}

/** Quita el último cuadre del mes indicado (solo en modo de prueba). */
export function undoLastInsuranceCut(route, monthValue) {
  ensureLedger(route);
  const last = monthCuts(route, monthValue).at(-1);
  if (!last) return null;
  route.insuranceCuts = route.insuranceCuts.filter(cut => cut !== last);
  return last;
}

/**
 * Registra un cuadre de seguros. Cubre los días con cobro ya guardado hasta ese momento
 * (`until`, el último de ellos); lo que se guarde después pasa al cuadre siguiente.
 */
export function cutInsurance(route, amount, by = 'Administrador', ts = Date.now()) {
  ensureLedger(route);
  const date = localDateISO(new Date(ts));
  const cut = { ts, date, until: savedUntil(route, date, ts), amount: Math.round(Number(amount) || 0), by };
  route.insuranceCuts.push(cut);
  return cut;
}

/** Último día con cobro guardado que cubriría un cuadre hecho ahora (para los avisos). */
export function insuranceCutLimit(route, ts = Date.now()) {
  ensureLedger(route);
  return savedUntil(route, localDateISO(new Date(ts)), ts);
}

/**
 * Último «Verificar y cerrar ruta»: fecha del día cerrado y momento del cierre (0 si no se
 * sabe, p. ej. días traídos del Excel). Null si la ruta nunca se ha cerrado.
 */
export function closureCutoff(route) {
  ensureLedger(route);
  const closure = route.lastClosure?.date ? { date: route.lastClosure.date, ts: Date.parse(route.lastClosure.submittedAt) || 0 } : null;
  const lastClosed = Object.keys(route.ledger).filter(date => route.ledger[date]?.closed).sort().at(-1);
  if (lastClosed && (!closure || lastClosed > closure.date)) return { date: lastClosed, ts: Number(route.ledger[lastClosed].closedTs) || 0 };
  return closure;
}

/**
 * ¿El abono sigue pendiente de cierre? Son los registrados después del último cierre, aunque
 * sean de días anteriores en que no se cerró la ruta: esos suman en el cobro hasta que se cierre.
 * Los del mismo día del cierre sin hora (`at`) se toman como anteriores al cierre.
 * Los que el admin registró con otra fecha (`backdated`) cuentan en el día de esa fecha: si ese
 * día ya se cerró, no se suman al cobro de hoy.
 */
export function isPendingPayment(payment, cutoff, today = localDateISO()) {
  if (!payment || !(Number(payment.amount) > 0) || payment.date > today) return false;
  if (!cutoff || payment.date > cutoff.date) return true;
  if (payment.backdated) return false;
  return payment.date === cutoff.date && Boolean(cutoff.ts) && Boolean(payment.at) && Date.parse(payment.at) > cutoff.ts;
}

/**
 * ¿Un movimiento (préstamo entregado, cartulina cancelada…) de `date` y hora `ts` todavía no
 * entra a un cierre de ruta? Igual que los abonos: después del último cierre, aunque sea de días
 * en que no se cerró la ruta. Sin ningún cierre, solo cuenta lo de hoy.
 */
export function isSinceClosure(date, ts, cutoff, today = localDateISO()) {
  if (!date || date > today) return false;
  if (!cutoff) return date === today;
  if (date > cutoff.date) return true;
  return date === cutoff.date && Boolean(cutoff.ts) && Number(ts) > cutoff.ts;
}

/** Abonos de una cartulina que siguen pendientes de cierre (para el indicador «Abono por cerrar»). */
export function clientPendingPayments(client, route, today = localDateISO()) {
  if (!client?.payments?.length || !route) return [];
  const cutoff = closureCutoff(route);
  return client.payments.filter(payment => isPendingPayment(payment, cutoff, today));
}

/**
 * Abonos de la ruta pendientes de cierre ({ clientId, client, payment }), del más reciente al más
 * antiguo. Con `until` (cierre de un día anterior hecho en la mañana) solo los de esa fecha o antes.
 */
export function pendingRoutePayments(clientsById, routeId, route, until = localDateISO()) {
  const cutoff = route ? closureCutoff(route) : null;
  const today = until;
  return Object.entries(clientsById)
    .filter(([, client]) => client?.route === routeId)
    .flatMap(([clientId, client]) => (client.payments || [])
      .filter(payment => isPendingPayment(payment, cutoff, today))
      .map(payment => ({ clientId, client, payment })))
    .sort((a, b) => String(b.payment.at || `${b.payment.date}T00`).localeCompare(String(a.payment.at || `${a.payment.date}T00`)));
}

/**
 * Cobro del día de la ruta: la suma de los abonos pendientes de cierre (los mismos de «Abonos
 * del día»). Se calcula siempre de los abonos de cada cliente, así un guardado de otro
 * dispositivo con una copia vieja de la ruta no puede dejarlo en cero.
 */
export function routeCollections(clientsById, routeId, route, until = localDateISO()) {
  return pendingRoutePayments(clientsById, routeId, route, until).reduce((sum, { payment }) => sum + (Number(payment.amount) || 0), 0);
}

/**
 * Pone en cada ruta su cobro calculado (hasta `until`). Devuelve true si alguno cambió.
 * Una ruta sin ninguna cartulina en este equipo no se recalcula: la copia está incompleta (aún no
 * llegan los clientes). Antes un celular sin los clientes de Cúcuta ponía el Cobro en $0 y lo
 * subía al servidor, pisando el real. `emptyOk`: se acaba de borrar la última cartulina a propósito.
 */
export function syncRouteCollections(clientsById, routes, until = localDateISO(), { emptyOk = false } = {}) {
  let changed = false;
  const withCards = new Set(Object.values(clientsById || {}).map(client => client?.route).filter(Boolean));
  Object.entries(routes || {}).forEach(([routeId, route]) => {
    if (!route || (!emptyOk && !withCards.has(routeId))) return;
    const amount = routeCollections(clientsById, routeId, route, until);
    if (Number(route.collections || 0) !== amount) { route.collections = amount; changed = true; }
  });
  return changed;
}

const STAMP_DAY = new Intl.DateTimeFormat('es-CO', { weekday: 'short', day: 'numeric', month: 'short' });
const STAMP_TIME = new Intl.DateTimeFormat('es-CO', { hour: 'numeric', minute: '2-digit' });

/** Fecha y hora en que se registró un abono: «dom 26 oct · 3:05 p. m.» (sin hora si no se guardó). */
export function paymentStamp(payment) {
  const day = STAMP_DAY.format(new Date(`${payment.date}T12:00:00`)).replace(/[.,]/g, '').replace(' de ', ' ');
  const time = payment.at ? STAMP_TIME.format(new Date(payment.at)) : '';
  return [day, time].filter(Boolean).join(' · ');
}
