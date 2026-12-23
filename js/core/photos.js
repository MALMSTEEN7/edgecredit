/**
 * core/photos · Fotos de los clientes aparte de la ficha (supabase/fotos.sql).
 *
 * Antes la foto iba dentro de la ficha (`photoData`, ~27 KB de texto): viajaba con cada abono,
 * se repetía en cada renovación y era casi todo el peso de la descarga. Ahora:
 * - La ficha guarda solo `photo`: la huella del contenido ('<32 hex>.jpg'). La misma foto es un
 *   solo registro en el servidor (tabla client_photos) aunque esté en varias cartulinas.
 * - La foto se baja cuando se va a mostrar, de a pocas a la vez, y queda guardada en el celular
 *   (IndexedDB): sin señal se sigue viendo. El trabajador además baja en segundo plano las de su
 *   ruta cuando hay señal, para tenerlas todas en la calle.
 * - Una foto tomada sin señal se ve de una vez y se sube sola al volver la conexión (cola).
 * - Las fichas que aún traen la foto adentro (antes de este cambio, o de un celular con la versión
 *   anterior) se siguen viendo. El celular guarda esas fotos con su huella (así no las vuelve a
 *   bajar) y el administrador las pasa a la tabla en segundo plano, una persona a la vez.
 * Sin servidor (modo local) la foto sigue dentro de la ficha, como antes.
 */

import { backend, backendEnabled } from './backend.js';
import { offlineGet, offlinePut } from './offline-store.js';
import { clients, persistBusinessData } from './store.js';
import { syncActive, syncDownloading, syncRole } from './sync.js';

const PHOTO_TABLE = 'client_photos';
const PHOTO_UPLOADS_KEY = 'edgecredit-photo-uploads';
const PHOTO_REF = /^[0-9a-f]{32}\.(jpg|png|webp)$/;
const PHOTO_EXTENSIONS = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const MAX_PHOTO_DOWNLOADS = 3;
const PHOTO_RETRY_MS = 60 * 1000;
// Foto que aún no está en el servidor (la ficha llegó antes que la foto) o sin señal: se vuelve a
// buscar sola a los 5 s, 15 s y luego cada minuto mientras alguien la esté esperando en pantalla.
const PHOTO_DOWNLOAD_RETRY_MS = [5000, 15000, PHOTO_RETRY_MS];

const photoMemory = new Map();   // huella → data URL
const photoLoading = new Map();  // huella → Promise<string>
const photoRetry = new Map();    // huella → { at: desde cuándo se puede reintentar, attempts }
const photoWaiters = new Map();  // huella → funciones a llamar cuando llegue
const photoQueue = [];
let photoDownloads = 0;

const photoStoreKey = ref => `photo:${ref}`;

/** Huella de la foto de una ficha o solicitud ('' si no tiene o es una foto dentro de la ficha). */
export function photoRefOf(record) {
  const ref = record?.photo;
  return typeof ref === 'string' && PHOTO_REF.test(ref) ? ref : '';
}

export function hasPhoto(record) {
  return Boolean(photoRefOf(record) || record?.photoData);
}

/**
 * La foto para mostrar ya (data URL), o '' si todavía tiene que llegar: en ese caso empieza a
 * buscarla y `onReady(src)` se llama cuando llegue.
 */
export function photoSrc(record, onReady) {
  if (!record) return '';
  // Foto dentro de la ficha: es la más nueva aunque también tenga huella (la puso un celular con
  // la versión anterior, que no conoce `photo`).
  if (typeof record.photoData === 'string' && record.photoData) return record.photoData;
  const ref = photoRefOf(record);
  if (!ref) return '';
  if (photoMemory.has(ref)) return photoMemory.get(ref);
  if (onReady) {
    if (!photoWaiters.has(ref)) photoWaiters.set(ref, new Set());
    photoWaiters.get(ref).add(onReady);
  }
  loadPhoto(ref);
  return '';
}

/** Señal para comparar si la foto de una ficha cambió (sin leer la foto entera). */
export function photoSignature(record) {
  const inline = record?.photoData;
  if (typeof inline === 'string' && inline) return `${inline.length}:${inline.slice(-24)}`;
  return photoRefOf(record);
}

