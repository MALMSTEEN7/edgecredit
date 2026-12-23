/**
 * features/clients/new-client · Alta de clientes, renovación de créditos, seguros
 * (10% general o valor propio con motivo) y solicitudes de excepción de interés.
 */

import { installmentCount, paymentFrequencyDays, paymentFrequencyLabels } from '../../core/config.js';
import { customModal, interestModal, modal, newClientError, newClientForm, newClientModal, routeSelect } from '../../core/dom.js';
import { state } from '../../core/state.js';
import { clients, pendingRequests, persistBusinessData, routeSettlements } from '../../core/store.js';
import { renderAdminRoute } from '../admin/admin-shell.js';
import { renderPendingRequests } from '../admin/pending.js';
import { renderRouteOperations } from '../admin/settlement.js';
import { appendClientCards, renderClientRows } from './directory.js';
import { updateCashTotal } from '../worker/cash-box.js';
import { generalInsuranceAmount, resolveInsurance } from '../../domain/insurance.js';
import { MAX_ACTIVE_CARDS_PER_PERSON, activeCardIds, canAddCard, personCardIds, cardLoanHistory, personKey, withinOneEdit } from '../../domain/person-cards.js';
import { localDateISO } from '../../shared/dates.js';
import { PAYDAY_OPTIONS, nextWeekdayDate, shiftDays, weekdayOf } from '../../domain/card-color.js';
import { formatDate, formatMoney, normalizeSearch } from '../../shared/format.js';
import { compressClientPhoto } from '../../shared/media.js';
import { hasPhoto, photoRecordFor, photoSrc, setPhotoFields, setSignatureFields, signatureRecordFor } from '../../core/photos.js';
import { LOCATION_FAILURE_LABELS, hasCoordinates, isApproximateLocation, locateDevice } from '../../shared/geo.js';
import { showToast } from '../../ui/toast.js';
import { roundToThousand } from '../../shared/math.js';
import { requireReductionBeforeRenewal } from '../payments/interest-reduction.js';
import { openPayment } from '../payments/payment.js';
import { clearSignature, mountSignaturePad, signatureData } from './signature-pad.js';
import { activateGps, gpsState, openGpsHelp } from '../worker/location.js';
import { openClient } from './client-detail.js';

// Cartulina de origen cuando el modal está en modo «Renovar crédito» (linkMode 'renew')
// o «Otra cartulina» para la misma persona (linkMode 'extra').
let renewSourceId = null;
let linkMode = null;

// ── Posición del nuevo cliente en la ruta (antes / después de otro cliente) ──
let positionRefId = null;

function positionRouteId() {
  return state.userRole === 'admin' ? routeSelect.value : state.workerRoute;
}

/** Orden actual de la ruta: el guardado por el trabajador y luego los demás clientes del cobro. */
function currentRouteOrder(routeId) {
  const ids = Object.keys(clients).filter(id => clients[id].route === routeId);
  const saved = (state.clientLibraryOrder[routeId] || []).filter(id => ids.includes(id));
  return [...saved, ...ids.filter(id => !saved.includes(id))];
}

function renderPositionResults() {
  const results = document.querySelector('#route-position-results');
  results.replaceChildren();
  const term = normalizeSearch(document.querySelector('#route-position-search').value.trim());
  if (!term) return;
  const routeId = positionRouteId();
  const order = currentRouteOrder(routeId);
  const matches = order.filter(id => Number(clients[id].balance) > 0 && normalizeSearch(`${clients[id].name} ${clients[id].id}`).includes(term)).slice(0, 6);
  if (!matches.length) {
    results.append(Object.assign(document.createElement('p'), { className: 'route-position-empty', textContent: 'No hay clientes con ese nombre o cédula en este cobro.' }));
    return;
  }
  matches.forEach(id => {
    const option = document.createElement('button');
    option.type = 'button';
    option.className = 'route-position-option';
    option.setAttribute('role', 'option');
    option.dataset.positionClient = id;
    const name = document.createElement('strong');
    name.textContent = clients[id].name;
    const meta = document.createElement('small');
    meta.textContent = `#${order.indexOf(id) + 1} en la ruta · Cédula ${clients[id].id}`;
    option.append(name, meta);
    results.append(option);
  });
}

function selectPosition(id) {
  positionRefId = id;
  const selected = document.querySelector('#route-position-selected');
  selected.hidden = !id;
  document.querySelector('#route-position-name').textContent = id ? clients[id].name : '';
  document.querySelector('#route-position-search').value = '';
  document.querySelector('#route-position-results').replaceChildren();
  document.querySelector('.route-position-search').hidden = Boolean(id);
}

/** Inserta al cliente nuevo en el orden de la ruta, antes o después del elegido. */
function placeInRoute(routeId, clientId) {
  if (!positionRefId || !clients[positionRefId] || clients[positionRefId].route !== routeId) return;
  const where = document.querySelector('input[name="routePositionWhere"]:checked')?.value === 'before' ? 'before' : 'after';
  const order = currentRouteOrder(routeId).filter(id => id !== clientId);
  const index = order.indexOf(positionRefId);
  order.splice(where === 'before' ? index : index + 1, 0, clientId);
  state.clientLibraryOrder[routeId] = order;
}

function setAltAddressOpen(open) {
  const toggle = document.querySelector('#toggle-alt-address');
  toggle.setAttribute('aria-expanded', String(open));
  toggle.classList.toggle('is-open', open);
  toggle.innerHTML = open ? '<span aria-hidden="true">−</span> Quitar dirección alternativa' : '<span aria-hidden="true">＋</span> Dirección alternativa';
  document.querySelector('#alt-address-field').hidden = !open;
  const input = document.querySelector('#alt-address-input');
  input.required = open;
  if (!open) input.value = '';
  else window.setTimeout(() => input.focus(), 20);
}

function updateInsurancePreview() {
  const principal = Number(newClientForm.elements.principal.value) || 0;
  document.querySelector('#insurance-general-amount').textContent = formatMoney(generalInsuranceAmount(principal));
}

