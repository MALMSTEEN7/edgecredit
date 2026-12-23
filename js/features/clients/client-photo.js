/**
 * features/clients/client-photo · Foto del cliente desde su ficha.
 *
 * - Sin foto: el trabajador y el admin la agregan de una vez («Agregar foto»).
 * - Con foto: el admin la cambia directamente; el trabajador envía «Solicitar cambio de foto» y
 *   la foto nueva llega al admin en Pendientes, que la aprueba (se aplica) o la rechaza.
 * La foto también se pone en las otras cartulinas de la misma persona (en el mismo cobro) que
 * no tengan foto. Con servidor la ficha guarda solo la referencia de la foto (core/photos).
 */

import { state } from '../../core/state.js';
import { clients, pendingRequests, persistBusinessData } from '../../core/store.js';
import { personCardIds } from '../../domain/person-cards.js';
import { compressClientPhoto } from '../../shared/media.js';
import { hasPhoto, photoRecordFor, setPhotoFields } from '../../core/photos.js';
import { routeKey } from '../../shared/format.js';
import { showToast } from '../../ui/toast.js';
import { openCustomModal } from '../../ui/custom-modal.js';
import { renderPendingRequests } from '../admin/pending.js';
import { renderClientRows } from './directory.js';
import { setClientAvatar } from './directory.js';

const CAMERA_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8.5h3l1.6-2.2h6.8L17 8.5h3a1.5 1.5 0 0 1 1.5 1.5v8a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 18v-8A1.5 1.5 0 0 1 4 8.5z"/><circle cx="12" cy="13.6" r="3.4"/></svg>';
const CLOCK_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>';

/** Solicitud de cambio de foto aún sin resolver para este cliente (o undefined). */
export function pendingPhotoRequest(clientId) {
  return pendingRequests.find(request => request?.status === 'pending' && request.type === 'photo-change' && request.clientId === clientId);
}

/**
 * Pone la foto en la cartulina y en las otras de la misma persona del mismo cobro (en esas solo
 * si no tenían foto; en la elegida siempre). `source`: { photo } o { photoData } (o la solicitud
 * de cambio de foto). Devuelve los ids que cambiaron.
 */
export function applyClientPhoto(clientId, source, { by = 'Administrador' } = {}) {
  const client = clients[clientId];
  if (!client || !hasPhoto(source)) return [];
  const at = new Date().toISOString();
  const changed = [];
  const ids = client.id ? personCardIds(clients, client.id, client.route) : [clientId];
  [clientId, ...ids.filter(id => id !== clientId)].forEach(id => {
    const card = clients[id];
    if (!card || (id !== clientId && hasPhoto(card))) return;
    setPhotoFields(card, source);
    card.photoUpdatedAt = at;
    card.photoUpdatedBy = by;
    changed.push(id);
  });
  return changed;
}

function whoAmI() {
  return state.userRole === 'admin' ? 'Administrador' : state.activeWorker?.name || 'Trabajador';
}

/** Botón de la ficha según quién la ve y si ya tiene foto. */
export function renderPhotoActions(client, clientId) {
  const button = document.querySelector('#detail-photo-button');
  const note = document.querySelector('#detail-photo-note');
  if (!button || !client) return;
  const withPhoto = hasPhoto(client);
  const isAdmin = state.userRole === 'admin';
  const waiting = !isAdmin && withPhoto && pendingPhotoRequest(clientId);
  button.hidden = false;
  button.disabled = Boolean(waiting);
  button.dataset.mode = !withPhoto ? 'add' : isAdmin ? 'change' : waiting ? 'requested' : 'request';
  // Botón pequeño sobre la esquina de la foto: el texto va en la descripción (al mantener presionado).
  const label = !withPhoto ? 'Agregar foto' : isAdmin ? 'Cambiar foto' : waiting ? 'Cambio de foto solicitado: el administrador debe aprobarlo' : 'Solicitar cambio de foto';
  button.setAttribute('aria-label', label);
  button.title = label;
  // Cámara de líneas (o reloj si la solicitud está esperando al admin).
  button.innerHTML = waiting ? CLOCK_ICON : CAMERA_ICON;
  // Aviso para el admin si hay una foto nueva esperando en Pendientes.
  const adminWaiting = isAdmin && pendingPhotoRequest(clientId);
  note.hidden = !adminWaiting;
  note.textContent = adminWaiting ? 'Foto nueva en Pendientes' : '';
}

