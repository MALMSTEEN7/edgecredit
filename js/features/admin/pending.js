/**
 * features/admin/pending · Bandeja de solicitudes del equipo (aprobar / rechazar).
 */

import { customModalError, pendingList, routeSelect } from '../../core/dom.js';
import { state } from '../../core/state.js';
import { clients, pendingRequests, persistBusinessData, routeSettlements } from '../../core/store.js';
import { syncCancelledCard } from '../../domain/accounting.js';
import { paymentCycleIndex, updatePaidAmountTotal } from '../../domain/loan-schedule.js';
import { applyInterestReduction, financeCard, recordRetanqueoInRoute, removePayment, retanqueoCard } from '../../domain/restructure.js';
import { renderAdminRoute } from './admin-shell.js';
import { refreshRouteOptions } from './settlement.js';
import { openClient, renderHistory } from '../clients/client-detail.js';
import { renderClientRows } from '../clients/directory.js';
import { renderRouteBuilder } from '../daily-route/daily-route.js';
import { formatDate, formatMoney, routeKey } from '../../shared/format.js';
import { openCustomModal } from '../../ui/custom-modal.js';
import { showToast } from '../../ui/toast.js';
import { roundToThousand } from '../../shared/math.js';
import { EXTERNAL_ROUTE, cancelBaseTransfer, retargetBaseTransfer } from '../../domain/base-transfer.js';
import { syncRouteCollections } from '../../domain/ledger.js';
import { applyClientPhoto } from '../clients/client-photo.js';
import { hasPhoto, photoSrc } from '../../core/photos.js';

export const REQUEST_TITLES = { 'base-transfer': 'Traspaso de base', interest: 'Excepción de interés', insurance: 'Excepción de seguros', 'route-correction': 'Corrección de visita o pago', finance: 'Solicitud de financiación', retanqueo: 'Solicitud de retanqueo', 'interest-reduction': 'Reducción de intereses', 'photo-change': 'Cambio de foto del cliente' };

/** Lo que pidió el trabajador al financiar o retanquear, en una línea. */
export function restructureSummary(request) {
  const p = request.params || {};
  if (request.type === 'finance') return `Saldo ${formatMoney(p.balance)} · interés de financiación ${formatMoney(p.interest)}${p.percent != null ? ` (${p.percent} %)` : ''} · plazo nuevo ${p.totalDays} días · saldo nuevo ${formatMoney(Number(p.balance) + Number(p.interest))}`;
  return `Saldo ${formatMoney(p.balance)} · prestar ${formatMoney(p.extra)} más · intereses ${formatMoney(p.interest)} · seguros ${formatMoney(p.insurance)}${p.insuranceReason ? ` (${p.insuranceReason})` : ''} · plazo nuevo ${p.totalDays} días · saldo nuevo ${formatMoney(Number(p.balance) + Number(p.extra) + Number(p.interest))}`;
}

/** Aplica una financiación o un retanqueo aprobado con los parámetros del trabajador. */
function applyRestructureRequest(request) {
  const client = clients[request.clientId];
  const p = request.params || {};
  if (!client || Number(client.balance) <= 0) return 'La cartulina ya no tiene saldo: no se puede aplicar.';
  const by = `Administrador (solicitó ${request.workerName})`;
  if (request.type === 'finance') financeCard(client, { interest: Number(p.interest), totalDays: Number(p.totalDays), by });
  else {
    const values = { extra: Number(p.extra), interest: Number(p.interest), insurance: Number(p.insurance) };
    retanqueoCard(client, { ...values, insuranceReason: p.insuranceReason || '', totalDays: Number(p.totalDays), by });
    recordRetanqueoInRoute(routeSettlements[client.route], client, request.clientId, values);
  }
  return '';
}

