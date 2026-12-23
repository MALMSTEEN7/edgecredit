/**
 * features/clients/directory · Tarjetas de clientes, filtro por ruta/búsqueda
 * y reordenamiento del directorio (drag & drop y táctil).
 */

import { paymentFrequencyLabels } from '../../core/config.js';
import { clientButtons, directoryClientList, routeSelect } from '../../core/dom.js';
import { state } from '../../core/state.js';
import { clients, persistBusinessData, requestedDeletes, routeSettlements } from '../../core/store.js';
import { paidPercent, paymentBehavior, paymentHistory } from '../../domain/loan-schedule.js';
import { clientPendingPayments, syncRouteCollections } from '../../domain/ledger.js';
import { takeBackClientLoans } from '../../domain/accounting.js';
import { openClient } from './client-detail.js';
import { renderAdminRoute } from '../admin/admin-shell.js';
import { todayRouteOrder, visitStatus } from '../daily-route/daily-route.js';
import { formatDate, formatMoney, normalizeSearch } from '../../shared/format.js';
import { showToast } from '../../ui/toast.js';
import { moveId } from '../../shared/math.js';
import { openCustomModal } from '../../ui/custom-modal.js';
import { showView } from '../../ui/navigation.js';
import { renderHomeHeader, renderHomeRowActions } from '../worker/home.js';
import { cardLabel, isActiveCard, withPersonIndex } from '../../domain/person-cards.js';
import { isClavo } from '../../domain/portfolio.js';
import { paintCardColorBand } from '../../domain/card-color.js';
import { photoSignature, photoSrc } from '../../core/photos.js';

/**
 * Agrega las filas del cliente en el Inicio y el directorio. Al cargar muchos clientes de una vez
 * se pasa `{ refresh: false }` y se filtra una sola vez al final (filtrar por cada uno es muy lento).
 */
/** Listas donde van las filas de clientes (Inicio y directorio). */
function clientLists() {
  return [document.querySelector('#inicio .client-list'), document.querySelector('#directorio .client-list')].filter(Boolean);
}

export function appendClientCards(clientId, { refresh = true, lists = clientLists() } = {}) {
  const client = clients[clientId];
  const created = [];
  lists.forEach(list => {
    const isHome = Boolean(list.closest('#inicio'));
    // En el Inicio la fila es un contenedor (lleva botones de acción); en el directorio, un botón.
    const card = document.createElement(isHome ? 'div' : 'button');
    if (!isHome) card.type = 'button';
    card.className = isHome ? 'client-row home-client-row' : 'client-row';
    card.dataset.client = clientId;
    card.dataset.route = client.route;
    const avatar = clientAvatarWithProgress(client);
    const main = document.createElement('span');
    main.className = 'client-main';
    const name = document.createElement('strong');
    name.textContent = client.name;
    const detail = document.createElement('span');
    detail.textContent = `Préstamo activo · Cuota ${formatMoney(client.installment)} · ${paymentFrequencyLabels[client.frequency] || 'Semanal'}`;
    main.append(name, detail);
    const arrow = document.createElement(isHome ? 'button' : 'span');
    arrow.className = isHome ? 'row-chevron home-row-open' : 'row-chevron';
    arrow.textContent = '›';
    if (isHome) { arrow.type = 'button'; arrow.setAttribute('aria-label', `Ver ficha de ${client.name}`); card.append(avatar, main, arrow); }
    else {
      const dragHandle = document.createElement('span');
      dragHandle.className = 'directory-drag-handle';
      dragHandle.textContent = '⠿';
      dragHandle.setAttribute('aria-hidden', 'true');
      card.append(avatar, main, dragHandle, arrow);
    }
    card.addEventListener('click', event => { if (!event.target.closest('[data-home-action]')) openClient(clientId); });
    list.append(card);
    created.push(card);
  });
  renderClientRows(clientId, created);
  if (refresh) filterClientCards();
}