async function onPhotoChosen(event) {
  const input = event.target;
  const file = input.files?.[0];
  input.value = '';
  const clientId = state.activeClient;
  if (!file || !clients[clientId]) return;
  let photoData = '';
  try { photoData = await compressClientPhoto(file); }
  catch (error) { showToast(error.message || 'No se pudo leer la foto.'); return; }
  if (!photoData) return;
  // Con servidor: la foto queda en el celular y se sube aparte; la ficha lleva su referencia.
  const photo = await photoRecordFor(photoData, clients[clientId]?.route);
  // La ficha del momento (la sincronización pudo reemplazarla mientras se preparaba la foto).
  const client = clients[clientId];
  if (!photo || !client) return;
  const isAdmin = state.userRole === 'admin';
  if (!hasPhoto(client) || isAdmin) {
    // Agregar (cualquiera, si no tenía) o cambiar (admin): se aplica de una vez.
    const had = hasPhoto(client);
    const changed = applyClientPhoto(clientId, photo, { by: whoAmI() });
    // Si el admin cambió la foto, la solicitud pendiente del trabajador ya no hace falta.
    const open = pendingPhotoRequest(clientId);
    if (isAdmin && open) { open.status = 'rejected'; open.resolvedAt = new Date().toISOString(); delete open.photoData; delete open.photo; open.resolution = 'El administrador puso otra foto'; }
    persistBusinessData();
    changed.forEach(id => renderClientRows(id));
    setClientAvatar(document.querySelector('#detail-avatar'), clients[clientId]);
    renderPhotoActions(clients[clientId], clientId);
    if (isAdmin) renderPendingRequests();
    showToast(had ? `Foto de ${client.name} cambiada.` : `Foto de ${client.name} guardada.`);
    return;
  }
  // Trabajador y ya tenía foto: se envía como solicitud al admin.
  if (pendingPhotoRequest(clientId)) return;
  pendingRequests.unshift({
    id: `request-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    type: 'photo-change', clientId, clientName: client.name,
    routeId: routeKey(client.route), route: client.route,
    workerId: state.activeWorker?.id, workerName: state.activeWorker?.name || 'Trabajador',
    ...photo, createdAt: new Date().toISOString(), status: 'pending',
  });
  persistBusinessData();
  renderPhotoActions(client, clientId);
  showToast('Foto nueva enviada al administrador para aprobarla.');
}

/** Al tocar la cámara: elegir entre tomar la foto ahora o una de la galería del celular. */
function choosePhotoSource() {
  const client = clients[state.activeClient];
  const button = document.querySelector('#detail-photo-button');
  if (!client || button?.disabled) return;
  const mode = button?.dataset.mode;
  openCustomModal({
    title: mode === 'add' ? 'Agregar foto' : mode === 'change' ? 'Cambiar foto' : 'Solicitar cambio de foto',
    description: mode === 'request'
      ? `La foto nueva de ${client.name} le llega al administrador para que la apruebe.`
      : `Foto de ${client.name}: tómala ahora o elige una que ya esté en el celular.`,
    submitLabel: 'Tomar foto',
    extraAction: { label: 'Elegir de la galería', onClick: () => document.querySelector('#detail-photo-input')?.click() },
    onSubmit: () => { document.querySelector('#detail-photo-camera')?.click(); },
  });
}

export function mount() {
  document.querySelector('#detail-photo-button')?.addEventListener('click', choosePhotoSource);
  document.querySelector('#detail-photo-input')?.addEventListener('change', onPhotoChosen);
  document.querySelector('#detail-photo-camera')?.addEventListener('change', onPhotoChosen);
}