function setInsuranceCustom(open) {
  document.querySelector('#insurance-custom-toggle').checked = open;
  document.querySelector('#insurance-custom-fields').hidden = !open;
  document.querySelector('#insurance-custom-amount').required = open;
  document.querySelector('#insurance-custom-reason').required = false; // el motivo es opcional
  if (open) window.setTimeout(() => document.querySelector('#insurance-custom-amount').focus(), 20);
}

const LINK_COPY = {
  renew: { title: 'Renovar crédito', kind: 'RENOVACIÓN', submit: 'Renovar crédito', description: 'La cartulina anterior ya está cancelada. Se crea una nueva con los mismos datos: elige el nuevo monto y, si cambió, actualiza la dirección.' },
  extra: { title: 'Otra cartulina', kind: 'CARTULINA ADICIONAL', submit: 'Crear cartulina', description: 'Se abre un crédito adicional a nombre de la misma persona. Las demás cartulinas siguen activas y se cobran por separado.' },
};

/**
 * Activa el modo vinculado a una cartulina existente (renovar u otra cartulina): la identidad
 * queda fija y se usa la foto registrada, sin elegir posición. Lo que le falte a la persona
 * (cédula, teléfono o foto) sí se puede llenar (lo decide openLinkedModal con los datos cargados).
 */
function setLinkedMode(sourceId, mode) {
  renewSourceId = sourceId;
  linkMode = sourceId ? mode : null;
  const linked = Boolean(linkMode);
  const copy = LINK_COPY[linkMode];
  ['name', 'idNumber', 'phone'].forEach(name => { newClientForm.elements[name].readOnly = linked; });
  // La foto es opcional por ahora: las fotos pesan y el sistema todavía carga todo al abrir.
  document.querySelector('#client-photo-input').required = false;
  document.querySelector('.client-photo-field').hidden = linked;
  document.querySelector('.route-position-field').hidden = linked;
  document.querySelector('#new-client-title').textContent = copy?.title || 'Registrar cliente';
  document.querySelector('#new-client-kind').textContent = copy?.kind || 'NUEVO CRÉDITO';
  document.querySelector('#new-client-submit').innerHTML = `${copy?.submit || 'Crear cliente'} <span aria-hidden="true">→</span>`;
  document.querySelector('#new-client-description').textContent = copy?.description || 'Las excepciones de interés quedan pendientes de aprobación del administrador.';
  const linkedPhoto = document.querySelector('#linked-photo');
  const note = document.querySelector('#renewal-note');
  linkedPhoto.hidden = true;
  note.hidden = true;
  if (!linked) return;
  const source = clients[sourceId];
  const photo = document.querySelector('#linked-photo-img');
  const knownPhoto = personPhoto(sourceId);
  // La foto puede estar aún en camino (core/photos): se pone cuando llegue.
  const src = photoSrc(knownPhoto, ready => { if (renewSourceId === sourceId && !linkedPhoto.hidden) { photo.src = ready; photo.hidden = false; } });
  if (src) photo.src = src; else photo.removeAttribute('src');
  photo.hidden = !src;
  document.querySelector('#linked-photo-text').textContent = knownPhoto
    ? 'Se usa la foto ya registrada de esta persona.'
    : 'Esta persona no tiene foto registrada; puede agregarse luego desde «Editar cliente».';
  linkedPhoto.hidden = false;
  if (linkMode === 'extra') {
    const active = activeCardIds(clients, source.id, source.route).length;
    note.hidden = false;
    note.textContent = `${source.name} tiene ${active} cartulina${active === 1 ? '' : 's'} activa${active === 1 ? '' : 's'}. Esta será la ${active + 1} de máximo ${MAX_ACTIVE_CARDS_PER_PERSON}.`;
  }
}

/**
 * Los domingos no hay cobro: una cartulina creada ese día no arranca en domingo.
 * Semanal: se elige el día de cobro (lunes a sábado) y toma su color. Diaria, quincenal o
 * mensual: se guarda con fecha del sábado (día anterior) o del lunes (día siguiente).
 * Solo aparece los domingos.
 */
const SUNDAY_SHIFT_OPTIONS = [
  { value: 'prev', label: 'Sábado · día anterior' },
  { value: 'next', label: 'Lunes · día siguiente' },
];

function updateSundayPayday() {
  const box = document.querySelector('#sunday-payday');
  const show = weekdayOf(localDateISO()) === 0;
  const mode = newClientForm.elements.frequency.value === 'weekly' ? 'weekly' : 'shift';
  box.hidden = !show;
  const options = document.querySelector('#sunday-payday-options');
  if (options.dataset.mode !== mode) {
    options.dataset.mode = mode;
    options.classList.toggle('is-shift', mode === 'shift');
    document.querySelector('#sunday-payday-title').textContent = mode === 'weekly' ? 'Hoy es domingo · ¿qué día va a pagar?' : 'Hoy es domingo · ¿con qué fecha se guarda?';
    document.querySelector('#sunday-payday-copy').textContent = mode === 'weekly'
      ? 'La cartulina semanal se guarda con el día de cobro que elijas y toma su color. El crédito empieza a contar desde ese día.'
      : 'Para que la cartulina no quede con fecha de domingo, elige si se guarda con la fecha de ayer (sábado) o de mañana (lunes). El crédito cuenta desde esa fecha.';
    const choices = mode === 'weekly'
      ? PAYDAY_OPTIONS.map(option => ({ value: String(option.weekday), label: option.label, color: option.color, ink: option.ink }))
      : SUNDAY_SHIFT_OPTIONS;
    options.replaceChildren(...choices.map(choice => {
      const label = document.createElement('label');
      label.className = 'sunday-payday-option';
      if (choice.color) {
        label.style.setProperty('--card-color', choice.color);
        label.style.setProperty('--card-color-ink', choice.ink);
      }
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = 'paymentWeekday';
      input.value = choice.value;
      const text = document.createElement('span');
      text.textContent = choice.label;
      label.append(input, text);
      return label;
    }));
  }
  options.querySelectorAll('input').forEach(input => {
    input.required = show;
    input.disabled = !show;
  });
}