/** Foto (o iniciales) dentro del anillo con el porcentaje pagado de la cartulina. */
export function clientAvatarWithProgress(client, { small = false } = {}) {
  const ring = document.createElement('span');
  ring.className = small ? 'avatar-progress is-small' : 'avatar-progress';
  const avatar = document.createElement('span');
  avatar.className = 'client-avatar avatar-blue';
  setClientAvatar(avatar, client);
  ring.append(avatar);
  paintAvatarProgress(ring, client);
  return ring;
}

export function paintAvatarProgress(ring, client) {
  const percent = paidPercent(client);
  ring.style.setProperty('--progress', `${percent * 3.6}deg`);
  ring.title = `${percent}% pagado`;
}

export function setClientAvatar(element, client) {
  // Si no cambió (misma foto o mismas iniciales) no se vuelve a crear: rehacer la imagen de cada
  // cliente en cada redibujo obligaba al navegador a decodificar todas las fotos otra vez.
  const initials = client.initials || client.name.split(/\s+/).slice(0, 2).map(part => part[0]).join('').toUpperCase();
  const photo = photoSignature(client);
  // La foto puede estar aún en camino (core/photos): mientras tanto, las iniciales.
  const waiting = `w:${photo}:${initials}`;
  // Ya esperaba esta foto: no se anota otro aviso (photoSrc igual reintenta traerla).
  const onReady = element.dataset.avatarSignature === waiting ? undefined
    : () => { if (element.dataset.avatarSignature === waiting) setClientAvatar(element, client); };
  const ready = photo ? photoSrc(client, onReady) : '';
  const signature = ready ? `p:${photo}:${client.name}` : photo ? waiting : `i:${initials}`;
  if (element.dataset.avatarSignature === signature && element.childNodes.length) return;
  element.dataset.avatarSignature = signature;
  element.replaceChildren();
  if (ready) {
    const image = document.createElement('img');
    image.src = ready;
    image.alt = `Foto de ${client.name}`;
    element.classList.add('has-photo');
    element.append(image);
  } else {
    element.classList.remove('has-photo');
    element.textContent = initials;
  }
}

/**
 * Repinta las filas de un cliente. `rows` son sus filas si ya se tienen (redibujo masivo); si no,
 * se buscan. Todo se busca dentro de cada fila, no en toda la página.
 */
export function renderClientRows(clientId, rows = document.querySelectorAll(`.client-row[data-client="${CSS.escape(clientId)}"]`)) {
  const client = clients[clientId];
  if (!client) return;
  rows.forEach(row => {
    row.querySelectorAll('.client-main strong').forEach(node => { if (node.textContent !== client.name) node.textContent = client.name; });
    row.querySelectorAll('.client-avatar').forEach(node => setClientAvatar(node, client));
    row.querySelectorAll('.avatar-progress').forEach(ring => paintAvatarProgress(ring, client));
    row.dataset.route = client.route;
    // Franja de color en el borde superior (día de pago / quincenal / mensual).
    let band = row.querySelector(':scope > .card-color-band');
    if (!band) { band = document.createElement('span'); band.className = 'card-color-band'; row.prepend(band); }
    paintCardColorBand(band, client, row);
    const main = row.querySelector('.client-main');
    const description = main?.querySelector(':scope > span:not(.client-risk-line)');
    // Si la persona tiene varias cartulinas, cada fila indica cuál es.
    const card = isActiveCard(client) ? cardLabel(clients, clientId) : '';
    const cardTag = card ? ` · ${card}` : '';
    if (description) description.textContent = `Préstamo activo${cardTag} · Cuota ${formatMoney(client.installment)} · ${paymentFrequencyLabels[client.frequency] || 'Semanal'}`;
    if (main && !main.querySelector('.client-risk-line')) {
      const riskLine = document.createElement('span');
      riskLine.className = 'client-risk-line';
      riskLine.innerHTML = '<i class="behavior-dot" aria-hidden="true"></i><span></span>';
      main.append(riskLine);
    }
    const risk = paymentBehavior(client);
    const riskLine = main?.querySelector('.client-risk-line');
    if (riskLine) {
      riskLine.style.setProperty('--behavior-color', risk.color);
      riskLine.querySelector('span').textContent = risk.label;
      riskLine.dataset.tier = risk.tier;
      riskLine.title = risk.overduePeriods > 0 ? `Cuotas vencidas sin pagar según la frecuencia ${paymentFrequencyLabels[client.frequency]?.toLocaleLowerCase('es') || 'semanal'}.` : 'Sin cuotas vencidas pendientes.';
    }
    // «Abono por cerrar»: abonos que aún no entran a un cierre; se quita al verificar y cerrar la ruta.
    const pendingPayments = clientPendingPayments(client, routeSettlements[client.route]);
    let pendingBadge = main?.querySelector(':scope > .pending-payment-badge');
    if (pendingPayments.length && main) {
      if (!pendingBadge) { pendingBadge = document.createElement('span'); pendingBadge.className = 'pending-payment-badge'; main.append(pendingBadge); }
      const total = pendingPayments.reduce((sum, payment) => sum + (Number(payment.amount) || 0), 0);
      pendingBadge.textContent = `Abono ${formatMoney(total)} · por cerrar`;
      pendingBadge.title = pendingPayments.length === 1 ? 'Abono registrado que aún no entra a un cierre de ruta.' : `${pendingPayments.length} abonos registrados que aún no entran a un cierre de ruta.`;
    } else pendingBadge?.remove();
    const status = row.querySelector('.status');
    const late = risk.overduePeriods > 0 || client.late;
    if (status) { status.textContent = late ? 'Mora' : 'Al día'; status.classList.toggle('status-late', late); status.classList.toggle('status-current', !late); }
  });
}