/** Abono final al que se le pidió la reducción (por su hora de registro, o fecha y monto). */
function reductionPayment(client, request) {
  const payments = client?.payments || [];
  return payments.find(item => item.reductionRequest?.id === request.id)
    || (request.paymentAt && payments.find(item => item.at === request.paymentAt))
    || payments.find(item => item.date === request.paymentDate && Number(item.amount) === Number(request.paymentAmount));
}

/** Abono a corregir: el que eligió el trabajador (por su hora de registro) o el de esa fecha. */
function correctedPayment(client, request) {
  const payments = client?.payments || [];
  return (request.paymentAt && payments.find(item => item.at === request.paymentAt)) || payments.find(item => item.date === request.visitDate);
}

const REQUEST_DAY = new Intl.DateTimeFormat('es-CO', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const REQUEST_TIME = new Intl.DateTimeFormat('es-CO', { hour: 'numeric', minute: '2-digit' });

/** Momento en que se hizo la solicitud (createdAt; las antiguas lo llevan en el id: request-<ms>-…). */
function requestCreatedMs(request) {
  const fromField = Date.parse(request.createdAt || '');
  if (Number.isFinite(fromField)) return fromField;
  const fromId = Number(String(request.id || '').match(/^request-(\d{12,})/)?.[1]);
  return Number.isFinite(fromId) ? fromId : null;
}

export function renderPendingRequests() {
  // El punto azul del selector de cobros se actualiza con cada cambio de solicitudes.
  refreshRouteOptions();
  pendingList.replaceChildren();
  const selectedRoute = routeSelect.value;
  const openRequests = pendingRequests.filter(request => request.status === 'pending' && routeKey(request.routeId || request.route) === selectedRoute);
  document.querySelector('#pending-count').textContent = String(openRequests.length);
  if (!openRequests.length) {
    const empty = document.createElement('p');
    empty.className = 'pending-empty';
    empty.textContent = `No hay solicitudes pendientes para la ruta ${routeSettlements[selectedRoute]?.name || selectedRoute}.`;
    pendingList.append(empty);
    return;
  }
  openRequests.forEach(request => {
    const card = document.createElement('article');
    card.className = 'pending-card';
    const copy = document.createElement('div');
    const title = document.createElement('h3');
    title.textContent = REQUEST_TITLES[request.type] || 'Solicitud';
    // Fecha y hora en que se hizo la solicitud.
    const createdMs = requestCreatedMs(request);
    const stamp = document.createElement('time');
    stamp.className = 'pending-time';
    if (createdMs) {
      stamp.dateTime = new Date(createdMs).toISOString();
      const created = new Date(createdMs);
      stamp.textContent = `Solicitada el ${REQUEST_DAY.format(created).replace(/[.,]/g, '').replace(/ de /g, ' ')} · ${REQUEST_TIME.format(created)}`;
    } else stamp.textContent = 'Fecha de la solicitud no registrada';
    const details = document.createElement('p');
    details.textContent = `${request.clientName} · ${routeSettlements[request.routeId || routeKey(request.route)]?.name || request.route} · Solicitó ${request.workerName}`;
    const value = document.createElement('p');
    value.className = 'pending-comment';
    value.textContent = request.type === 'interest-reduction'
      ? `Abono final del ${formatDate(request.paymentDate)}: ${formatMoney(request.paymentAmount)} · reducción de intereses ${formatMoney(request.amount)} → el abono queda en ${formatMoney(Math.max(0, Number(request.paymentAmount) - Number(request.amount)))}. Si la rechazas, ese abono se elimina y la cartulina vuelve a tener saldo.`
      : request.type === 'finance' || request.type === 'retanqueo' ? restructureSummary(request)
      : request.type === 'route-correction' && request.paymentAmount ? `Abono del ${formatDate(request.visitDate)}: registrado ${formatMoney(request.paymentAmount)} → correcto ${formatMoney(request.requestedAmount)}. Motivo: ${request.comment || 'Sin comentario'}`
      : request.type === 'route-correction' && request.requestedAmount ? `Visita del ${formatDate(request.visitDate)} sin abono registrado → pagó ${formatMoney(request.requestedAmount)}. Motivo: ${request.comment || 'Sin comentario'}`
      : `${request.type === 'route-correction' ? 'Motivo enviado' : 'Acuerdo informado'}: ${request.comment || 'Sin comentario'}`;
    if (request.type === 'base-transfer') {
      // Traspaso de base: de qué cobro salió, a cuál llegó y cuándo.
      const origin = routeSettlements[request.routeId]?.name || request.route;
      const external = request.toRouteId === EXTERNAL_ROUTE;
      details.textContent = `${origin} → ${request.toRouteName || request.toRouteId}${external ? ' (fuera de EdgeCredit)' : ''} · Envió ${request.workerName}`;
      value.textContent = `${formatMoney(request.amount)} salieron del efectivo de ${origin}${external ? '' : request.appliedTo === request.toRouteId ? ` y ya están en la base de ${request.toRouteName}` : ` · se suman a ${request.toRouteName} en cuanto este equipo lo procese`}.${request.comment ? ` Comentario: ${request.comment}` : ''}`;
      card.classList.add('is-base-transfer');
    }
    if (request.type === 'photo-change') {
      // Foto actual y foto nueva, lado a lado.
      value.textContent = 'Revisa la foto nueva: si la apruebas, reemplaza la actual.';
      const compare = document.createElement('div');
      compare.className = 'pending-photo-compare';
      // Cada foto puede estar aún en camino (core/photos): «Cargando…» hasta que llegue.
      [['Actual', clients[request.clientId]], ['Nueva', request]].forEach(([label, record]) => {
        const figure = document.createElement('figure');
        const caption = document.createElement('figcaption');
        caption.textContent = label;
        const image = document.createElement('img');
        image.alt = `Foto ${label.toLowerCase()} de ${request.clientName}`;
        const empty = document.createElement('span');
        const show = src => { image.src = src; image.hidden = false; empty.remove(); };
        const src = hasPhoto(record) ? photoSrc(record, ready => { if (image.isConnected) show(ready); }) : '';
        image.hidden = true;
        empty.textContent = hasPhoto(record) ? 'Cargando foto…' : 'Sin foto';
        figure.append(image, empty);
        if (src) show(src);
        figure.append(caption);
        compare.append(figure);
      });
      copy.append(title, stamp, details, value, compare);
    } else copy.append(title, stamp, details, value);
    const actions = document.createElement('div');
    actions.className = 'pending-actions';
    const buttons = request.type === 'base-transfer'
      ? [['approve', 'Confirmar'], ['retarget', 'Cambiar destino'], ['reject', 'Anular']]
      : [['approve', 'Aprobar'], ['reject', 'Rechazar']];
    buttons.forEach(([action, label]) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.pendingAction = action;
      button.dataset.pendingId = request.id;
      button.className = action === 'approve' ? 'primary-button' : 'secondary-button';
      button.textContent = label;
      actions.append(button);
    });
    card.append(copy, actions);
    pendingList.append(card);
  });
}