/** Indicador de ubicación en «Nuevo cliente» (solo el trabajador: él toma la ubicación del domicilio). */
const NEW_CLIENT_GPS_TEXT = {
  active: 'Ubicación activa: se guardará la del domicilio',
  searching: 'Buscando señal de GPS…',
  prompt: 'Ubicación sin activar: acepta el permiso',
  denied: 'Ubicación bloqueada: el cliente quedará sin ubicación',
  unsupported: 'Este navegador no da la ubicación',
};
function renderNewClientGps() {
  const box = document.querySelector('#new-client-gps');
  if (!box) return;
  box.hidden = state.userRole !== 'worker';
  if (box.hidden) return;
  const current = gpsState();
  box.dataset.state = current;
  document.querySelector('#new-client-gps-text').textContent = NEW_CLIENT_GPS_TEXT[current] || NEW_CLIENT_GPS_TEXT.searching;
  document.querySelector('#new-client-gps-activate').hidden = current === 'active' || current === 'unsupported';
  document.querySelector('#new-client-gps-help').hidden = current === 'active';
}

function openNewClientModal() {
  if (state.userRole !== 'worker' && state.userRole !== 'admin') return;
  newClientError.textContent = '';
  hideExistingSuggestions();
  newClientForm.reset();
  document.querySelector('#client-photo-preview').hidden = true;
  document.querySelector('#client-photo-preview').removeAttribute('src');
  clearSignature();
  const isAdmin = state.userRole === 'admin';
  // La ruta la define el cobro abierto (admin: el seleccionado; trabajador: el suyo).
  const openRoute = routeSettlements[isAdmin ? routeSelect.value : state.workerRoute];
  document.querySelector('#new-client-route').textContent = `RUTA ${(openRoute?.name || '').toLocaleUpperCase('es')}`;
  // El admin fija interés y seguros directamente: no necesita "solicitar excepciones".
  document.querySelector('#default-rate-note').hidden = isAdmin;
  document.querySelector('#admin-rate-fields').hidden = !isAdmin;
  document.querySelector('#admin-interest-percent').required = isAdmin;
  document.querySelector('#interest-exception-toggle-wrap').hidden = isAdmin;
  document.querySelector('#interest-worker-comment-wrap').hidden = isAdmin;
  document.querySelector('#interest-admin-value-wrap').hidden = !isAdmin;
  document.querySelector('#admin-no-base-impact-wrap').hidden = !isAdmin;
  document.querySelector('#interest-exception-fields').hidden = true;
  document.querySelector('#interest-exception-value').required = false;
  document.querySelector('#interest-exception-comment').required = false;
  setAltAddressOpen(false);
  selectPosition(null);
  setInsuranceCustom(false);
  setLinkedMode(null);
  updateInsurancePreview();
  updateSundayPayday();
  updateInstallmentsHint();
  newClientModal.hidden = false;
  renderNewClientGps();
  newClientModal.classList.add('active');
  document.body.classList.add('modal-open');
  window.setTimeout(() => newClientForm.querySelector('input')?.focus(), 20);
}

/** Renovar: solo cuando la cartulina está cancelada (saldo en cero) y no se ha renovado antes. */
export function canRenew(clientId) {
  const client = clients[clientId];
  return Boolean(client) && Number(client.balance) <= 0 && !(client.renewedTo && clients[client.renewedTo]);
}

export function openRenewalModal(sourceId) {
  if (!canRenew(sourceId)) {
    const source = clients[sourceId];
    showToast(source && Number(source.balance) > 0
      ? `Para renovar, primero hay que pagar lo que falta de esta cartulina: ${formatMoney(source.balance)}. Si necesita otro préstamo sin cancelar, usa «＋ Otra cartulina».`
      : 'Esta cartulina ya fue renovada.');
    return;
  }
  // Cancelada antes de la mitad del plazo: primero se resuelve la reducción de intereses.
  requireReductionBeforeRenewal(sourceId, () => openLinkedModal(sourceId, 'renew'));
}

/** Otra cartulina simultánea para la misma persona (hasta el máximo permitido). */
export function openExtraCardModal(sourceId) {
  const source = clients[sourceId];
  if (!source) return;
  if (!canAddCard(clients, source.id, source.route)) {
    showToast(`${source.name} ya tiene ${MAX_ACTIVE_CARDS_PER_PERSON} cartulinas activas, el máximo permitido.`);
    return;
  }
  openLinkedModal(sourceId, 'extra');
}

/**
 * Teléfono, dirección, indicaciones y dirección alternativa para renovar u otra cartulina:
 * los de la cartulina de origen y, si alguno falta, el más reciente que tenga la persona en
 * cualquiera de sus cartulinas.
 */
/**
 * Cartulina con la foto de la persona: la de origen o la más reciente de sus otras cartulinas del
 * cobro que tenga foto (null si ninguna). La foto se copia con setPhotoFields.
 */
function personPhoto(sourceId) {
  const source = clients[sourceId];
  if (!source) return null;
  if (hasPhoto(source)) return source;
  return personCardIds(clients, source.id, source.route).reverse().map(id => clients[id]).find(item => hasPhoto(item)) || null;
}

export function personContact(sourceId) {
  const source = clients[sourceId] || {};
  const cards = personCardIds(clients, source.id, source.route).reverse(); // de la más reciente a la más antigua
  const pick = field => {
    const own = String(source[field] ?? '').trim();
    if (own) return own;
    for (const id of cards) {
      const value = String(clients[id]?.[field] ?? '').trim();
      if (value) return value;
    }
    return '';
  };
  return { phone: pick('phone'), address: pick('address'), addressNotes: pick('addressNotes'), altAddress: pick('altAddress') };
}