/** Copia la foto de `source` (huella o foto dentro de la ficha) a `target`. true si tiene. */
export function setPhotoFields(target, source) {
  const inline = typeof source?.photoData === 'string' ? source.photoData : '';
  const ref = inline ? '' : photoRefOf(source);
  delete target.photo;
  if (ref) { target.photo = ref; delete target.photoData; }
  else if (inline) target.photoData = inline;
  else delete target.photoData;
  return Boolean(ref || inline);
}

function rememberPhoto(ref, src) {
  photoMemory.set(ref, src);
  photoRetry.delete(ref);
  const waiters = photoWaiters.get(ref);
  photoWaiters.delete(ref);
  waiters?.forEach(fn => { try { fn(src); } catch (error) { console.warn('Foto sin mostrar', error); } });
}

function limitDownloads(task) {
  return new Promise((resolve, reject) => {
    const run = () => {
      photoDownloads += 1;
      task().then(resolve, reject).finally(() => { photoDownloads -= 1; photoQueue.shift()?.(); });
    };
    if (photoDownloads < MAX_PHOTO_DOWNLOADS) run(); else photoQueue.push(run);
  });
}

async function downloadPhoto(ref) {
  const db = await backend();
  const { data, error } = await db.from(PHOTO_TABLE).select('data').eq('id', ref).maybeSingle();
  if (error || typeof data?.data !== 'string' || !data.data.startsWith('data:image/')) return '';
  return data.data;
}

/** Busca la foto: memoria → celular → servidor. '' si no está (o sin señal). */
export function loadPhoto(ref) {
  if (!PHOTO_REF.test(ref || '')) return Promise.resolve('');
  if (photoMemory.has(ref)) return Promise.resolve(photoMemory.get(ref));
  if (photoLoading.has(ref)) return photoLoading.get(ref);
  const promise = (async () => {
    const saved = await offlineGet(photoStoreKey(ref));
    if (typeof saved === 'string' && saved.startsWith('data:image/')) return saved;
    if (!backendEnabled() || !syncActive() || !navigator.onLine) return '';
    if (Date.now() < (photoRetry.get(ref)?.at || 0)) return '';
    const downloaded = await limitDownloads(() => downloadPhoto(ref));
    if (downloaded) offlinePut(photoStoreKey(ref), downloaded);
    else retryPhotoLater(ref);
    return downloaded;
  })().catch(() => '').then(src => {
    photoLoading.delete(ref);
    if (src) rememberPhoto(ref, src);
    return src;
  });
  photoLoading.set(ref, promise);
  return promise;
}

function retryPhotoLater(ref) {
  const attempts = (photoRetry.get(ref)?.attempts || 0) + 1;
  const delay = PHOTO_DOWNLOAD_RETRY_MS[Math.min(attempts, PHOTO_DOWNLOAD_RETRY_MS.length) - 1];
  photoRetry.set(ref, { at: Date.now() + delay, attempts });
  window.setTimeout(() => { if (photoWaiters.has(ref)) loadPhoto(ref); }, delay + 50);
}

/** Huella del contenido: los primeros 128 bits del SHA-256 del data URL. '' si no se puede. */
async function photoRefFor(src) {
  const extension = PHOTO_EXTENSIONS[/^data:([^;,]+)[;,]/.exec(src || '')?.[1]];
  if (!extension || !globalThis.crypto?.subtle) return '';
  try {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(src)));
    return `${Array.from(digest.slice(0, 16), byte => byte.toString(16).padStart(2, '0')).join('')}.${extension}`;
  } catch { return ''; }
}

/** Deja la foto en el celular con su huella (sin red). */
async function keepPhoto(ref, src) {
  if (!photoMemory.has(ref)) rememberPhoto(ref, src);
  if (!(await offlineGet(photoStoreKey(ref)))) offlinePut(photoStoreKey(ref), src);
}

/**
 * Foto recién tomada (data URL) → lo que va en la ficha: { photo } con servidor, o
 * { photoData } sin servidor. La foto se guarda en el celular y se sube en segundo plano.
 */