function resolvePendingRequest(requestId, approved, approvedValue) {
  const request = pendingRequests.find(item => item.id === requestId && item.status === 'pending');
  if (!request) return;
  if (request.type === 'interest-reduction') {
    // Aprobada: se aplica la reducción. Rechazada: ese abono final no se recibió así y se elimina.
    const client = clients[request.clientId];
    const payment = client && reductionPayment(client, request);
    if (client && payment) {
      if (approved) {
        const error = applyInterestReduction(client, payment, request.amount, { by: `Administrador (solicitó ${request.workerName})` });
        if (error) { showToast(error); return; }
      } else {
        removePayment(client, payment);
        syncCancelledCard(client, request.clientId);
      }
      const route = routeSettlements[client.route];
      if (route) syncRouteCollections(clients, { [client.route]: route });
    }
    request.status = approved ? 'approved' : 'rejected';
    request.resolvedAt = new Date().toISOString();
  } else if (request.type === 'photo-change') {
    if (approved) applyClientPhoto(request.clientId, request, { by: `Administrador (solicitó ${request.workerName})` });
    request.status = approved ? 'approved' : 'rejected';
    request.resolvedAt = new Date().toISOString();
    delete request.photoData; // ya no hace falta guardarla en la solicitud
    if (!approved) delete request.photo; // la rechazada no deja la foto en uso
  } else if (approved && (request.type === 'finance' || request.type === 'retanqueo')) {
    const error = applyRestructureRequest(request);
    if (error) { showToast(error); return; }
    request.status = 'approved';
    request.resolvedAt = new Date().toISOString();
  } else if (approved && request.type === 'route-correction') {
    const client = clients[request.clientId];
    if (client) {
      const key = `${routeKey(request.routeId || client.route)}:${request.visitDate}`;
      state.routeVisitOutcomes[key] ||= {};
      const correctedAmount = Number(approvedValue);
      const payment = correctedPayment(client, request);
      let collectionDelta = correctedAmount;
      if (payment) {
        collectionDelta = correctedAmount - Number(payment.amount);
        client.balance = Math.max(0, Number(client.balance) + Number(payment.amount) - correctedAmount);
        payment.amount = correctedAmount;
      } else {
        client.payments ||= [];
        client.payments.unshift({ date: request.visitDate, amount: correctedAmount, method: 'cash', cycleIndex: paymentCycleIndex(client, request.visitDate), correction: true });
        client.balance = Math.max(0, Number(client.balance) - correctedAmount);
      }
      const route = routeSettlements[client.route];
      if (route) syncRouteCollections(clients, { [client.route]: route });
      updatePaidAmountTotal(client);
      client.settledAt = Number(client.balance) <= 0 ? client.settledAt || request.visitDate : null;
      state.routeVisitOutcomes[key][request.clientId] = 'paid';
      client.visitHistory ||= [];
      client.visitHistory = client.visitHistory.filter(item => item.date !== request.visitDate);
      client.visitHistory.push({ date: request.visitDate, outcome: 'paid' });
      syncCancelledCard(client, request.clientId, request.visitDate);
    }
    request.status = 'approved';
  } else if (approved) {
    const client = clients[request.clientId];
    if (client) {
      if (request.type === 'interest') {
        client.interestPercent = approvedValue;
        client.total = roundToThousand(client.principal * (1 + approvedValue / 100));
        client.balance = client.total;
        client.installment = Math.max(1, roundToThousand(client.total / client.installments));
        client.breakdown = `${formatMoney(client.principal)} / ${formatMoney(client.total - client.principal)}`;
      } else client.insurancePercent = approvedValue;
    }
    request.status = 'approved';
  } else request.status = 'rejected';
  persistBusinessData();
  renderPendingRequests();
  if (request.type === 'finance' || request.type === 'retanqueo' || request.type === 'interest-reduction') {
    renderClientRows(request.clientId);
    if (request.clientId === state.activeClient && state.currentView === 'detalle-cliente') openClient(request.clientId);
    renderAdminRoute(routeSelect.value);
  }
  if (request.type === 'photo-change') {
    renderClientRows(request.clientId);
    if (request.clientId === state.activeClient && state.currentView === 'detalle-cliente') openClient(request.clientId);
  }
  if (request.type === 'route-correction') {
    renderRouteBuilder();
    renderClientRows(request.clientId);
    if (request.clientId === state.activeClient && state.currentView === 'detalle-cliente') {
      openClient(request.clientId);
      renderHistory(clients[request.clientId]);
    }
    renderAdminRoute(routeSelect.value);
  }
  showToast(approved ? 'Solicitud aprobada y aplicada al cliente.' : 'Solicitud rechazada.');
}