/**
 * Repinta muchos clientes de una vez (al cargar o al recibir cambios del servidor): busca todas
 * las filas una sola vez y arma el índice de personas una sola vez. Los clientes que aún no
 * tienen fila en el directorio se agregan. No filtra: quien llama filtra una vez al final.
 */
// Filas que todavía no se dibujan: cartulinas canceladas y de otros cobros. Dibujar miles de
// filas que nadie ve hacía muy lenta la carga (el admin tiene más de 6.000 cartulinas); se
// agregan cuando hacen falta (cambiar de cobro, filtro «Canceladas» o una búsqueda).
const deferredRows = new Set();

function currentListRoute() {
  return state.userRole === 'admin' ? routeSelect.value : state.workerRoute;
}

/** ¿La fila de este cliente puede verse ahora? (`wide`: se muestran también las canceladas). */
function rowNeeded(client, route, wide) {
  return Boolean(client) && client.route === route && (wide || Number(client.balance) > 0);
}

/** Dibuja las filas pendientes que ya hacen falta. */
function ensureRows(route, wide) {
  if (!deferredRows.size) return;
  const lists = clientLists();
  const due = [...deferredRows].filter(id => {
    if (!clients[id]) { deferredRows.delete(id); return false; }
    return rowNeeded(clients[id], route, wide);
  });
  if (!due.length) return;
  withPersonIndex(clients, () => due.forEach(id => { deferredRows.delete(id); appendClientCards(id, { refresh: false, lists }); }));
}

export function renderClientsBulk(ids) {
  const rowsByClient = new Map();
  document.querySelectorAll('.client-row[data-client]').forEach(row => {
    const id = row.dataset.client;
    if (!rowsByClient.has(id)) rowsByClient.set(id, []);
    rowsByClient.get(id).push(row);
  });
  // Las listas se buscan una sola vez: buscarlas por cada cliente recorría toda la página
  // (con miles de filas, cada búsqueda era más lenta que la anterior).
  const lists = clientLists();
  const directory = document.querySelector('#directorio');
  const route = currentListRoute();
  const wide = wideListing();
  withPersonIndex(clients, () => ids.forEach(id => {
    if (!clients[id]) return;
    const rows = rowsByClient.get(id) || [];
    if (rows.some(row => directory?.contains(row))) renderClientRows(id, rows);
    else if (rowNeeded(clients[id], route, wide)) { deferredRows.delete(id); appendClientCards(id, { refresh: false, lists }); }
    else deferredRows.add(id);
  }));
}