export async function photoRecordFor(src, routeId) {
  if (!src) return null;
  if (!backendEnabled()) return { photoData: src };
  const ref = await photoRefFor(src);
  if (!ref) return { photoData: src };
  await keepPhoto(ref, src);
  queuePhotoUpload(ref, routeId);
  return { photo: ref };
}

// ── Subida (cola en el celular: sobrevive a cerrar la app y a quedarse sin señal) ──

function readPhotoUploads() {
  try {
    const list = JSON.parse(localStorage.getItem(PHOTO_UPLOADS_KEY) || '[]');
    return Array.isArray(list) ? list.filter(item => PHOTO_REF.test(item?.ref || '')) : [];
  } catch { return []; }
}

function writePhotoUploads(list) {
  try {
    const unique = [...new Map(list.map(item => [item.ref, item])).values()];
    if (unique.length) localStorage.setItem(PHOTO_UPLOADS_KEY, JSON.stringify(unique));
    else localStorage.removeItem(PHOTO_UPLOADS_KEY);
  } catch { /* sin espacio: se reintenta desde la ficha */ }
}

function queuePhotoUpload(ref, routeId) {
  writePhotoUploads([...readPhotoUploads(), { ref, routeId: routeId || null }]);
  schedulePhotoUploads(50);
}

let uploadTimer = null;
let uploadingPhotos = null;
let photoUploadRetryAt = 0; // tras un fallo, la cola espera antes de reintentar

function schedulePhotoUploads(delay = 1000) {
  window.clearTimeout(uploadTimer);
  uploadTimer = window.setTimeout(() => { uploadPendingPhotos().catch(() => {}); }, delay);
}

/** true: subida (o ya estaba); false: no se pudo (se reintenta); null: la foto ya no está en el celular. */
async function uploadPhoto(ref, routeId) {
  const src = photoMemory.get(ref) || await offlineGet(photoStoreKey(ref));
  if (typeof src !== 'string' || !src.startsWith('data:image/')) return null;
  const db = await backend();
  const { error } = await db.from(PHOTO_TABLE).insert({ id: ref, route_id: routeId || null, data: src });
  return !error || error.code === '23505' || /duplicate key/i.test(error.message || '');
}

/** Sube las fotos tomadas en este celular que aún no están en el servidor. true si no queda ninguna. */
export function uploadPendingPhotos() {
  if (uploadingPhotos) return uploadingPhotos;
  uploadingPhotos = (async () => {
    if (!readPhotoUploads().length) return true;
    if (!backendEnabled() || !syncActive() || !navigator.onLine || Date.now() < photoUploadRetryAt) return false;
    let failed = false;
    for (const item of readPhotoUploads()) {
      if (!syncActive() || !navigator.onLine) return false;
      let done = false;
      try { done = await uploadPhoto(item.ref, item.routeId); } catch { done = false; }
      // Una que no pasa (sin señal, o la tomó otro usuario en este celular) no frena a las demás.
      if (done === false) { failed = true; continue; }
      writePhotoUploads(readPhotoUploads().filter(other => other.ref !== item.ref));
    }
    if (failed) {
      photoUploadRetryAt = Date.now() + PHOTO_RETRY_MS;
      schedulePhotoUploads(PHOTO_RETRY_MS + 100);
    }
    return !failed;
  })().finally(() => { uploadingPhotos = null; });
  return uploadingPhotos;
}

export function pendingPhotoUploads() {
  return readPhotoUploads().length;
}

// ── En segundo plano: fotos dentro de la ficha, precarga del trabajador y paso del admin ──

const seededInline = new Set();
const inlineToSeed = new Map(); // señal → data URL, tomadas al vuelo (ver captureInlinePhotos)

/**
 * Fotos que vienen dentro de la ficha (copia del celular de antes de este cambio): se toman en el
 * acto, sin esperar, porque la verificación con el servidor puede reemplazar enseguida la ficha
 * por la ya pasada a la tabla (sin la foto adentro). Luego seedInlinePhotos las guarda con su
 * huella y así no se bajan otra vez.
 */
function captureInlinePhotos() {
  Object.values(clients).forEach(client => {
    const src = client?.photoData;
    if (typeof src !== 'string' || !src.startsWith('data:image/')) return;
    const signature = photoSignature(client);
    if (!seededInline.has(signature)) inlineToSeed.set(signature, src);
  });
}