/** Traspaso de base en Pendientes: confirmar, corregir el cobro de destino o anular. */
function handleBaseTransferAction(request, action) {
  const done = message => { persistBusinessData(); renderPendingRequests(); renderAdminRoute(routeSelect.value); showToast(message); };
  const amount = formatMoney(request.amount);
  if (action === 'approve') {
    request.status = 'approved';
    request.resolvedAt = new Date().toISOString();
    done(`Traspaso de ${amount} a ${request.toRouteName} confirmado.`);
    return;
  }
  if (action === 'reject') {
    openCustomModal({
      title: 'Anular traspaso de base',
      description: `Los ${amount} vuelven a la base de ${routeSettlements[request.routeId]?.name || request.route}${request.appliedTo && request.appliedTo !== EXTERNAL_ROUTE ? ` y se quitan de ${request.toRouteName}` : ''}.`,
      submitLabel: 'Anular traspaso',
      onSubmit: () => { cancelBaseTransfer(request, routeSettlements); done(`Traspaso anulado: ${amount} volvieron a ${request.route}.`); },
    });
    return;
  }
  // Cambiar destino: el dinero pasa al cobro correcto.
  const options = Object.entries(routeSettlements)
    .filter(([id]) => id !== request.routeId)
    .map(([id, route]) => ({ value: id, label: `${route.name}${id === request.toRouteId ? ' (actual)' : ''}` }))
    .sort((a, b) => a.label.localeCompare(b.label, 'es'));
  openCustomModal({
    title: 'Cambiar cobro de destino',
    description: `${amount} que envió ${request.workerName} desde ${request.route}. Hoy están en ${request.toRouteName}. Elige a qué cobro debían ir.`,
    fields: [{ name: 'to', label: 'Cobro correcto', type: 'select', options, value: request.toRouteId, required: true }],
    submitLabel: 'Pasar el dinero',
    onSubmit: values => {
      const toName = routeSettlements[values.to]?.name || values.to;
      if (values.to === request.toRouteId) return undefined;
      const before = request.toRouteName;
      retargetBaseTransfer(request, routeSettlements, values.to, toName);
      done(`${amount} pasaron de ${before} a ${toName}.`);
      return undefined;
    },
  });
}