function openLinkedModal(sourceId, mode) {
  const source = clients[sourceId];
  if (!source) return;
  openNewClientModal();
  setLinkedMode(sourceId, mode);
  const routeName = routeSettlements[source.route]?.name || source.route;
  document.querySelector('#new-client-route').textContent = `RUTA ${String(routeName).toLocaleUpperCase('es')}`;
  const fields = newClientForm.elements;
  // Las cartulinas canceladas que vinieron de los sistemas anteriores no traen teléfono ni
  // dirección: se toma el dato más reciente de cualquier cartulina de la persona.
  const contact = personContact(sourceId);
  fields.name.value = source.name;
  // Cédula y teléfono sin números (p. ej. «ZULIA SEMANAL» del sistema anterior) cuentan como faltantes.
  const hasDigits = value => /\d/.test(String(value || ''));
  fields.idNumber.value = hasDigits(source.id) ? source.id : '';
  fields.phone.value = hasDigits(contact.phone) ? contact.phone : '';
  // Solo se puede escribir lo que falta; lo que ya está registrado queda fijo.
  ['name', 'idNumber', 'phone'].forEach(name => { fields[name].readOnly = Boolean(String(fields[name].value).trim()); });
  const missingPhoto = !personPhoto(sourceId);
  document.querySelector('.client-photo-field').hidden = !missingPhoto;
  if (missingPhoto) document.querySelector('#linked-photo-text').textContent = 'Esta persona no tiene foto registrada: tómala o elígela abajo.';
  fields.address.value = contact.address;
  fields.addressNotes.value = contact.addressNotes;
  fields.totalDays.value = source.totalDays || '';
  fields.frequency.value = paymentFrequencyDays[source.frequency] ? source.frequency : 'weekly';
  updateSundayPayday();
  if (contact.altAddress) { setAltAddressOpen(true); document.querySelector('#alt-address-input').value = contact.altAddress; }
  if (state.userRole === 'admin') document.querySelector('#admin-interest-percent').value = source.interestPercent ?? 20;
  updateInsurancePreview();
  updateInstallmentsHint();
  window.setTimeout(() => fields.principal.focus(), 30);
}

export function closeNewClientModal() {
  hideExistingSuggestions();
  newClientModal.hidden = true;
  newClientModal.classList.remove('active');
  newClientForm.reset();
  document.querySelector('#client-photo-preview').hidden = true;
  document.querySelector('#client-photo-preview').removeAttribute('src');
  clearSignature();
  document.querySelector('#client-photo-file-name').textContent = 'Ningún archivo seleccionado';
  setLinkedMode(null);
  if (customModal.hidden && interestModal.hidden && modal.hidden) document.body.classList.remove('modal-open');
}

/**
 * `gps`: resultado de locateDevice() tomado al pulsar crear, o null si no se pidió
 * (admin, o renovación sin cambio de dirección que conserva la ubicación anterior).
 */