/** Qué pasa en la liquidación del cobro al borrar la cartulina (se prueba en una copia de la ruta). */
function deletionRouteNote(client, clientId) {
  const route = routeSettlements[client.route];
  if (!route) return null;
  const copy = structuredClone(route);
  const done = takeBackClientLoans(copy, client, clientId);
  const parts = [];
  if (done.items.length) {
    parts.push(`Préstamos ${formatMoney(Number(route.loans) || 0)} → ${formatMoney(Number(copy.loans) || 0)}`);
    if (Number(copy.base) !== Number(route.base)) parts.push(`Base ${formatMoney(Number(route.base) || 0)} → ${formatMoney(Number(copy.base) || 0)} (seguros)`);
    parts.push('sale de la lista de préstamos, como si no se hubiera creado');
  }
  if (done.closedDays.length) parts.push(`Lo que entró al cierre del ${done.closedDays.map(formatDate).join(', ')} no se cambia`);
  return parts.length ? { type: 'note', label: 'En la liquidación', value: parts.join(' · ') } : null;
}

export function removeClient(clientId) {
  if (state.userRole !== 'admin' || !clients[clientId]) return;
  const note = deletionRouteNote(clients[clientId], clientId);
  openCustomModal({
    title: 'Eliminar cliente', description: `Se borrará a ${clients[clientId].name} (saldo ${formatMoney(Number(clients[clientId].balance) || 0)}) para todos los equipos, con sus abonos. Si fue un error, se recupera desde Movimientos.`, submitLabel: 'Eliminar para siempre',
    fields: note ? [note] : [],
    onSubmit: () => {
      const client = clients[clientId];
      if (!client) return;
      // Como un «deshacer» de la creación: su préstamo (y sus retanqueos) salen de la liquidación
      // si todavía no entraron a un cierre, y la cartulina de la que se renovó deja de apuntarle.
      const route = routeSettlements[client.route];
      const done = takeBackClientLoans(route, client, clientId);
      const source = clients[client.renewedFrom];
      if (source?.renewedTo === clientId) { delete source.renewedTo; delete source.renewedAt; }
      delete clients[clientId];
      requestedDeletes.add(`clients:${clientId}`);
      if (route) syncRouteCollections(clients, { [client.route]: route }, undefined, { emptyOk: true });
      persistBusinessData();
      document.querySelectorAll(`.client-row[data-client="${clientId}"]`).forEach(node => { node.hidden = true; });
      if (source) renderClientRows(client.renewedFrom);
      if (route && routeSelect.value === client.route) renderAdminRoute(client.route);
      showView('directorio');
      if (done.items.length) showToast(`${client.name} borrado. Préstamos bajó ${formatMoney(done.loans)}${done.insurance ? ` y la base ${formatMoney(done.insurance)}` : ''}.`);
    }
  });
}

/**
 * Filtro del directorio: activas (con saldo), buenos / regulares / malos (según el
 * historial de pagos de las cartulinas activas) y canceladas (saldo en cero).
 */
let directoryFilter = 'active';

function directoryCategory(client) {
  if (Number(client.balance) <= 0) return 'cancelled';
  return paymentHistory(client).level; // good | irregular | bad
}

function matchesDirectoryFilter(client) {
  // Clavos: cartulinas con saldo sin abonar hace meses (Reportes › Cartera elige cuántos).
  if (directoryFilter === 'clavo') return isClavo(client);
  const category = directoryCategory(client);
  if (directoryFilter === 'active') return category !== 'cancelled';
  return category === directoryFilter;
}

function renderDirectoryFilterCounts(route) {
  const counts = { active: 0, good: 0, irregular: 0, bad: 0, cancelled: 0, clavo: 0 };
  Object.values(clients).forEach(client => {
    if (!client || client.route !== route) return;
    const category = directoryCategory(client);
    counts[category] += 1;
    if (isClavo(client)) counts.clavo += 1;
    if (category !== 'cancelled') counts.active += 1;
  });
  Object.entries(counts).forEach(([key, value]) => {
    const node = document.querySelector(`[data-filter-count="${key}"]`);
    if (node) node.textContent = String(value);
  });
}