/** Registra los listeners del módulo. Se invoca una sola vez desde app.js. */
export function mount() {
  pendingList.addEventListener('click', event => {
    const button = event.target.closest('[data-pending-action]');
    if (!button) return;
    const { pendingAction, pendingId } = button.dataset;
    const transfer = pendingRequests.find(item => item.id === pendingId && item.type === 'base-transfer');
    if (transfer) { handleBaseTransferAction(transfer, pendingAction); return; }
    const reduction = pendingRequests.find(item => item.id === pendingId && item.type === 'interest-reduction');
    if (reduction) {
      const approve = pendingAction === 'approve';
      openCustomModal({
        title: approve ? 'Aprobar reducción de intereses' : 'Rechazar reducción de intereses',
        description: approve
          ? `Se descuentan ${formatMoney(reduction.amount)} del abono final de ${reduction.clientName} (${formatMoney(reduction.paymentAmount)}): ese valor sale del cobro y del total de la cartulina.`
          : `Se elimina el abono final de ${formatMoney(reduction.paymentAmount)} de ${reduction.clientName} (${formatDate(reduction.paymentDate)}): sale del cobro y la cartulina vuelve a tener saldo.`,
        submitLabel: approve ? 'Aprobar y aplicar' : 'Rechazar y eliminar el abono',
        onSubmit: () => resolvePendingRequest(pendingId, approve),
      });
      return;
    }
    const photo = pendingRequests.find(item => item.id === pendingId && item.type === 'photo-change');
    if (photo) {
      const approve = pendingAction === 'approve';
      openCustomModal({
        title: approve ? 'Aprobar foto nueva' : 'Rechazar foto nueva',
        description: approve ? `La foto nueva reemplaza la actual de ${photo.clientName}.` : `${photo.clientName} conserva su foto actual.`,
        submitLabel: approve ? 'Aprobar y cambiar' : 'Rechazar',
        onSubmit: () => resolvePendingRequest(pendingId, approve),
      });
      return;
    }
    if (pendingAction === 'approve') {
      const request = pendingRequests.find(item => item.id === pendingId);
      if (!request) return;
      if (request.type === 'finance' || request.type === 'retanqueo') {
        openCustomModal({
          title: `Aprobar ${request.type === 'finance' ? 'financiación' : 'retanqueo'} · ${request.clientName}`,
          description: `${request.workerName} lo solicitó con estos valores: ${restructureSummary(request)}.${request.type === 'retanqueo' ? ' El monto extra entra hoy como préstamo en la liquidación y los seguros a la base.' : ''}`,
          submitLabel: 'Aprobar y aplicar',
          onSubmit: () => resolvePendingRequest(pendingId, true),
        });
        return;
      }
      if (request.type === 'route-correction') {
        openCustomModal({
          title: 'Revisar visita o pago',
          description: `${request.workerName} solicita corregir ${request.paymentAmount ? `el abono de ${formatMoney(request.paymentAmount)}` : 'la visita'} de ${request.clientName} (${formatDate(request.visitDate)}).${request.requestedAmount ? ` Monto que indica: ${formatMoney(request.requestedAmount)}.` : ''} Comentario: ${request.comment}`,
          fields: [{ name: 'amount', label: `Monto correcto del abono (${formatDate(request.visitDate)})`, money: true, thousands: true, type: 'number', min: 1, step: 1, required: true, value: request.requestedAmount || '', placeholder: 'Ingresa el monto acordado' }],
          submitLabel: 'Guardar monto',
          onSubmit: values => {
            const client = clients[request.clientId];
            const existingPayment = correctedPayment(client, request);
            const available = Number(client?.balance || 0) + Number(existingPayment?.amount || 0);
            if (!Number.isFinite(Number(values.amount)) || Number(values.amount) <= 0) { customModalError.textContent = 'Ingresa un monto mayor que cero.'; return false; }
            if (Number(values.amount) > available) { customModalError.textContent = 'El monto corregido supera el saldo que puede aplicarse al crédito.'; return false; }
            resolvePendingRequest(pendingId, true, Number(values.amount));
          }
        });
        return;
      }
      openCustomModal({
        title: request.type === 'interest' ? 'Aprobar excepción de interés' : 'Aprobar excepción de seguros',
        description: `Acuerdo informado por ${request.workerName} para ${request.clientName}: ${request.comment || 'Sin comentario'}. Ingresa el porcentaje aprobado.`,
        fields: [{ name: 'approvedValue', label: 'Porcentaje aprobado (%)', type: 'number', min: 0, step: 0.1, required: true }],
        submitLabel: 'Aprobar y aplicar',
        onSubmit: values => {
          const percent = Number(values.approvedValue);
          if (!Number.isFinite(percent) || percent > 100) { customModalError.textContent = 'Ingresa un porcentaje entre 0 y 100.'; return false; }
          resolvePendingRequest(pendingId, true, percent);
        }
      });
    }
    else {
      const request = pendingRequests.find(item => item.id === pendingId);
      if (!request) return;
      openCustomModal({ title: 'Rechazar solicitud', description: request.type === 'route-correction' ? `¿Deseas rechazar la corrección solicitada para ${request.clientName}?` : request.type === 'finance' || request.type === 'retanqueo' ? `¿Deseas rechazar la solicitud de ${request.workerName} para ${request.clientName}? La cartulina queda como está.` : `¿Deseas rechazar la solicitud de ${request.clientName}? El cliente conservará los valores generales.`, submitLabel: 'Rechazar solicitud', onSubmit: () => resolvePendingRequest(pendingId, false) });
    }
  });
}