/** `photo`: { photo } o { photoData } de la foto tomada en el formulario (core/photos), o null. */
function addNewClient(values, photo = null, insurance, gps = null) {
  const clientId = `client-${Date.now()}`;
  const principal = Math.round(Number(values.principal));
  const interestException = document.querySelector('#interest-exception-toggle').checked;
  const isAdmin = state.userRole === 'admin';
  const source = renewSourceId ? clients[renewSourceId] : null;
  const mode = source ? linkMode : null;
  const interestPercent = isAdmin ? Number(values.adminInterestPercent) : 20;
  const today = localDateISO();
  // Valor total y cuota redondeados a miles (como los seguros): 388.800 → 389.000.
  const total = roundToThousand(principal * (1 + interestPercent / 100));
  const name = values.name.trim();
  const initials = name.split(/\s+/).slice(0, 2).map(part => part[0]).join('').toUpperCase();
  const totalDays = Math.max(1, Math.round(Number(values.totalDays)));
  const frequency = paymentFrequencyDays[values.frequency] ? values.frequency : 'weekly';
  const installments = installmentCount(totalDays, frequency);
  const assignedRoute = source ? source.route : isAdmin ? routeSelect.value : state.workerRoute;
  const route = routeSettlements[assignedRoute];
  const noBaseImpact = isAdmin && document.querySelector('#admin-no-base-impact').checked;
  clients[clientId] = {
    name, initials, route: assignedRoute, balance: total, principal, installment: Math.max(1, roundToThousand(total / installments)),
    status: 'Al día', late: false, id: values.idNumber.trim(), address: values.address.trim(), altAddress: (values.altAddress || '').trim(), addressHistory: [], phone: values.phone.trim(),
    total, term: `${totalDays} días`, breakdown: `${formatMoney(principal)} / ${formatMoney(total - principal)}`,
    paid: 0, installments, progress: 0, routeDay: 1, totalDays, generalInterest: 0,
    interestPercent, insurancePercent: null, insuranceAmount: insurance.amount, insuranceCustom: insurance.custom, insuranceReason: insurance.reason, insuranceCollectedAt: today, insuranceCollectedTs: Date.now(),
    addressNotes: (values.addressNotes || '').trim(), notes: '', notesUpdatedAt: null, notesUpdatedBy: null, payments: [], interestHistory: [], noBaseImpact,
    frequency, creditStartDate: today, visitHistory: [], paymentWarning: false, paidPeriodIndexes: [], schedulePaidBaseline: 0, signedAt: values.signature ? new Date().toISOString() : null, totalPaidAmount: 0, settledAt: null
  };
  const created = clients[clientId];
  setPhotoFields(created, photo);
  // Firma: como la foto, con servidor va aparte y la cartulina lleva su referencia (core/photos).
  setSignatureFields(created, values.signature);
  // Creada un domingo: nunca arranca en domingo. Semanal: el día de cobro elegido (y su color);
  // las demás: la fecha del sábado anterior o del lunes siguiente.
  if (weekdayOf(today) === 0) {
    const payday = Number(values.paymentWeekday);
    const shifted = frequency === 'weekly'
      ? (payday >= 1 && payday <= 6 ? nextWeekdayDate(today, payday) : null)
      : values.paymentWeekday === 'prev' ? shiftDays(today, -1) : values.paymentWeekday === 'next' ? shiftDays(today, 1) : null;
    if (shifted) {
      created.creditStartDate = shifted;
      created.deliveredOn = today;
    }
  }
  if (source) {
    // Renovación: se heredan foto, notas, ubicaciones e historial; si la dirección cambió,
    // la anterior pasa al historial y la ubicación se vuelve a tomar.
    const changedAt = new Date().toISOString();
    const by = isAdmin ? 'Administrador' : state.activeWorker?.name || 'Trabajador';
    setPhotoFields(created, photo || personPhoto(renewSourceId));
    created.notes = source.notes || '';
    created.notesUpdatedAt = source.notesUpdatedAt || null;
    created.notesUpdatedBy = source.notesUpdatedBy || null;
    created.addressHistory = [...(source.addressHistory || [])];
    // Cartulina de la persona que tiene esta misma dirección (la de origen puede no tenerla si
    // vino sin dirección del sistema anterior): de ella se toma la ubicación.
    const sameAddressCard = [source, ...personCardIds(clients, source.id, source.route).reverse().map(id => clients[id])]
      .find(card => card && String(card.address || '').trim() === created.address && hasCoordinates(card.location));
    if (created.address === String(source.address || '').trim() || sameAddressCard) created.location = (sameAddressCard || source).location || null;
    else created.addressHistory.push({ type: 'principal', address: source.address, replacedBy: created.address, location: source.location || null, changedAt, changedBy: by });
    if (created.altAddress === (source.altAddress || '')) created.altLocation = source.altLocation || null;
    else if (source.altAddress) created.addressHistory.push({ type: 'alternativa', address: source.altAddress, replacedBy: created.altAddress || '(eliminada)', location: source.altLocation || null, changedAt, changedBy: by });
    // El historial de préstamos del sistema anterior sigue con la persona (el número sigue la cuenta).
    const history = cardLoanHistory(clients, renewSourceId);
    if (history) created.loanHistory = history;
    if (mode === 'renew') {
      created.renewedFrom = renewSourceId;
      created.renewalCount = (Number(source.renewalCount) || 0) + 1;
      source.renewedTo = clientId;
      source.renewedAt = today;
    }
    // Renovación: ocupa el lugar de la anterior. Otra cartulina: va después de la última
    // cartulina de la persona, para cobrarlas en la misma visita.
    const order = currentRouteOrder(assignedRoute).filter(id => id !== clientId);
    const siblings = personCardIds(clients, source.id, source.route).filter(id => id !== clientId && order.includes(id));
    const anchor = mode === 'extra' ? siblings.sort((a, b) => order.indexOf(a) - order.indexOf(b)).pop() || renewSourceId : renewSourceId;
    const index = order.indexOf(anchor);
    order.splice(index < 0 ? order.length : index + 1, 0, clientId);
    state.clientLibraryOrder[assignedRoute] = order;
  } else placeInRoute(assignedRoute, clientId);
  appendClientCards(clientId);
  if (source) personCardIds(clients, source.id, source.route).forEach(id => { if (id !== clientId) renderClientRows(id); });
  // El trabajador registra al cliente en su domicilio: esa posición (con su precisión y
  // fecha) va al mismo campo que usa el mapa. Sin ubicación, queda marcado para tomarla
  // después desde la ficha.
  if (gps && !hasCoordinates(created.location)) {
    if (gps.location) created.location = { ...gps.location, source: 'alta' };
    else {
      created.location = null;
      created.locationPending = true;
      created.locationFailure = gps.reason;
    }
  }
  const requests = [];
  if (!isAdmin && interestException) {
    requests.push({ type: 'interest', comment: values.interestComment.trim() });
  }
  requests.forEach(request => pendingRequests.push({
    id: `request-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    ...request, clientId, clientName: name, workerId: state.activeWorker.id, workerName: state.activeWorker.name,
    route: isAdmin ? route?.name : state.activeWorker.route, routeId: assignedRoute, createdAt: new Date().toISOString(), status: 'pending'
  }));
  if (route) {
    // El préstamo se resta una sola vez, en «Préstamos». Si el admin lo registra «sin afectar
    // la base del trabajador», ese dinero no salió de su efectivo: entra a la base y sale como préstamo.
    route.loans += principal;
    if (noBaseImpact) route.base += principal;
    route.loansNew.unshift({ name, clientId, amount: principal });
    route.loansEntered.unshift({ name, clientId, amount: total });
    // Los seguros se reciben en efectivo al entregar el préstamo: entran a la base del día.
    route.base += insurance.amount;
    route.monthlyInsurance = (Number(route.monthlyInsurance) || 0) + insurance.amount;
    if (routeSelect.value === assignedRoute) renderAdminRoute(assignedRoute);
    if (state.workerRoute === assignedRoute) renderRouteOperations(route);
  }
  persistBusinessData();
  renderPendingRequests();
  updateCashTotal();
  closeNewClientModal();
  const insuranceCopy = `Seguros ${formatMoney(insurance.amount)}${insurance.custom ? ' (valor especial)' : ''}.`;
  const lead = mode === 'renew' ? `Crédito renovado para ${name}.` : mode === 'extra' ? `Nueva cartulina creada para ${name}.` : isAdmin ? 'Cartulina creada para la ruta seleccionada.' : 'Cliente creado con el interés predeterminado del 20%.';
  const requestsCopy = requests.length ? ` ${requests.length} solicitud(es) enviada(s) a Pendientes.` : '';
  if (gps && !gps.location) {
    showToast(`Cartulina creada sin ubicación (${LOCATION_FAILURE_LABELS[gps.reason] || 'sin GPS'}). Tómala después desde la ficha del cliente.${requestsCopy}`);
  } else if (gps && isApproximateLocation(created.location)) {
    showToast(`${lead} Ubicación aproximada (± ${created.location.accuracy} m): revísala en el mapa.${requestsCopy}`);
  } else showToast(`${lead} ${insuranceCopy}${requestsCopy}`);
  return clientId;
}

/**
 * Sin datos móviles el GPS igual funciona, pero la primera ubicación puede tardar más que
 * los 10 s de espera. Si no alcanzó, se sigue intentando una vez más (hasta 45 s) mientras
 * el trabajador está en el domicilio; la cartulina ya quedó guardada y se envía al servidor
 * cuando vuelva la conexión, con la ubicación si llegó a tiempo.
 */
const RETRY_LOCATION_MS = 45000;
async function retryCreationLocation(clientId) {
  const startedAt = Date.now();
  const { location } = await locateDevice({ timeout: RETRY_LOCATION_MS });
  const client = clients[clientId];
  if (!location || !client || hasCoordinates(client.location)) return;
  client.location = { ...location, source: 'alta', capturedAfterSeconds: Math.round((Date.now() - startedAt) / 1000) + 10 };
  delete client.locationPending;
  delete client.locationFailure;
  persistBusinessData();
  document.dispatchEvent(new CustomEvent('edgecredit:client-location', { detail: { clientId } }));
  showToast(`Ubicación de ${client.name} guardada${isApproximateLocation(client.location) ? `, pero es aproximada (± ${client.location.accuracy} m)` : ` (± ${client.location.accuracy} m)`}.`);
}

// El detalle del cliente se registra aquí para abrir la cartulina nueva tras renovar
// (evita una importación circular new-client ↔ client-detail).
let onRenewed = null;
let creatingClient = false; // evita crear dos veces si pulsan «Crear» mientras se toma la ubicación
export function onClientRenewed(callback) { onRenewed = callback; }

/** Registra los listeners del módulo. Se invoca una sola vez desde app.js. */
/** Debajo de los días del plazo: cuántas cuotas salen («Son 4 cuotas semanales»). */
const INSTALLMENT_WORDS = { daily: ['cuota diaria', 'cuotas diarias'], weekly: ['cuota semanal', 'cuotas semanales'], biweekly: ['cuota quincenal', 'cuotas quincenales'], monthly: ['cuota mensual', 'cuotas mensuales'] };
function updateInstallmentsHint() {
  const hint = document.querySelector('#installments-hint');
  if (!hint) return;
  const days = Number(newClientForm.elements.totalDays.value);
  const frequency = paymentFrequencyDays[newClientForm.elements.frequency.value] ? newClientForm.elements.frequency.value : 'weekly';
  hint.hidden = !(days > 0);
  if (!(days > 0)) return;
  const count = installmentCount(days, frequency);
  const words = INSTALLMENT_WORDS[frequency] || [`cuota ${paymentFrequencyLabels[frequency]}`, 'cuotas'];
  hint.textContent = `Son ${count} ${count === 1 ? words[0] : words[1]}.`;
}

// ── Persona que ya existe en el sistema ──
// Al escribir la cédula o el nombre de un cliente nuevo, debajo del campo aparecen las personas
// que ya están registradas. Al elegir una se cargan todos sus datos:
//  - si su cartulina está cancelada, se abre como «Renovar crédito» (misma foto, dirección,
//    ubicación y referencias; queda enlazada a la cartulina anterior);
//  - si tiene cartulinas activas, como «Otra cartulina» (o se avisa si ya tiene el máximo).

const idDigits = value => String(value || '').replace(/\D/g, '');

/**
 * Cobro donde queda la cartulina que se está creando. Las personas solo se buscan y se comparan
 * dentro de ese cobro: la misma persona en otro cobro es otro cliente (los cobros no se mezclan).
 */
function newClientRoute() {
  if (renewSourceId && clients[renewSourceId]) return clients[renewSourceId].route;
  return state.userRole === 'admin' ? routeSelect.value : state.workerRoute;
}
const nameKey = value => normalizeSearch(value).replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
const MIN_FUZZY_ID = 6;
const MIN_FUZZY_NAME = 8;

/** ¿La cédula escrita es la de esta cartulina, igual o con un solo número de diferencia? */
function idLooksSame(client, idNumber) {
  if (personKey(client?.id) && personKey(client.id) === personKey(idNumber)) return true;
  const typed = idDigits(idNumber);
  const own = idDigits(client?.id);
  return typed.length >= MIN_FUZZY_ID && own.length >= MIN_FUZZY_ID && withinOneEdit(typed, own);
}

/** ¿El nombre escrito es el de esta cartulina, igual o con una sola letra de diferencia? */
function nameLooksSame(client, name) {
  const typed = nameKey(name);
  return typed.length >= MIN_FUZZY_NAME && withinOneEdit(typed, nameKey(client?.name));
}

const firstName = value => nameKey(value).split(' ')[0] || '';

/**
 * Cartulina ya registrada que parece de la misma persona que se está ingresando, o null.
 * - `block`: es la misma persona y no se deja registrar: cédula idéntica; cédula con un número
 *   de diferencia y el mismo primer nombre (o con una letra de diferencia); o el nombre completo
 *   igual o con una letra de diferencia.
 * - `confirm`: la cédula tiene un número de diferencia pero el nombre es otro. Pasa mucho con
 *   familiares (cédulas seguidas), así que se avisa y se deja seguir si lo confirman.
 */
function lookalikePerson(values) {
  let similar = null;
  const route = newClientRoute();
  for (const client of Object.values(clients)) {
    if (!client || client.route !== route) continue;
    const exactId = Boolean(personKey(client.id)) && personKey(client.id) === personKey(values.idNumber);
    if (exactId) return { client, field: 'idNumber', level: 'block' };
    if (nameLooksSame(client, values.name)) return { client, field: 'name', level: 'block' };
    if (idLooksSame(client, values.idNumber)) {
      const typedFirst = firstName(values.name);
      if (typedFirst && withinOneEdit(typedFirst, firstName(client.name))) return { client, field: 'idNumber', level: 'block' };
      similar ||= { client, field: 'idNumber', level: 'confirm' };
    }
  }
  return similar;
}

// Aviso de cédula parecida ya confirmado («es otra persona») para estos datos exactos.
let confirmedLookalike = '';

/** Personas registradas cuyo nombre o cédula coincide con lo escrito (máximo 5). */
function existingPeople(field, text) {
  const digits = String(text || '').replace(/\D/g, '');
  const words = normalizeSearch(text).trim().split(/\s+/).filter(Boolean);
  if (field === 'idNumber' ? digits.length < 4 : words.join('').length < 3) return [];
  const seen = new Set();
  const people = [];
  const route = newClientRoute();
  Object.keys(clients).forEach(id => {
    const client = clients[id];
    const key = personKey(client?.id);
    if (!client || client.route !== route || !key || seen.has(key)) return;
    const matches = field === 'idNumber'
      ? String(client.id || '').replace(/\D/g, '').includes(digits) || idLooksSame(client, text)
      : words.every(word => normalizeSearch(client.name).includes(word)) || nameLooksSame(client, text);
    if (!matches) return;
    seen.add(key);
    const cards = personCardIds(clients, client.id, route);
    const latest = clients[cards.at(-1)];
    const active = activeCardIds(clients, client.id, route);
    const renewable = cards.filter(cardId => canRenew(cardId)).at(-1) || null;
    const person = { latest, active: active.length, renewSource: active.length ? null : renewable, extraSource: active.length ? active.at(-1) : null };
    if (person.renewSource || person.extraSource) people.push(person);
  });
  // Primero las coincidencias exactas de cédula y las cartulinas canceladas (lo que se pidió).
  return people.sort((a, b) => Number(Boolean(b.renewSource)) - Number(Boolean(a.renewSource)) || String(a.latest.name).localeCompare(String(b.latest.name), 'es')).slice(0, 5);
}

function hideExistingSuggestions() {
  document.querySelector('#existing-person-suggestions')?.remove();
}

function renderExistingSuggestions(input) {
  hideExistingSuggestions();
  if (linkMode || input.readOnly) return;
  const people = existingPeople(input.name, input.value);
  if (!people.length) return;
  const box = document.createElement('div');
  box.id = 'existing-person-suggestions';
  box.className = 'existing-person-suggestions';
  box.setAttribute('role', 'listbox');
  box.setAttribute('aria-label', 'Personas que ya están en el sistema');
  const title = document.createElement('p');
  title.className = 'existing-person-title';
  title.textContent = 'Ya está en el sistema · toca para usar sus datos';
  box.append(title);
  people.forEach(person => {
    const { latest } = person;
    const option = document.createElement('button');
    option.type = 'button';
    option.className = 'existing-person-option';
    option.setAttribute('role', 'option');
    option.dataset.existingRenew = person.renewSource || '';
    option.dataset.existingExtra = person.extraSource || '';
    const name = document.createElement('strong');
    name.textContent = latest.name;
    const meta = document.createElement('small');
    const routeName = routeSettlements[latest.route]?.name || latest.route || '';
    const status = person.active ? `${person.active} cartulina${person.active === 1 ? '' : 's'} activa${person.active === 1 ? '' : 's'}`
      : latest.settledAt ? `Cancelada el ${formatDate(latest.settledAt)}` : 'Cancelada';
    meta.textContent = [`Cédula ${latest.id}`, status, routeName && `Ruta ${routeName}`].filter(Boolean).join(' · ');
    const action = document.createElement('span');
    action.className = `existing-person-action ${person.active ? 'is-active' : ''}`;
    action.textContent = person.renewSource ? 'Renovar' : canAddCard(clients, latest.id, latest.route) ? 'Otra cartulina' : 'Máximo de cartulinas';
    const copy = document.createElement('span');
    copy.className = 'existing-person-copy';
    copy.append(name, meta);
    option.append(copy, action);
    box.append(option);
  });
  input.closest('label').after(box);
}

function useExistingPerson(option) {
  const renew = option.dataset.existingRenew;
  const extra = option.dataset.existingExtra;
  hideExistingSuggestions();
  if (renew && clients[renew]) {
    openRenewalModal(renew);
    showToast(`Se cargaron los datos de ${clients[renew].name}. Solo falta el valor del nuevo préstamo.`);
  } else if (extra && clients[extra]) {
    openExtraCardModal(extra);
    if (linkMode === 'extra') showToast(`${clients[extra].name} ya tiene cartulina activa: se abrió como «Otra cartulina» con sus datos.`);
  }
}

export function mount() {
  document.querySelector('#route-position-search').addEventListener('input', renderPositionResults);
  ['totalDays', 'frequency'].forEach(field => {
    newClientForm.elements[field].addEventListener('input', updateInstallmentsHint);
    newClientForm.elements[field].addEventListener('change', updateInstallmentsHint);
  });
  ['name', 'idNumber'].forEach(field => {
    const input = newClientForm.elements[field];
    input.addEventListener('input', () => renderExistingSuggestions(input));
    input.addEventListener('focus', () => renderExistingSuggestions(input));
  });
  newClientForm.addEventListener('click', event => {
    const option = event.target.closest('.existing-person-option');
    if (option) useExistingPerson(option);
  });
  // Al pasar a otro campo (que no sea la lista) se ocultan.
  newClientForm.addEventListener('focusin', event => {
    if (!event.target.closest('.existing-person-suggestions') && !['name', 'idNumber'].includes(event.target.name)) hideExistingSuggestions();
  });
  document.querySelector('#route-position-results').addEventListener('click', event => {
    const option = event.target.closest('[data-position-client]');
    if (option) selectPosition(option.dataset.positionClient);
  });
  document.querySelector('#route-position-clear').addEventListener('click', () => { selectPosition(null); document.querySelector('#route-position-search').focus(); });
  document.querySelector('#toggle-alt-address').addEventListener('click', () => setAltAddressOpen(document.querySelector('#toggle-alt-address').getAttribute('aria-expanded') !== 'true'));
  document.querySelector('#admin-add-client').addEventListener('click', openNewClientModal);
  document.querySelector('#add-client').addEventListener('click', openNewClientModal);
  document.querySelector('#renew-client').addEventListener('click', () => openRenewalModal(state.activeClient));
  document.querySelector('#extra-card-client').addEventListener('click', () => openExtraCardModal(state.activeClient));
  mountSignaturePad();
  document.addEventListener('edgecredit:gps-status', renderNewClientGps);
  document.querySelector('#new-client-gps-activate').addEventListener('click', activateGps);
  document.querySelector('#new-client-gps-help').addEventListener('click', () => openGpsHelp());
  document.querySelector('#client-photo-input').addEventListener('change', event => {
    const preview = document.querySelector('#client-photo-preview');
    const file = event.target.files?.[0];
    document.querySelector('#client-photo-file-name').textContent = file?.name || 'Ningún archivo seleccionado';
    if (!file) { preview.hidden = true; preview.removeAttribute('src'); return; }
    preview.src = URL.createObjectURL(file);
    preview.hidden = false;
  });
  document.querySelector('#new-client-close').addEventListener('click', closeNewClientModal);
  document.querySelector('#new-client-cancel').addEventListener('click', closeNewClientModal);
  document.querySelector('#interest-exception-toggle').addEventListener('change', event => {
    const fields = document.querySelector('#interest-exception-fields');
    fields.hidden = !event.target.checked;
    document.querySelector('#interest-exception-comment').required = event.target.checked && state.userRole === 'worker';
    document.querySelector('#interest-exception-value').required = event.target.checked && state.userRole === 'admin';
  });
  document.querySelector('#insurance-custom-toggle').addEventListener('change', event => setInsuranceCustom(event.target.checked));
  newClientForm.elements.principal.addEventListener('input', updateInsurancePreview);
  newClientForm.elements.frequency.addEventListener('change', updateSundayPayday);
  newClientModal.addEventListener('click', event => { if (event.target === newClientModal) closeNewClientModal(); });
  newClientForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (!newClientForm.reportValidity()) return;
    const values = Object.fromEntries(new FormData(newClientForm).entries());
    const linked = Boolean(renewSourceId && clients[renewSourceId] && linkMode);
    // Una persona que ya está en el sistema no se puede registrar de nuevo, ni con un número o
    // una letra de diferencia: hay que elegirla en las sugerencias («Renovar» u «Otra cartulina»).
    const lookalike = linked ? null : lookalikePerson(values);
    const confirmKey = `${values.idNumber.trim()}|${nameKey(values.name)}`;
    if (lookalike && !(lookalike.level === 'confirm' && confirmedLookalike === confirmKey)) {
      const { client, field, level } = lookalike;
      if (level === 'confirm') {
        confirmedLookalike = confirmKey;
        newClientError.textContent = `La cédula se parece mucho a la de ${client.name} (${client.id}). Si es la misma persona, selecciónala en las sugerencias. Si es otra persona (por ejemplo un familiar), revisa la cédula y vuelve a tocar «Crear» para confirmar.`;
      } else {
        confirmedLookalike = '';
        newClientError.textContent = `${client.name} (cédula ${client.id}) ya está en el sistema${field === 'name' ? ' con un nombre igual o casi igual' : ''}. Selecciónalo en las sugerencias para usar sus datos («Renovar» u «Otra cartulina»); no se puede registrar como cliente nuevo.`;
      }
      const input = newClientForm.elements[field];
      renderExistingSuggestions(input);
      input.focus();
      return;
    }
    confirmedLookalike = '';
    const interestException = document.querySelector('#interest-exception-toggle').checked;
    if (state.userRole === 'admin' && (!Number.isFinite(Number(values.adminInterestPercent)) || Number(values.adminInterestPercent) < 0 || Number(values.adminInterestPercent) > 100)) {
      newClientError.textContent = 'El porcentaje acordado debe estar entre 0 y 100.';
      return;
    }
    const insurance = resolveInsurance(values.principal, document.querySelector('#insurance-custom-toggle').checked, values.insuranceAmount, values.insuranceReason);
    if (insurance.error) {
      newClientError.textContent = insurance.error;
      return;
    }
    if (creatingClient) return;
    creatingClient = true;
    const submit = document.querySelector('#new-client-submit');
    const submitLabel = submit.innerHTML;
    try {
      const photoData = await compressClientPhoto(document.querySelector('#client-photo-input').files?.[0]);
      const sourceId = renewSourceId;
      // Con servidor la foto se guarda aparte (en el celular y luego en el servidor) y la ficha lleva su referencia.
      // (misma ruta que tendrá la cartulina: ver assignedRoute en addNewClient)
      const photoRoute = clients[sourceId]?.route || (state.userRole === 'admin' ? routeSelect.value : state.workerRoute);
      const photo = photoData ? await photoRecordFor(photoData, photoRoute) : null;
      // GPS solo del trabajador (está en el domicilio). Una renovación con la misma dirección
      // conserva la ubicación que ya tenía.
      const source = linked ? clients[renewSourceId] : null;
      const keepsLocation = source && personCardIds(clients, source.id, source.route).map(id => clients[id]).concat(source).some(card => card && String(card.address || '').trim() === values.address.trim() && hasCoordinates(card.location));
      let gps = null;
      if (state.userRole === 'worker' && !keepsLocation) {
        submit.disabled = true;
        submit.setAttribute('aria-busy', 'true');
        submit.textContent = 'Tomando ubicación…';
        gps = await locateDevice({ timeout: 10000 });
        if (newClientModal.hidden) return; // lo cancelaron mientras se tomaba la ubicación
      }
      const payNow = document.querySelector('#new-client-pay-now').checked;
      values.signature = await signatureRecordFor(signatureData(), photoRoute);
      if (newClientModal.hidden) return;
      const createdId = addNewClient(values, photo, insurance, gps);
      if (sourceId && createdId && state.activeClient === sourceId) onRenewed?.(createdId);
      // «Abona hoy»: se abre la cartulina nueva con el registro de abono listo.
      if (payNow && createdId && clients[createdId]) {
        if (state.activeClient !== createdId || state.currentView !== 'detalle-cliente') openClient(createdId);
        openPayment();
      }
      if (createdId && gps && !gps.location && (gps.reason === 'timeout' || gps.reason === 'unavailable')) retryCreationLocation(createdId);
    } catch (error) { newClientError.textContent = error.message || 'No se pudo procesar la foto.'; }
    finally {
      creatingClient = false;
      submit.disabled = false;
      submit.removeAttribute('aria-busy');
      submit.innerHTML = submitLabel;
    }
  });
}