async function seedInlinePhotos() {
  for (const [signature, src] of [...inlineToSeed]) {
    inlineToSeed.delete(signature);
    const ref = await photoRefFor(src);
    if (ref) await keepPhoto(ref, src);
    seededInline.add(signature);
  }
}

/** Trabajador: deja en el celular todas las fotos de su ruta (para verlas sin señal en la calle). */
async function prefetchRoutePhotos() {
  const refs = new Set();
  Object.values(clients).forEach(client => {
    const ref = !client?.photoData && photoRefOf(client);
    if (ref && !photoMemory.has(ref)) refs.add(ref);
  });
  for (const ref of refs) {
    if (!syncActive() || !navigator.onLine || syncDownloading()) return;
    await loadPhoto(ref);
  }
}

const pause = ms => new Promise(resolve => window.setTimeout(resolve, ms));

/**
 * Administrador: pasa las fotos que siguen dentro de las fichas a la tabla (primero sube la foto
 * y luego cambia las fichas que la usan). Va de a una foto y se detiene sin señal; lo que falte
 * sigue la próxima vez. Las fichas cambiadas se guardan de a MIGRATION_BATCH fotos: cada guardado
 * compara todas las fichas (miles en el admin) y hacerlo por cada foto ponía lento el equipo.
 */
const MIGRATION_BATCH = 20;
let migrationRetryAt = 0;

async function migrateInlinePhotos() {
  if (Date.now() < migrationRetryAt) return;
  const groups = new Map();
  Object.entries(clients).forEach(([id, client]) => {
    const src = client?.photoData;
    if (typeof src !== 'string' || !src.startsWith('data:image/')) return;
    if (!groups.has(src)) groups.set(src, { ids: [], routeId: client.route || null });
    groups.get(src).ids.push(id);
  });
  let unsaved = 0;
  try {
    for (const [src, group] of groups) {
      if (syncRole() !== 'admin' || !navigator.onLine || syncDownloading()) return;
      const ref = await photoRefFor(src);
      if (!ref) continue;
      await keepPhoto(ref, src);
      let uploaded = false;
      try { uploaded = await uploadPhoto(ref, group.routeId); } catch { uploaded = false; }
      if (!uploaded) { migrationRetryAt = Date.now() + PHOTO_RETRY_MS; return; }
      group.ids.forEach(id => {
        const client = clients[id];
        if (!client || client.photoData !== src) return;
        client.photo = ref;
        delete client.photoData;
        unsaved += 1;
      });
      if (unsaved >= MIGRATION_BATCH) { persistBusinessData(); unsaved = 0; }
      await pause(150);
    }
  } finally {
    if (unsaved) persistBusinessData();
  }
}

let backgroundTimer = null;
let backgroundRunning = false;

function scheduleBackground(delay = 2500) {
  window.clearTimeout(backgroundTimer);
  backgroundTimer = window.setTimeout(runBackground, delay);
}

async function runBackground() {
  if (backgroundRunning || !backendEnabled() || !syncActive()) return;
  backgroundRunning = true;
  try {
    captureInlinePhotos();
    await seedInlinePhotos();
    if (!navigator.onLine || syncDownloading()) return;
    await uploadPendingPhotos();
    if (syncRole() === 'admin') await migrateInlinePhotos();
    else if (syncRole() === 'worker') await prefetchRoutePhotos();
  } catch (error) {
    console.warn('Fotos en segundo plano', error);
  } finally {
    backgroundRunning = false;
  }
}

export function mount() {
  // Cada cambio del estado de sincronización (entró, terminó de descargar, volvió la señal).
  window.addEventListener('edgecredit-sync', () => {
    // Al entrar se avisa antes de conectar: las fotos de la copia del celular se toman ya.
    if (backendEnabled() && syncActive()) captureInlinePhotos();
    scheduleBackground();
  });
  window.addEventListener('online', () => {
    photoRetry.clear();
    [...photoWaiters.keys()].forEach(ref => loadPhoto(ref));
    photoUploadRetryAt = 0;
    migrationRetryAt = 0;
    scheduleBackground(800);
  });
}