/** ¿Hay que mostrar también las canceladas? (filtro «Canceladas» o una búsqueda escrita). */
function wideListing() {
  return directoryFilter === 'cancelled' || Boolean(document.querySelector('#directory-search')?.value.trim()) || Boolean(document.querySelector('#home-search')?.value.trim());
}

export function filterClientCards() {
  const route = state.userRole === 'admin' ? routeSelect.value : state.workerRoute;
  const directoryQuery = normalizeSearch(document.querySelector('#directory-search')?.value.trim());
  const homeQuery = normalizeSearch(document.querySelector('#home-search')?.value.trim());
  ensureRows(route, wideListing());
  const todayOrder = todayRouteOrder(route);
  document.querySelectorAll('#worker-view [data-client][data-route]').forEach(card => {
    const matchesRoute = card.dataset.route === route;
    const exists = Object.prototype.hasOwnProperty.call(clients, card.dataset.client);
    const homeClient = clients[card.dataset.client];
    const inHome = Boolean(card.closest('#inicio .client-list'));
    // Cada lista tiene su buscador (Inicio y Directorio); se busca por nombre o cédula.
    const query = inHome ? homeQuery : directoryQuery;
    const matchesQuery = !query || normalizeSearch(card.textContent).includes(query) || (exists && normalizeSearch(homeClient.id).includes(query));
    // Inicio: solo cartulinas activas de la ruta del día que aún no se visitaron hoy
    // (al registrar un abono o "No pagó hoy" la fila desaparece del Inicio). Si el trabajador
    // todavía no armó la ruta del día, el Inicio queda vacío (solo el aviso). Al buscar en el
    // Inicio aparecen todas las cartulinas activas de la ruta que coincidan.
    const dailySelected = !inHome || (exists && Number(homeClient.balance) > 0 && (homeQuery || (visitStatus(card.dataset.client) === 'pending' && (todayOrder.includes(card.dataset.client) || (!todayOrder.length && state.userRole !== 'worker')))));
    const inDirectory = Boolean(card.closest('#directorio'));
    const passesFilter = !inDirectory || (exists && matchesDirectoryFilter(homeClient));
    card.hidden = !exists || !matchesRoute || !matchesQuery || !dailySelected || !passesFilter;
  });
  if (state.userRole === 'worker' && todayOrder.length) {
    const homeList = document.querySelector('#inicio .client-list');
    [...homeList.querySelectorAll('.client-row')].sort((a, b) => todayOrder.indexOf(a.dataset.client) - todayOrder.indexOf(b.dataset.client)).forEach(row => homeList.append(row));
  }
  renderDirectoryFilterCounts(route);
  const anyVisible = [...document.querySelectorAll('#directorio .client-row')].some(row => !row.hidden);
  document.querySelector('#directory-empty').hidden = anyVisible;
  const directoryTitle = document.querySelector('#directory-title');
  if (state.userRole === 'admin') directoryTitle.textContent = `Directorio · Ruta ${routeSettlements[route].name}`;
  else directoryTitle.textContent = 'Directorio';
  if (state.userRole === 'worker') {
    const order = state.clientLibraryOrder[route] || [];
    document.querySelectorAll('#directorio .client-list').forEach(list => {
      const rows = [...list.querySelectorAll('.client-row')];
      rows.forEach(row => {
        row.draggable = true;
        if (!row.querySelector('.directory-drag-handle')) {
          const handle = document.createElement('span');
          handle.className = 'directory-drag-handle'; handle.textContent = '⠿'; handle.setAttribute('aria-hidden', 'true');
          row.prepend(handle);
        }
        else row.prepend(row.querySelector('.directory-drag-handle'));
      });
      rows.sort((a, b) => {
        const ai = order.indexOf(a.dataset.client), bi = order.indexOf(b.dataset.client);
        return (ai < 0 ? Number.MAX_SAFE_INTEGER : ai) - (bi < 0 ? Number.MAX_SAFE_INTEGER : bi);
      }).forEach(row => list.append(row));
    });
  } else document.querySelectorAll('#directorio .client-row').forEach(row => { row.draggable = false; row.querySelector('.directory-drag-handle')?.remove(); });
  if (state.userRole === 'worker') { renderHomeHeader(); renderHomeRowActions(); }
}

/** Registra los listeners del módulo. Se invoca una sola vez desde app.js. */
export function mount() {
  document.querySelector('#directory-filters').addEventListener('click', event => {
    const chip = event.target.closest('[data-directory-filter]');
    if (!chip) return;
    directoryFilter = chip.dataset.directoryFilter;
    document.querySelectorAll('[data-directory-filter]').forEach(button => {
      const active = button === chip;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-checked', String(active));
    });
    filterClientCards();
  });
  directoryClientList.addEventListener('dragstart', event => {
    const card = event.target.closest('.client-row[draggable="true"]');
    if (!card || state.userRole !== 'worker') return;
    state.draggedRouteClient = { id: card.dataset.client, mode: 'directory' };
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', state.draggedRouteClient.id);
    card.classList.add('is-dragging');
  });
  directoryClientList.addEventListener('dragend', event => event.target.closest('.client-row')?.classList.remove('is-dragging'));
  directoryClientList.addEventListener('dragover', event => { if (state.draggedRouteClient?.mode === 'directory') event.preventDefault(); });
  directoryClientList.addEventListener('drop', event => {
    if (state.draggedRouteClient?.mode !== 'directory') return;
    event.preventDefault();
    const target = event.target.closest('.client-row');
    const id = state.draggedRouteClient.id;
    const order = [...directoryClientList.querySelectorAll('.client-row')].filter(row => row.dataset.route === state.workerRoute).map(row => row.dataset.client);
    state.clientLibraryOrder[state.workerRoute] = moveId(order, id, target?.dataset.client === id ? null : target?.dataset.client);
    state.draggedRouteClient = null;
    persistBusinessData();
    filterClientCards();
  });
  directoryClientList.addEventListener('pointerdown', event => {
    if (event.pointerType === 'mouse') return;
    const handle = event.target.closest('.directory-drag-handle');
    const card = handle?.closest('.client-row');
    if (!card || state.userRole !== 'worker') return;
    event.preventDefault();
    state.directoryPointerDrag = { id: card.dataset.client, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, moved: false };
    card.classList.add('is-dragging');
  });
  window.addEventListener('pointermove', event => {
    if (!state.directoryPointerDrag || event.pointerId !== state.directoryPointerDrag.pointerId) return;
    if (!state.directoryPointerDrag.moved && Math.hypot(event.clientX - state.directoryPointerDrag.startX, event.clientY - state.directoryPointerDrag.startY) > 8) state.directoryPointerDrag.moved = true;
    if (!state.directoryPointerDrag.moved) return;
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest('#directorio .client-row');
    directoryClientList.querySelectorAll('.is-drop-target').forEach(row => row.classList.remove('is-drop-target'));
    target?.classList.add('is-drop-target');
  });
  window.addEventListener('pointerup', event => {
    if (!state.directoryPointerDrag || event.pointerId !== state.directoryPointerDrag.pointerId) return;
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest('#directorio .client-row');
    const id = state.directoryPointerDrag.id;
    const order = [...directoryClientList.querySelectorAll('.client-row')].filter(row => row.dataset.route === state.workerRoute).map(row => row.dataset.client);
    if (state.directoryPointerDrag.moved && target && target.dataset.client !== id) state.clientLibraryOrder[state.workerRoute] = moveId(order, id, target.dataset.client);
    state.directoryPointerDrag = null;
    directoryClientList.querySelectorAll('.is-dragging,.is-drop-target').forEach(row => row.classList.remove('is-dragging', 'is-drop-target'));
    persistBusinessData(); filterClientCards();
  });
  clientButtons.forEach(button => button.addEventListener('click', event => { if (!event.target.closest('[data-home-action]')) openClient(button.dataset.client); }));
  // Buscadores: se filtra cuando se deja de escribir un instante (no con cada letra).
  let searchTimer = null;
  const searchSoon = () => { window.clearTimeout(searchTimer); searchTimer = window.setTimeout(filterClientCards, 180); };
  document.querySelector('#directory-search')?.addEventListener('input', searchSoon);
  document.querySelector('#home-search')?.addEventListener('input', searchSoon);
}
