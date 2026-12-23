/**
 * core/sync · Sincronización con el servidor (Supabase) para trabajar en equipo.
 *
 * - Al iniciar sesión (o al restaurarla al abrir la app) descarga lo que el usuario puede
 *   ver: el admin todo; el trabajador solo su ruta (lo filtra la base de datos con RLS).
 *   Guarda un cursor con la hora del servidor (`server_now()`).
 * - Cada vez que la app guarda (persistBusinessData) compara cada registro con la última
 *   versión enviada y sube solo lo que cambió (clientes, rutas, estado de la ruta,
 *   solicitudes, personal y ajustes).
 * - Los cambios de otros usuarios llegan en tiempo real (vía principal) y se repinta la
 *   pantalla. Si el canal se cae se reconecta con espera progresiva.
 * - Respaldo incremental cada 60–90 s con la pestaña visible: solo las filas con
 *   `updated_at` posterior al cursor (menos 2 minutos de margen para transacciones lentas)
 *   y los borrados de `deleted_rows`.
 * - Verificación completa liviana (reconcileWithServer): se pide solo la clave y la fecha de cambio de
 *   cada fila, se compara con la copia de este equipo y se bajan completas solo las filas que
 *   faltan o cambiaron. Se hace al conectarse (abrir la app, entrar, volver la señal), tras una
 *   caída del tiempo real, al volver a la pestaña tras más de 10 minutos y cada 15 minutos.
 *   La descarga completa de todo queda para el primer ingreso en un equipo sin copia.
 * - Cada descarga es de UNA sesión: si se cierra sesión (o entra otro usuario) mientras llega,
 *   se descarta.
 * - Nunca se pisa un registro con cambios locales sin enviar: se conserva el local y se envía.
 * - Sin internet, los cambios quedan en una cola (también guardada en el navegador) que se
 *   escribe al instante, así no se pierden si cierran la app; se envían al volver la conexión.
 * - Copia local por usuario (core/offline-store): los datos y lo que se sabe del servidor se
 *   guardan en el celular. Al abrir la app se usa esa copia al instante (también sin señal) y,
 *   con conexión, se verifica contra el servidor (reconcileWithServer). Cerrar sesión no la borra.
 */

import { backend, backendErrorMessage } from './backend.js';
import { offlineDelete, offlineGet, offlinePut, offlineSaved, requestPersistentOfflineStorage } from './offline-store.js';
import { state } from './state.js';
import { clients, emptyRoute, pendingRequests, personnel, requestedDeletes, routeDirectory, routeSettlements, security, shared, onPersist } from './store.js';
import { isWithinSchedule } from '../domain/access-schedule.js';
import { routeKey } from '../shared/format.js';
import { showToast } from '../ui/toast.js';

const TABLE_KEYS = { clients: 'id', routes: 'id', route_state: 'route_id', pending_requests: 'id', profiles: 'user_id', app_settings: 'key' };
const DELETABLE = ['clients', 'pending_requests', 'routes', 'route_state'];
const PENDING_DELETE = '__pending-delete__';

const OVERLAP_MS = 2 * 60 * 1000;          // margen del cursor (transacciones lentas)
const POLL_MIN_MS = 60 * 1000;             // incremental cada 60–90 s
const POLL_JITTER_MS = 30 * 1000;
const FULL_SYNC_EVERY_MS = 15 * 60 * 1000; // verificación completa de seguro (liviana: reconcileWithServer)
const HIDDEN_FULL_SYNC_MS = 10 * 60 * 1000;
const FULL_SYNC_DEBOUNCE_MS = 5000;        // evita dos verificaciones completas seguidas
const RECONNECT_MAX_MS = 60 * 1000;
const MANIFEST_PAGE = 1000;                // claves + fecha por consulta (tope de PostgREST)
const KEYS_PER_REQUEST = 60;               // filas pedidas por clave en una consulta (largo de la dirección)
const BY_KEY_LIMIT = 300;                  // más filas que esto por bajar: se pide la tabla completa

let syncSession = null;      // { userId, role, routeId, routeName }
let lastSynced = new Map();  // `${tabla}:${clave}` → JSON enviado/recibido
let versions = new Map();    // `${tabla}:${clave}` → updated_at del servidor de esa versión (envío condicionado)
let loaded = false;          // ¿ya hubo una descarga completa en esta sesión?
let cursor = null;           // hora del servidor (ISO) de la última descarga
let lastFullSync = 0;
let verifiedAt = 0;          // última vez que la copia de este equipo quedó verificada completa con el servidor
/*
 * Descarga (completa o incremental) en curso: { session }. Es de UNA sesión: al cerrar sesión se
 * suelta, y lo que llegue tarde de la sesión anterior se descarta (abajo, `syncSession !== session`).
 * Antes era un sí/no global: con el celular compartido entre dos cuentas, la descarga de una que
 * llegaba después de cambiar de usuario se aplicaba a la otra (Cúcuta quedó sin sus clientes y con
 * los de Tivasosa) y además impedía que la sesión nueva se conectara.
 */
let syncing = null;
const activeDownloads = new Set(); // descargas/verificaciones de esta sesión en curso (indicador y «Salir»)
let flashUntil = 0;                // «Datos al día» visible unos segundos al terminar una descarga
let stopping = null;               // sesión que se está cerrando: no se inician envíos nuevos
let flushTimer = null;
let flushing = null;         // promesa del envío en curso
let pollTimer = null;
let hiddenSince = 0;
let channel = null;
let channelGen = 0;
let realtime = 'off';        // 'off' | 'connecting' | 'live' | 'down'
let realtimeFailed = false;
let reconnectAttempt = 0;
let reconnectTimer = null;
let renderHook = () => {};
let accessHook = () => {};
let lastErrorToast = 0;
let online = false;          // ¿conectado y verificado con el servidor en esta sesión?
let connecting = null;       // promesa de la conexión en curso
let authMissing = false;     // con señal pero sin sesión del servidor (ingresó sin señal)
let authHook = async () => true;
let snapshotTimer = null;

/*
 * Envíos marcados (supabase/sincronizacion.sql). Con señal mala el servidor puede guardar un
 * cambio y la respuesta no llegar: el celular cree que falló, y al combinar con la versión del
 * servidor contaba su propio cambio dos veces (p. ej. un préstamo sumado dos veces en
 * «Préstamos»). Cada envío lleva una marca y el servidor guarda las últimas: al ver su marca en
 * una fila recibida, el celular sabe que ese envío sí quedó y combina a partir de lo que envió.
 */
const sentWrites = new Map(); // `${tabla}:${clave}` → [{ token, sent (JSON enviado), done }] (del más viejo al más nuevo)
const deviceTag = Math.random().toString(36).slice(2, 7);
let writeSeq = 0;
let tokensOff = false;        // servidor sin la columna write_token: se envía sin marca
const newToken = () => `${deviceTag}${(++writeSeq).toString(36)}`;
const missingTokenColumn = error => error?.code === 'PGRST204' || /write_token/.test(String(error?.message || ''));

/** Una fila del servidor dice si un envío marcado de este celular quedó guardado. */
function settleSentWrite(table, key, serverRow) {
  const id = rowId(table, key);
  const list = sentWrites.get(id);
  if (!list?.length || !serverRow) return;
  const marks = Array.isArray(serverRow.write_tokens) ? serverRow.write_tokens : [];
  // El envío más nuevo que sí quedó: lo «conocido del servidor» pasa a ser lo que se envió en él.
  let landed = -1;
  list.forEach((write, index) => { if (marks.includes(write.token)) landed = index; });
  if (landed >= 0) lastSynced.set(id, list[landed].sent);
  // Quedan solo los envíos posteriores que aún pueden llegar (los terminados que no quedaron, fuera).
  const rest = list.slice(landed + 1).filter(write => !write.done);
  if (rest.length) sentWrites.set(id, rest); else sentWrites.delete(id);
  saveSentWrites();
}

// Se guardan en el celular: si la app se cierra con un envío en camino, al abrir se sigue sabiendo.
const sentKey = () => `edgecredit-sent-${syncSession?.userId}`;
function saveSentWrites() {
  if (!syncSession) return;
  try {
    if (sentWrites.size) localStorage.setItem(sentKey(), JSON.stringify([...sentWrites]));
    else localStorage.removeItem(sentKey());
  } catch { /* opcional */ }
}
function loadSentWrites() {
  sentWrites.clear();
  try {
    // De una sesión anterior: esos envíos ya terminaron (llegaran o no).
    JSON.parse(localStorage.getItem(sentKey()) || '[]').forEach(([id, list]) => sentWrites.set(id, list.map(write => ({ ...write, done: true }))));
  } catch { /* opcional */ }
}

function addSentWrite(id, write) {
  const list = sentWrites.get(id) || [];
  list.push(write);
  sentWrites.set(id, list.slice(-6)); // el servidor guarda las 6 últimas marcas
  saveSentWrites();
}

function dropSentWrite(id, token, all = false) {
  const list = sentWrites.get(id);
  if (!list) return;
  const rest = all ? [] : list.filter(write => write.token !== token);
  if (rest.length) sentWrites.set(id, rest); else sentWrites.delete(id);
  saveSentWrites();
}

const SNAPSHOT_VERSION = 1;

/** La app registra aquí cómo repintar tras cambios remotos (app.js). */
export function setRenderHook(fn) { renderHook = fn; }
/** Se llama cuando cambia el perfil propio (p. ej. el admin desactivó el acceso). */
export function setAccessHook(fn) { accessHook = fn; }
/**
 * Antes de conectarse con el servidor (sobre todo tras entrar sin señal) la sesión revisa que
 * haya una sesión válida del servidor. Devuelve true si la hay; lanza error si no hay red.
 */
export function setAuthHook(fn) { authHook = fn; }
/** ¿Ya está conectado con el servidor (o trabajando con la copia local)? */
export function syncOnline() { return online; }
export function syncActive() { return Boolean(syncSession); }
/** Rol de la sesión sincronizada ('admin' | 'worker'), o null sin servidor. */
export function syncRole() { return syncSession?.role || null; }
/** ¿Se está descargando o verificando la información con el servidor? (el botón «Salir» espera) */
export function syncDownloading() { return Boolean(syncSession) && activeDownloads.size > 0; }

function beginSync() {
  if (syncing) return null;
  syncing = { session: syncSession };
  return syncing;
}
function endSync(token) { if (token && syncing === token) syncing = null; }

/** Marca una descarga de la sesión actual en curso; devuelve la función que la da por terminada. */
function trackDownload() {
  const token = {};
  activeDownloads.add(token);
  updateSyncBadge();
  return () => {
    if (!activeDownloads.delete(token)) return; // de una sesión ya cerrada
    if (!activeDownloads.size && online) flashUntil = Date.now() + 4000;
    updateSyncBadge();
    if (flashUntil) window.setTimeout(updateSyncBadge, 4100);
  };
}

const stable = value => JSON.stringify(value ?? null);
/**
 * JSON con las claves ordenadas: el servidor (jsonb) devuelve las claves en otro orden, así que
 * para saber si una fila recibida es el eco de lo propio se compara en esta forma.
 */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(item => (item === undefined ? 'null' : canonical(item))).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** ¿La fila recibida tiene exactamente lo que ya se envió o recibió de ese registro? */
function sameAsKnown(id, normalized) {
  const known = lastSynced.get(id);
  if (!known) return false;
  if (known === stable(normalized)) return true;
  try { return canonical(JSON.parse(known)) === canonical(normalized); } catch { return false; }
}
const outboxKey = () => `edgecredit-outbox-${syncSession?.userId}`;
const rowId = (table, key) => `${table}:${key}`;

// ── Del estado de la app a filas de la base de datos ──

function pickKeys(map, routeId) {
  return Object.fromEntries(Object.entries(map || {}).filter(([key]) => key === routeId || key.startsWith(`${routeId}:`)));
}

function workerIdsForRoute(routeId) {
  return personnel.filter(worker => routeKey(worker.route) === routeId).map(worker => worker.id);
}

/**
 * Estado de cada ruta tal como llegó del servidor (lo usa el admin). La ruta del día, el orden
 * de la biblioteca, la base de trabajo y la ubicación los maneja el CELULAR DEL TRABAJADOR: el
 * admin los envía tal como los conoce del servidor y nunca con su copia, que puede estar
 * desactualizada. Antes, un equipo del admin con una copia vieja podía reemplazar la ruta que el
 * trabajador acababa de armar (Atalaya semanal, al renovar unas cartulinas).
 */
let serverRouteState = new Map();
const WORKER_OWNED_KEYS = ['dailyRouteOrder', 'dailyRouteDate', 'clientLibraryOrder', 'workBases', 'workerLocations'];

function routeStateData(routeId) {
  const ids = workerIdsForRoute(routeId);
  if (syncSession?.role === 'worker' && state.activeWorker?.id && !ids.includes(state.activeWorker.id)) ids.push(state.activeWorker.id);
  if (syncSession?.role === 'admin') {
    const known = serverRouteState.get(routeId) || {};
    const own = ownRouteStateData(routeId, ids);
    WORKER_OWNED_KEYS.forEach(key => { own[key] = known[key] ?? (key === 'dailyRouteDate' ? '' : Array.isArray(own[key]) ? [] : {}); });
    return own;
  }
  return ownRouteStateData(routeId, ids);
}

function ownRouteStateData(routeId, ids) {
  return {
    dailyRouteOrder: state.dailyRouteOrder[routeId] || [],
    dailyRouteDate: state.dailyRouteDates[routeId] || '',
    clientLibraryOrder: state.clientLibraryOrder[routeId] || [],
    collectedRouteClients: pickKeys(state.collectedRouteClients, routeId),
    routeVisitOutcomes: pickKeys(state.routeVisitOutcomes, routeId),
    workBases: Object.fromEntries(ids.filter(id => shared.workBases[id]).map(id => [id, shared.workBases[id]])),
    workerLocations: Object.fromEntries(ids.filter(id => shared.workerLocations[id]).map(id => [id, shared.workerLocations[id]])),
  };
}

function visibleRouteIds() {
  return syncSession?.role === 'admin' ? Object.keys(routeSettlements) : [syncSession?.routeId].filter(Boolean);
}

function profileRow(worker) {
  const { id, username, passwordHash, totpSecret, recoveryHashes, totpLastStep, enrolledAt, email, ...data } = worker;
  return { user_id: id, route_id: routeKey(worker.route), access_enabled: worker.accessEnabled !== false, data };
}

/** Lista de cobros (id y nombre) que el admin publica para los trabajadores (traspasos de base). */
const routeDirectoryData = () => ({
  routes: Object.entries(routeSettlements).map(([id, route]) => ({ id, name: route?.name || id })).sort((a, b) => a.name.localeCompare(b.name, 'es')),
});

const settingsRows = () => [
  { key: 'worker_access', data: security.workerAccess },
  { key: 'session', data: security.session },
  { key: 'route_directory', data: routeDirectoryData() },
];

/** Filas actuales por tabla, según lo que este usuario puede escribir. */
function collectRows() {
  const routes = visibleRouteIds();
  const rows = {
    clients: Object.entries(clients).filter(([, client]) => client && routes.includes(client.route)).map(([id, client]) => ({ id, route_id: client.route, data: client })),
    routes: routes.filter(id => routeSettlements[id]).map(id => ({ id, data: routeSettlements[id] })),
    route_state: routes.map(id => ({ route_id: id, data: routeStateData(id) })),
    pending_requests: pendingRequests.filter(request => request?.id && (syncSession?.role === 'admin' || request.routeId === syncSession?.routeId)).map(request => ({ id: request.id, route_id: request.routeId || null, data: request })),
  };
  if (syncSession?.role === 'admin') {
    rows.profiles = personnel.filter(worker => worker.id && !String(worker.id).startsWith('worker-')).map(profileRow);
    rows.app_settings = settingsRows();
  }
  return rows;
}

/** Fila local actual de una clave (o null si no existe o este usuario no la escribe). */
function localRow(table, key) {
  const routes = visibleRouteIds();
  const admin = syncSession?.role === 'admin';
  if (table === 'clients') { const client = clients[key]; return client && routes.includes(client.route) ? { id: key, route_id: client.route, data: client } : null; }
  if (table === 'routes') return routes.includes(key) && routeSettlements[key] ? { id: key, data: routeSettlements[key] } : null;
  if (table === 'route_state') return routes.includes(key) ? { route_id: key, data: routeStateData(key) } : null;
  if (table === 'pending_requests') {
    const request = pendingRequests.find(item => item?.id === key);
    return request && (admin || request.routeId === syncSession?.routeId) ? { id: request.id, route_id: request.routeId || null, data: request } : null;
  }
  if (!admin) return null;
  if (table === 'profiles') { const worker = personnel.find(item => item.id === key && !String(item.id).startsWith('worker-')); return worker ? profileRow(worker) : null; }
  if (table === 'app_settings') return settingsRows().find(row => row.key === key) || null;
  return null;
}

/** ¿Este registro tiene cambios guardados aquí que aún no llegan al servidor? */
function hasUnsentChanges(table, key) {
  const local = localRow(table, key);
  return Boolean(local) && lastSynced.get(rowId(table, key)) !== stable(local);
}

// ── Envío de cambios ──

function readOutbox() {
  try { return JSON.parse(localStorage.getItem(outboxKey()) || '[]'); } catch { return []; }
}

/** Hora de la última escritura de la cola (para saber si es más nueva que la copia local). */
function readOutboxAt() {
  try { return Number(localStorage.getItem(`${outboxKey()}-at`)) || 0; } catch { return 0; }
}

function writeOutbox(items) {
  try {
    localStorage.setItem(outboxKey(), JSON.stringify(items));
    localStorage.setItem(`${outboxKey()}-at`, String(Date.now()));
  } catch { /* opcional */ }
  saveSnapshotSoon();
}

/** Cambios locales pendientes (lo que difiere de la última versión enviada/recibida). */
function pendingItems() {
  const pending = [];
  Object.entries(collectRows()).forEach(([table, list]) => {
    const keyName = TABLE_KEYS[table];
    const present = new Set();
    list.forEach(row => {
      const id = rowId(table, row[keyName]);
      present.add(id);
      if (lastSynced.get(id) !== stable(row)) pending.push({ table, op: 'upsert', row, id, base: lastSynced.get(id) || null });
    });
    // Borrados: solo el admin, y solo lo que se pidió borrar a propósito (eliminar un cliente,
    // quitar un cobro sin uso) o un borrado que quedó pendiente en la cola. Antes se borraba en el
    // servidor todo lo que faltara en este equipo: un equipo con datos incompletos llegó a borrar
    // clientes y el estado de casi todas las rutas.
    if (syncSession.role === 'admin' && DELETABLE.includes(table)) {
      [...lastSynced.keys()].filter(id => id.startsWith(`${table}:`) && !present.has(id) && deleteAllowed(table, id))
        .forEach(id => pending.push({ table, op: 'delete', key: id.slice(table.length + 1), id }));
    }
  });
  return pending;
}

/** ¿Este borrado se pidió a propósito? (route_state se borra junto con su cobro). */
function deleteAllowed(table, id) {
  if (lastSynced.get(id) === PENDING_DELETE) return true;
  const key = id.slice(table.length + 1);
  if (table === 'route_state') return requestedDeletes.has(`routes:${key}`);
  return requestedDeletes.has(id);
}

function scheduleFlush(delay = 400) {
  if (!syncSession) return;
  window.clearTimeout(flushTimer);
  flushTimer = window.setTimeout(flush, delay);
}

/** Cerrando sesión: lo pendiente queda en la cola de este usuario, pero no se inicia otro envío. */
const closing = () => Boolean(stopping) && stopping === syncSession;

/** Envía ya (al ocultar o cerrar la app): la cola queda escrita antes de cualquier espera. */
function flushNow() {
  if (!syncSession) return;
  window.clearTimeout(flushTimer);
  flush();
}

function flush() {
  // Antes de la primera descarga no hay con qué comparar: lo pendiente sigue en la cola.
  if (!syncSession || !loaded) return Promise.resolve();
  if (closing()) { writeOutbox(pendingItems()); return flushing || Promise.resolve(); }
  if (flushing || syncing) {
    // Ya hay un envío o una descarga: la cola se guarda igual y se reintenta enseguida.
    writeOutbox(pendingItems());
    scheduleFlush(500);
    return flushing || Promise.resolve();
  }
  // Paso síncrono: la cola queda guardada aunque la app se cierre en este instante.
  const pending = pendingItems();
  writeOutbox(pending);
  // Sin conexión con el servidor: queda en la cola (y en la copia local) hasta conectarse.
  if (!pending.length || !navigator.onLine || !online) { updateSyncBadge(); return Promise.resolve(); }
  flushing = sendPending(pending).finally(() => { flushing = null; updateSyncBadge(); });
  return flushing;
}

/**
 * Copia fija de lo que se envía. Las filas pendientes apuntan a los objetos vivos de la app: si el
 * trabajador seguía trabajando mientras el envío esperaba la respuesta (señal lenta), al terminar
 * se anotaba como «ya en el servidor» la versión NUEVA aunque se había enviado la vieja, y ese
 * cambio no se enviaba nunca (así se perdió un préstamo renovado justo después del abono final).
 */
function frozen(item) {
  return item.row ? { ...item, row: JSON.parse(JSON.stringify(item.row)) } : item;
}

async function sendPending(pending) {
  pending = pending.map(frozen);
  const session = syncSession;
  try {
    const db = await backend();
    const failed = [];
    // El trabajador solo CREA solicitudes; aprobarlas o rechazarlas (modificarlas) es del admin y
    // el servidor se lo impide. Si su equipo guardó una copia vieja de una solicitud que ya existe,
    // reenviarla fallaba siempre y arrastraba a las nuevas del mismo envío: se envían sin
    // reemplazar las que ya están (ON CONFLICT DO NOTHING) y luego llega la versión del servidor.
    const insertOnly = table => table === 'pending_requests' && syncSession?.role !== 'admin';
    const send = (table, items) => (table === 'profiles'
      ? Promise.all(items.map(item => db.from('profiles').update({ route_id: item.row.route_id, access_enabled: item.row.access_enabled, data: item.row.data }).eq('user_id', item.row.user_id)))
        .then(results => ({ error: results.find(result => result.error)?.error || null }))
      // `updated_at` lo pone el servidor (trigger): no se envía la hora del dispositivo.
      : db.from(table).upsert(items.map(item => item.row), { onConflict: TABLE_KEYS[table], ignoreDuplicates: insertOnly(table) }));
    for (const table of Object.keys(TABLE_KEYS)) {
      const upserts = pending.filter(item => item.table === table && item.op === 'upsert');
      if (MERGEABLE.includes(table)) {
        // Rutas, clientes y estado de ruta: se guardan solo si nadie los cambió desde la versión
        // que conoce este equipo (si no, se combinan y se reintenta). Antes el último en guardar
        // reemplazaba el registro completo y borraba lo del otro equipo.
        failed.push(...(await saveMergeable(db, table, upserts)));
      }
      for (let i = 0; i < upserts.length && !MERGEABLE.includes(table); i += 50) {
        const chunk = upserts.slice(i, i + 50);
        const { error } = await send(table, chunk);
        if (!error) { chunk.forEach(item => lastSynced.set(item.id, stable(item.row))); continue; }
        reportError(error);
        if (chunk.length === 1) { failed.push(...chunk); continue; }
        // Un registro que el servidor rechaza no debe frenar a los demás: se reintenta uno por uno.
        for (const item of chunk) {
          const single = await send(table, [item]);
          if (single.error) failed.push(item);
          else lastSynced.set(item.id, stable(item.row));
        }
      }
      const deletes = pending.filter(item => item.table === table && item.op === 'delete');
      if (deletes.length) {
        const { error } = await db.from(table).delete().in(TABLE_KEYS[table], deletes.map(item => item.key));
        if (error) { failed.push(...deletes); reportError(error); }
        else deletes.forEach(item => { lastSynced.delete(item.id); if (item.table !== 'routes') requestedDeletes.delete(item.id); });
      }
    }
    // Lo que cambió mientras se enviaba también queda en la cola. (Si la sesión cambió no se toca
    // la cola de la sesión nueva: stopSync espera este envío, así que no debería pasar.)
    if (syncSession !== session) return;
    writeOutbox(pendingItems());
    if (failed.length) scheduleFlush(15000);
    else if (readOutbox().length) scheduleFlush(300);
  } catch (error) {
    reportError(error);
    scheduleFlush(15000);
  }
}

const CAS_RETRIES = 4;
const CAS_PARALLEL = 6;

/** Guarda un registro existente si sigue en la versión conocida; si no, combina y reintenta. */
async function saveOne(db, table, item) {
  const keyName = TABLE_KEYS[table];
  const key = item.row[keyName];
  let row = item.row;
  for (let attempt = 0; attempt < CAS_RETRIES; attempt += 1) {
    const known = versions.get(item.id);
    const { [keyName]: _key, ...fields } = row;
    const token = tokensOff ? null : newToken();
    // Se anota ANTES de enviar: el eco del tiempo real puede llegar antes que la respuesta.
    const write = token ? { token, sent: stable(row), done: false } : null;
    if (write) addSentWrite(item.id, write);
    const marked = token ? { ...fields, write_token: token } : fields;
    const result = known
      ? await db.from(table).update(marked).eq(keyName, key).eq('updated_at', known).select(`${keyName},updated_at`)
      : await db.from(table).upsert([token ? { ...row, write_token: token } : row], { onConflict: keyName, ignoreDuplicates: true }).select(`${keyName},updated_at`);
    if (result.error) {
      if (token && missingTokenColumn(result.error)) { tokensOff = true; dropSentWrite(item.id, token); attempt -= 1; continue; }
      // Sin respuesta: no se sabe si el servidor lo guardó (se resuelve con la próxima fila que llegue).
      if (write) { write.done = true; saveSentWrites(); }
      reportError(result.error);
      return false;
    }
    const saved = (result.data || [])[0];
    if (saved) {
      // Guardado sobre la versión conocida: lo pendiente de envíos anteriores ya no aplica.
      dropSentWrite(item.id, token, true);
      lastSynced.set(item.id, stable(row));
      versions.set(item.id, String(saved.updated_at));
      return true;
    }
    if (token) dropSentWrite(item.id, token); // este no se guardó (versión vieja); los anteriores sin respuesta siguen
    // Otro equipo lo cambió (o lo creó) primero: se trae su versión, se combina con lo de aquí y se reintenta.
    const current = await db.from(table).select('*').eq(keyName, key).maybeSingle();
    if (current.error) { reportError(current.error); return false; }
    if (!current.data) { versions.delete(item.id); continue; } // lo borraron: se vuelve a crear
    settleSentWrite(table, key, current.data);
    mergeIntoLocal(table, key, current.data);
    if (table === 'clients') pendingChanges.clients.add(key); else pendingChanges.full = true;
    queueRender();
    const fresh = localRow(table, key);
    if (!fresh) return true;
    row = JSON.parse(JSON.stringify(fresh)); // copia fija: lo que se anota es lo que se envió
    if (lastSynced.get(item.id) === stable(row)) return true; // la combinación quedó igual al servidor
  }
  return false;
}

/** Envío condicionado de un grupo: los nuevos en lotes; los existentes uno por uno (en paralelo). */
async function saveMergeable(db, table, items) {
  const failed = [];
  const keyName = TABLE_KEYS[table];
  const fresh = items.filter(item => !versions.has(item.id));
  const known = items.filter(item => versions.has(item.id));
  for (let i = 0; i < fresh.length; i += 50) {
    const chunk = fresh.slice(i, i + 50);
    const { data, error } = await db.from(table).upsert(chunk.map(item => item.row), { onConflict: keyName, ignoreDuplicates: true }).select(`${keyName},updated_at`);
    if (error) { known.push(...chunk); continue; } // se intentan uno por uno
    const inserted = new Map((data || []).map(row => [String(row[keyName]), row]));
    chunk.forEach(item => {
      const row = inserted.get(String(item.row[keyName]));
      if (row) { lastSynced.set(item.id, stable(item.row)); versions.set(item.id, String(row.updated_at)); }
      else known.push(item); // ya existía en el servidor: se combina
    });
  }
  for (let i = 0; i < known.length; i += CAS_PARALLEL) {
    const group = known.slice(i, i + CAS_PARALLEL);
    const results = await Promise.all(group.map(item => saveOne(db, table, item).catch(() => false)));
    results.forEach((ok, index) => { if (!ok) failed.push(group[index]); });
  }
  return failed;
}

function reportError(error) {
  if (Date.now() - lastErrorToast < 20000) return;
  lastErrorToast = Date.now();
  showToast(`Cambios pendientes de enviar: ${backendErrorMessage(error)}`);
}

const HOUR = new Intl.DateTimeFormat('es-CO', { hour: 'numeric', minute: '2-digit' });

/**
 * Indicador de arriba. «Descargando…» mientras se baja o verifica la información con el servidor
 * (el botón «Salir» espera); «Datos al día» cuando la copia de este equipo quedó verificada
 * completa. En celular solo se ve el punto, salvo al descargar y unos segundos al terminar.
 */
function updateSyncBadge() {
  const pending = syncSession ? readOutbox().length : 0;
  const downloadingNow = syncDownloading() && navigator.onLine;
  const noSignal = !navigator.onLine;
  // Con señal pero sin conectar (el servidor no respondió): se reintenta en el siguiente ciclo.
  const retrying = !noSignal && syncSession && !online && !authMissing && !downloadingNow;
  const reconnecting = !noSignal && realtime === 'down';
  const status = authMissing && !online ? 'offline'
    : downloadingNow ? 'downloading'
      : noSignal ? 'offline'
        : retrying ? 'retrying'
          : pending ? 'pending' : reconnecting ? 'reconnecting' : 'ok';
  const changes = `${pending} cambio${pending === 1 ? '' : 's'}`;
  const verified = verifiedAt ? ` (verificada a las ${HOUR.format(new Date(verifiedAt))})` : '';
  const titles = {
    offline: authMissing && !online
      ? `Vuelve a ingresar tu contraseña para enviar ${pending ? `${changes} pendientes` : 'y recibir cambios'} (toca aquí)`
      : `Sin señal: trabajas con la copia guardada en este celular${pending ? `. ${changes} por subir al volver la señal` : ''}`,
    downloading: 'Descargando y verificando la información del cobro con el servidor. Espera a que termine antes de salir.',
    retrying: `No se pudo verificar la información con el servidor: se reintenta en un minuto. Mientras tanto trabajas con la copia de este celular${pending ? `. ${changes} por subir` : ''}`,
    pending: `${changes} por enviar al servidor`,
    reconnecting: `Tiempo real desconectado: reconectando. Mientras tanto los datos se actualizan cada minuto${verified}`,
    ok: `Información del cobro completa y al día con el servidor${verified}${realtime === 'live' ? ' · tiempo real activo' : ''}`,
  };
  const labels = {
    offline: authMissing && !online ? 'Ingresa para enviar' : pending ? `Sin señal · ${pending} por subir` : 'Sin señal',
    downloading: 'Descargando…', retrying: 'Reintentando…', pending: 'Enviando…', reconnecting: 'Reconectando…', ok: 'Datos al día',
  };
  const flash = status === 'ok' && Date.now() < flashUntil;
  document.querySelectorAll('.sync-status').forEach(badge => {
    badge.hidden = !syncSession;
    badge.dataset.state = status;
    badge.dataset.flash = flash ? 'true' : 'false';
    badge.dataset.needsAuth = authMissing && !online ? 'true' : 'false';
    badge.title = titles[status];
    badge.setAttribute('aria-label', titles[status]);
    badge.querySelector('span').textContent = labels[status];
  });
  // El botón «Salir» (auth/session) espera a que termine la descarga.
  window.dispatchEvent(new Event('edgecredit-sync'));
}

// ── Recepción de datos ──

function replaceObject(target, source) {
  Object.keys(target).forEach(key => delete target[key]);
  Object.assign(target, source);
}

function applyRouteState(routeId, data = {}) {
  state.dailyRouteOrder[routeId] = data.dailyRouteOrder || [];
  if (data.dailyRouteDate) state.dailyRouteDates[routeId] = data.dailyRouteDate;
  else delete state.dailyRouteDates[routeId];
  state.clientLibraryOrder[routeId] = data.clientLibraryOrder || [];
  Object.keys(state.collectedRouteClients).filter(key => key === routeId || key.startsWith(`${routeId}:`)).forEach(key => delete state.collectedRouteClients[key]);
  Object.assign(state.collectedRouteClients, data.collectedRouteClients || {});
  Object.keys(state.routeVisitOutcomes).filter(key => key === routeId || key.startsWith(`${routeId}:`)).forEach(key => delete state.routeVisitOutcomes[key]);
  Object.assign(state.routeVisitOutcomes, data.routeVisitOutcomes || {});
  Object.assign(shared.workBases, data.workBases || {});
  Object.assign(shared.workerLocations, data.workerLocations || {});
}

function profileToWorker(profile) {
  return { ...(profile.data || {}), id: profile.user_id, username: profile.username, email: profile.email, accessEnabled: profile.access_enabled !== false };
}

/** Forma de una fila tal como la envía esta app (para comparar con lo recibido). */
function normalizeRow(table, row) {
  if (table === 'profiles') return { user_id: row.user_id, route_id: row.route_id, access_enabled: row.access_enabled !== false, data: row.data };
  if (table === 'app_settings') return { key: row.key, data: row.data };
  if (table === 'routes') return { id: row.id, data: row.data };
  if (table === 'route_state') return { route_id: row.route_id, data: row.data };
  return { id: row.id, route_id: row.route_id, data: row.data };
}

/** Aplica una fila recibida del servidor al estado de la app. */
function applyRow(table, row, removed = false) {
  const keyName = TABLE_KEYS[table];
  const id = rowId(table, row[keyName]);
  if (!removed && row.updated_at) versions.set(id, String(row.updated_at));
  if (removed) {
    lastSynced.delete(id);
    versions.delete(id);
    if (table === 'clients') delete clients[row.id];
    if (table === 'pending_requests') { const index = pendingRequests.findIndex(item => item.id === row.id); if (index >= 0) pendingRequests.splice(index, 1); }
    if (table === 'routes' && syncSession?.role === 'admin') delete routeSettlements[row.id];
    // Trabajador borrado (o que dejó de serlo) en el servidor: sale de la lista del admin.
    if (table === 'profiles' && syncSession?.role === 'admin') { const index = personnel.findIndex(worker => worker.id === row.user_id); if (index >= 0) personnel.splice(index, 1); }
    return;
  }
  if (table === 'clients') {
    if (clients[row.id]) replaceObject(clients[row.id], row.data); else clients[row.id] = row.data;
    lastSynced.set(id, stable({ id: row.id, route_id: row.route_id, data: clients[row.id] }));
  } else if (table === 'routes') {
    if (routeSettlements[row.id]) replaceObject(routeSettlements[row.id], { ...emptyRoute(row.data?.name || row.id), ...row.data });
    else routeSettlements[row.id] = { ...emptyRoute(row.data?.name || row.id), ...row.data };
    lastSynced.set(id, stable({ id: row.id, data: routeSettlements[row.id] }));
  } else if (table === 'route_state') {
    serverRouteState.set(row.route_id, row.data || {});
    applyRouteState(row.route_id, row.data);
    lastSynced.set(id, stable({ route_id: row.route_id, data: routeStateData(row.route_id) }));
  } else if (table === 'pending_requests') {
    const index = pendingRequests.findIndex(item => item.id === row.id);
    if (index >= 0) pendingRequests[index] = row.data; else pendingRequests.push(row.data);
    lastSynced.set(id, stable({ id: row.id, route_id: row.route_id, data: row.data }));
  } else if (table === 'profiles') {
    if (row.user_id === syncSession?.userId && syncSession.role === 'worker') {
      const me = personnel.find(worker => worker.id === row.user_id);
      if (me) replaceObject(me, { ...profileToWorker(row), route: row.data?.route || me.route });
      accessHook(row);
      return;
    }
    if (syncSession?.role !== 'admin' || row.role !== 'worker') return;
    const worker = profileToWorker(row);
    const index = personnel.findIndex(item => item.id === row.user_id);
    if (index >= 0) replaceObject(personnel[index], worker); else personnel.push(worker);
    lastSynced.set(id, stable(profileRow(personnel.find(item => item.id === row.user_id))));
  } else if (table === 'app_settings' && row.key === 'route_directory') {
    routeDirectory.splice(0, routeDirectory.length, ...((row.data?.routes || []).filter(item => item?.id)));
    // Se recuerda la versión del servidor: si al admin le cambian los cobros, la vuelve a publicar.
    lastSynced.set(id, stable({ key: row.key, data: row.data }));
  } else if (table === 'app_settings') {
    const target = row.key === 'worker_access' ? security.workerAccess : row.key === 'session' ? security.session : null;
    if (!target) return;
    Object.assign(target, row.data || {});
    lastSynced.set(id, stable({ key: row.key, data: target }));
    if (row.key === 'session') rememberSessionSettings();
    if (row.key === 'worker_access' && syncSession?.role === 'worker') accessHook(null);
  }
}

/** El tiempo de inactividad se recuerda en el dispositivo para revisarlo antes de conectarse. */
function rememberSessionSettings() {
  try { localStorage.setItem('edgecredit-session-settings', JSON.stringify(security.session)); } catch { /* opcional */ }
}

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Montos que se acumulan (préstamos, cobro, gastos, saldo…): si cambian en los dos equipos se suman las diferencias. */
const DELTA_KEYS = new Set(['base', 'baseBank', 'loans', 'collections', 'expenses', 'otherExpenses', 'cashDelivered', 'monthlyInsurance',
  'weeklyCollections', 'weeklyCardCount', 'balance', 'paid', 'totalPaidAmount', 'insurance', 'cashIn', 'cashOut', 'transfers']);

/** Identidad de un elemento de lista (préstamos del día, abonos, cancelaciones…). */
const IDENTITY_KEYS = ['id', 'clientId', 'at', 'ts'];
function itemIdentity(item) {
  for (const key of IDENTITY_KEYS) if (item[key] !== undefined && item[key] !== null && item[key] !== '') return `${key}:${item[key]}`;
  return `json:${canonical(item)}`;
}

/**
 * Listas de registros (objetos): se juntan los agregados de los dos equipos, se respetan los
 * borrados y, si un elemento lo editó un solo equipo, queda esa edición. Listas simples
 * (orden de la ruta, textos) o con elementos repetidos: gana lo de aquí, como antes.
 */
function mergeArrays(base, local, remote) {
  const baseList = Array.isArray(base) ? base : [];
  if (![...local, ...remote, ...baseList].every(isPlainObject)) return local;
  const index = list => {
    const map = new Map();
    for (const item of list) { const key = itemIdentity(item); if (map.has(key)) return null; map.set(key, item); }
    return map;
  };
  const b = index(baseList), l = index(local), r = index(remote);
  if (!b || !l || !r) return local;
  const same = (x, y) => canonical(x) === canonical(y);
  const out = [];
  remote.forEach(item => {
    const key = itemIdentity(item);
    if (l.has(key)) {
      const mine = l.get(key);
      if (!b.has(key) || same(mine, item) || same(item, b.get(key))) out.push(mine);
      else if (same(mine, b.get(key))) out.push(item);
      // Los dos equipos editaron el mismo registro (p. ej. aquí se quitó la foto vencida y allá se
      // cambió la forma de pago): se combinan campo por campo. Antes ganaba el registro de aquí
      // completo y se perdía lo que cambió el otro equipo.
      else out.push(mergeThreeWay(b.get(key), mine, item, 1));
    }
    else if (!b.has(key) || !same(item, b.get(key))) out.push(item); // nuevo allá (o borrado aquí pero editado allá)
  });
  local.forEach((item, position) => {
    const key = itemIdentity(item);
    if (r.has(key)) return;
    // Agregado aquí (o borrado allá pero editado aquí): va en su misma posición.
    if (!b.has(key) || !same(item, b.get(key))) out.splice(Math.min(position, out.length), 0, item);
  });
  return out;
}

/**
 * Combinación de tres vías: `base` es la última versión que conocían los dos equipos. Lo que
 * solo cambió en el otro equipo se toma; lo que solo cambió aquí se conserva. Si los dos
 * cambiaron lo mismo: montos → se suman las dos diferencias (préstamo aquí + préstamo allá);
 * listas de registros → se juntan (mergeArrays); objetos → campo por campo hasta `depth`
 * niveles (en las rutas: el libro diario día por día); lo demás → gana lo de aquí.
 */
function mergeThreeWay(base, local, remote, depth) {
  const out = {};
  new Set([...Object.keys(base || {}), ...Object.keys(local || {}), ...Object.keys(remote || {})]).forEach(key => {
    const b = base?.[key], l = local?.[key], r = remote?.[key];
    const bs = canonical(b), ls = canonical(l), rs = canonical(r);
    let value;
    if (ls === bs) value = r;                      // aquí no cambió: lo del otro equipo
    else if (rs === bs || rs === ls) value = l;    // allá no cambió (o es lo mismo): lo de aquí
    else if (DELTA_KEYS.has(key) && typeof b === 'number' && typeof l === 'number' && typeof r === 'number') value = l + (r - b);
    else if (Array.isArray(l) && Array.isArray(r)) value = mergeArrays(b, l, r);
    else if (depth > 0 && isPlainObject(l) && isPlainObject(r)) value = mergeThreeWay(isPlainObject(b) ? b : {}, l, r, depth - 1);
    else value = l;                                // los dos cambiaron lo mismo: gana lo de aquí
    if (value !== undefined) out[key] = value;
  });
  return out;
}

const MERGEABLE = ['routes', 'clients', 'route_state'];

/** Resumen corto de un valor para el historial (las listas, solo cuántos elementos tienen). */
function mergeSummary(value) {
  if (Array.isArray(value)) return `lista de ${value.length}`;
  if (isPlainObject(value)) return `${Object.keys(value).length} datos`;
  return value ?? null;
}

/**
 * Choque real: el mismo campo cambió aquí y en otro equipo. Se anota en el historial del
 * servidor (consola del administrador) sin esperar respuesta; si falla no pasa nada.
 */
/** Montos que la app recalcula sola (el cobro sale de los abonos): no son un choque real. */
const MERGE_LOG_QUIET = new Set(['collections', 'weeklyCollections', 'weeklyCardCount', 'totalPaidAmount', 'paidPeriodIndexes']);

function logMerge(table, key, routeId, base, mine, theirs) {
  if (table === 'route_state' || !navigator.onLine || !isPlainObject(mine) || !isPlainObject(theirs)) return;
  const fields = [...new Set([...Object.keys(mine), ...Object.keys(theirs)])]
    .filter(field => !MERGE_LOG_QUIET.has(field))
    .filter(field => stable(mine[field]) !== stable(base?.[field]) && stable(theirs[field]) !== stable(base?.[field]) && stable(mine[field]) !== stable(theirs[field]));
  if (!fields.length) return;
  const changes = fields.slice(0, 20).map(field => ({ p: [field], base: mergeSummary(base?.[field]), mine: mergeSummary(mine[field]), theirs: mergeSummary(theirs[field]) }));
  backend().then(db => db.rpc('log_sync_merge', { p_table: table, p_key: String(key), p_route: routeId || null, p_changes: changes }))
    .then(result => { if (result?.error) console.warn('Historial: choque sin anotar', result.error); })
    .catch(() => {});
}

/**
 * Llega un cambio de un registro que aquí también tiene cambios sin enviar. Antes se descartaba
 * lo recibido y se subía la copia de aquí completa, borrando lo del otro equipo (p. ej. la base
 * que puso el admin o un cierre de caja). Ahora se combinan y se sube la combinación.
 * Devuelve true si combinó.
 */
function mergeIntoLocal(table, key, row) {
  if (!MERGEABLE.includes(table)) return false;
  const id = rowId(table, key);
  const local = localRow(table, key);
  let base;
  try { base = JSON.parse(lastSynced.get(id) || 'null')?.data; } catch { base = null; }
  if (!local || !isPlainObject(row.data)) return false;
  if (!isPlainObject(base)) base = {}; // sin versión común: se junta todo y en lo distinto gana lo de aquí
  const merged = mergeThreeWay(base, local.data, row.data, 2);
  logMerge(table, key, row.route_id ?? (table === 'routes' ? key : null), base, local.data, row.data);
  applyRow(table, { ...row, data: merged });
  // Lo conocido pasa a ser la versión del servidor: lo que la combinación conserva de aquí
  // queda pendiente y se envía.
  lastSynced.set(id, stable(normalizeRow(table, row)));
  return true;
}

/**
 * Regla común del tiempo real y del refresco incremental: aplica la fila salvo que sea el eco
 * de lo propio. Si aquí hay cambios del mismo registro sin enviar se combinan campo por campo
 * (mergeIntoLocal) y se envía la combinación. Devuelve true si cambió algo.
 */
function receiveRow(table, row, removed = false) {
  if (!syncSession || !row) return false;
  const key = row[TABLE_KEYS[table]];
  if (key === undefined || key === null) return false;
  if (table === 'profiles' && syncSession.role === 'worker' && row.user_id !== syncSession.userId) return false;
  const id = rowId(table, key);
  if (!removed) settleSentWrite(table, key, row);
  // Eco de lo propio (o sin cambios): no se aplica ni se repinta la pantalla.
  if (!removed && sameAsKnown(id, normalizeRow(table, row))) {
    if (row.updated_at) versions.set(id, String(row.updated_at));
    return false;
  }
  if (hasUnsentChanges(table, key)) {
    const merged = !removed && mergeIntoLocal(table, key, row);
    scheduleFlush(100);
    if (!merged) return false;
    if (table === 'clients') pendingChanges.clients.add(key);
    return true;
  }
  if (removed && !lastSynced.has(id) && !localRow(table, key)) return false;
  applyRow(table, row, removed);
  // Qué cambió, para repintar solo eso (repintar los ~1.900 clientes por cada cambio de otro
  // equipo congelaba la pantalla varios segundos).
  if (table === 'clients') { if (removed) pendingChanges.full = true; else pendingChanges.clients.add(key); }
  return true;
}

let renderTimer = null;
let pendingChanges = { full: false, clients: new Set() };
/** Repinta lo que cambió. `full`: repintar todo (descarga completa). */
function queueRender({ full = false } = {}) {
  if (full) pendingChanges.full = true;
  saveSnapshotSoon();
  window.clearTimeout(renderTimer);
  renderTimer = window.setTimeout(() => {
    const changes = pendingChanges;
    pendingChanges = { full: false, clients: new Set() };
    try { renderHook(changes); } catch (error) { console.error(error); }
  }, 150);
}

async function serverNow(db) {
  const { data, error } = await db.rpc('server_now');
  if (error || !data) throw error || new Error('Sin hora del servidor');
  return new Date(data).toISOString();
}

/**
 * El servidor (PostgREST) entrega como máximo 1.000 filas por consulta: sin paginar, el admin
 * se quedaba sin los clientes que pasaban de ese tope (p. ej. los recién ingresados). Se pide
 * por páginas ordenadas por la clave, cada una desde la última clave recibida (no «saltar las
 * primeras N»): si mientras se descargaba otro equipo creaba o borraba un cliente, con «saltar
 * N» las filas se corrían y una quedaba sin descargar.
 */
const PAGE_SIZE = 500;

async function fetchAllRows(buildQuery, key, pageSize = PAGE_SIZE) {
  const rows = [];
  let last = null;
  for (;;) {
    let query = buildQuery();
    if (last !== null) query = query.gt(key, last);
    const { data, error } = await query.order(key, { ascending: true }).limit(pageSize);
    if (error) return { data: null, error };
    rows.push(...(data || []));
    if (!data || data.length < pageSize) return { data: rows, error: null };
    last = data[data.length - 1][key];
  }
}

/** Consulta de una tabla con lo que ve esta sesión (`columns`: '*' o solo clave y fecha). */
function tableQuery(db, table, session, columns = '*') {
  let query = db.from(table).select(columns);
  // El admin trae a todos los trabajadores; el trabajador solo su propio perfil (acceso activo o no).
  if (table === 'profiles') query = session.role === 'admin' ? query.eq('role', 'worker') : query.eq('user_id', session.userId);
  return query;
}

const SYNC_TABLES = ['routes', 'route_state', 'clients', 'pending_requests', 'app_settings', 'profiles'];

function tableQueries(db, since, session) {
  return SYNC_TABLES.map(table => {
    const buildQuery = () => {
      const query = tableQuery(db, table, session);
      return since ? query.gt('updated_at', since) : query;
    };
    return fetchAllRows(buildQuery, TABLE_KEYS[table]).then(result => ({ table, ...result }));
  });
}

/**
 * Trabajador: antes de una descarga completa se revisa su perfil y el horario. Si el admin
 * le quitó el acceso o terminó el horario, el servidor ya no le muestra la ruta: en vez de
 * vaciar la pantalla se avisa a la sesión (que la cierra).
 */
async function workerMayDownload(db, session = syncSession) {
  if (session.role !== 'worker') return true;
  const [profile, settings] = await Promise.all([
    db.from('profiles').select('*').eq('user_id', session.userId).maybeSingle(),
    db.from('app_settings').select('*').eq('key', 'worker_access').maybeSingle(),
  ]);
  if (profile.error) throw profile.error;
  // Respuesta de una sesión que ya se cerró: no se avisa nada (cerraría la sesión nueva).
  if (syncSession !== session) return false;
  if (settings.data?.data) Object.assign(security.workerAccess, settings.data.data);
  const blocked = profile.data?.access_enabled === false || !isWithinSchedule(security.workerAccess);
  if (blocked) {
    if (profile.data) accessHook(profile.data);
    else accessHook(null);
  }
  return !blocked;
}

/**
 * Trabajador: su copia solo puede tener su ruta. Clientes o rutas de otra ruta en su copia son
 * restos de otra cuenta usada en el mismo celular (la descarga de una sesión que llegó tarde a la
 * siguiente): se quitan. Devuelve cuántos registros quitó.
 */
function purgeForeignRows() {
  if (syncSession?.role !== 'worker') return 0;
  const own = syncSession.routeId;
  let removed = 0;
  const forget = id => { lastSynced.delete(id); versions.delete(id); };
  Object.entries(clients).forEach(([id, client]) => {
    if (client?.route === own) return;
    delete clients[id];
    forget(rowId('clients', id));
    removed += 1;
  });
  Object.keys(routeSettlements).filter(key => key !== own).forEach(key => {
    delete routeSettlements[key];
    forget(rowId('routes', key));
    removed += 1;
  });
  // Lo que se sabía del servidor de esos registros (y de clientes que ya no están aquí) también.
  [...new Set([...lastSynced.keys(), ...versions.keys()])].forEach(id => {
    const table = id.slice(0, id.indexOf(':'));
    const key = id.slice(table.length + 1);
    if ((table === 'routes' || table === 'route_state') && key !== own) forget(id);
    else if (table === 'clients' && !clients[key]) forget(id);
  });
  return removed;
}

/**
 * Descarga completa (primer ingreso en un equipo sin copia). Conserva la cola de salida y los
 * cambios locales sin enviar: se vuelven a aplicar sobre lo descargado y se envían.
 * Devuelve false si la sesión cambió mientras se descargaba (lo descargado se descarta).
 */
async function downloadAll(session = syncSession) {
  const db = await backend();
  if (!(await workerMayDownload(db, session))) {
    if (syncSession !== session) return false;
    throw new Error('Acceso no disponible en este momento.');
  }
  if (syncSession !== session) return false;
  const [stamp, ...results] = await Promise.all([serverNow(db), ...tableQueries(db, null, session)]);
  const failure = results.find(result => result.error);
  if (failure) throw failure.error;
  // Se cerró sesión (o entró otra cuenta) mientras llegaba: no es de esta sesión, se descarta.
  if (syncSession !== session) return false;
  // Desde aquí todo es síncrono: no se cuela ningún cambio entre la foto local y la carga.
  // Copia independiente: las filas pendientes apuntan a los mismos objetos de la app, y la
  // descarga reemplaza el contenido de la ruta del trabajador (replaceObject). Sin copia, los
  // cambios hechos sin internet (p. ej. el préstamo en «Préstamos del día») se perdían aquí.
  const pending = JSON.parse(JSON.stringify(loaded ? pendingItems() : readOutbox()));
  // Un envío cuya respuesta se perdió pero que sí quedó: se combina a partir de lo enviado.
  pending.forEach(item => {
    if (!sentWrites.has(item.id) || !item.row) return;
    const keyName = TABLE_KEYS[item.table];
    const raw = (results.find(result => result.table === item.table)?.data || []).find(row => String(row[keyName]) === String(item.row[keyName]));
    const before = lastSynced.get(item.id);
    settleSentWrite(item.table, item.row[keyName], raw);
    const after = lastSynced.get(item.id);
    if (after !== before) item.base = after;
  });
  Object.keys(clients).forEach(key => delete clients[key]);
  pendingRequests.splice(0, pendingRequests.length);
  const previousWorkers = syncSession.role === 'admin' ? personnel.splice(0, personnel.length) : [];
  // El admin ve exactamente las rutas del servidor (nada de rutas locales sobrantes). Las que
  // siguen existiendo se actualizan sobre el mismo objeto (applyRow → replaceObject): si se
  // borraban y se creaban de nuevo, lo que el admin escribía en la liquidación justo al volver
  // el internet quedaba en la copia vieja y la pantalla «volvía» al valor anterior.
  const downloadedRoutes = new Set(results.flatMap(result => result.table === 'routes' ? (result.data || []).map(row => row.id) : []));
  if (syncSession.role === 'admin') Object.keys(routeSettlements).filter(key => !downloadedRoutes.has(key)).forEach(key => delete routeSettlements[key]);
  if (syncSession.role === 'worker') Object.keys(routeSettlements).filter(key => key !== syncSession.routeId).forEach(key => delete routeSettlements[key]);
  const previousSynced = lastSynced;
  lastSynced = new Map();
  serverRouteState = new Map();
  versions = new Map();
  results.forEach(result => (result.data || []).forEach(row => applyRow(result.table, row)));
  if (syncSession.role === 'worker' && !routeSettlements[syncSession.routeId]) routeSettlements[syncSession.routeId] = emptyRoute(syncSession.routeName || syncSession.routeId);
  restorePending(pending, previousWorkers, previousSynced);
  cursor = stamp;
  lastFullSync = Date.now();
  verifiedAt = Date.now();
  loaded = true;
  saveSnapshotSoon();
  return true;
}

/**
 * Vuelve a aplicar lo que estaba sin enviar para que el próximo envío lo suba. Rutas, clientes
 * y estado de ruta se combinan con lo descargado (base: la versión que se conocía antes); el
 * resto gana lo local.
 */
function restorePending(pending, previousWorkers = [], previousSynced = new Map()) {
  pending.forEach(item => {
    if (!TABLE_KEYS[item.table]) return;
    if (item.op === 'delete') {
      applyRow(item.table, { [TABLE_KEYS[item.table]]: item.key }, true);
      lastSynced.set(item.id, PENDING_DELETE);
      return;
    }
    if (item.table === 'profiles') {
      const index = personnel.findIndex(worker => worker.id === item.row.user_id);
      const base = index >= 0 ? personnel[index] : previousWorkers.find(worker => worker.id === item.row.user_id);
      if (!base) return;
      const worker = { ...base, ...item.row.data, id: item.row.user_id, accessEnabled: item.row.access_enabled !== false };
      if (index >= 0) replaceObject(personnel[index], worker); else personnel.push(worker);
    } else if (MERGEABLE.includes(item.table) && lastSynced.has(item.id)) {
      // Lo descargado es la versión del servidor; se combina con lo pendiente (base conocida antes).
      const downloaded = JSON.parse(lastSynced.get(item.id));
      let base = item.base ?? previousSynced.get(item.id) ?? null;
      try { base = base ? JSON.parse(base)?.data : null; } catch { base = null; }
      const merged = mergeThreeWay(isPlainObject(base) ? base : {}, item.row.data, downloaded.data, 2);
      logMerge(item.table, item.row[TABLE_KEYS[item.table]], item.row.route_id ?? (item.table === 'routes' ? item.row.id : null), isPlainObject(base) ? base : {}, item.row.data, downloaded.data);
      applyRow(item.table, { ...item.row, data: merged });
      lastSynced.set(item.id, stable(downloaded));
      return;
    } else applyRow(item.table, item.row);
    lastSynced.delete(item.id);
  });
}

/** Fecha de una versión comparable aunque llegue con otro formato (PostgREST o tiempo real). */
function versionKey(value) {
  if (!value) return '';
  const text = String(value).trim().replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00');
  const ms = Date.parse(text);
  if (Number.isNaN(ms)) return String(value);
  const micro = (text.match(/\.(\d+)/)?.[1] || '').padEnd(6, '0').slice(3, 6);
  return `${ms}.${micro}`;
}

/** ¿La versión `a` es posterior a `b`? (sin fecha legible: no) */
function versionAfter(a, b) {
  const [msA, microA] = versionKey(a).split('.').map(Number);
  const [msB, microB] = versionKey(b).split('.').map(Number);
  if (!Number.isFinite(msA) || !Number.isFinite(msB)) return false;
  return msA > msB || (msA === msB && (microA || 0) > (microB || 0));
}

/** ¿Este equipo tiene el registro? (no basta con conocer su versión: la copia pudo perder el dato). */
function hasLocalCopy(table, key) {
  if (table === 'clients') return Boolean(clients[key]);
  if (table === 'routes') return Boolean(routeSettlements[key]);
  if (table === 'pending_requests') return pendingRequests.some(item => item?.id === key);
  if (table === 'profiles') return personnel.some(worker => worker.id === key);
  return lastSynced.has(rowId(table, key));
}

/** Filas completas de las claves pedidas (por grupos; si son muchas, la tabla por páginas). */
async function fetchRowsByKey(db, session, { table, keyName, server, missing }) {
  if (!missing.length) return { data: [], error: null };
  if (missing.length > Math.max(BY_KEY_LIMIT, server.size / 2)) {
    const wanted = new Set(missing);
    const all = await fetchAllRows(() => tableQuery(db, table, session), keyName);
    return all.error ? all : { data: all.data.filter(row => wanted.has(String(row[keyName]))), error: null };
  }
  const rows = [];
  for (let i = 0; i < missing.length; i += KEYS_PER_REQUEST) {
    const { data, error } = await tableQuery(db, table, session).in(keyName, missing.slice(i, i + KEYS_PER_REQUEST));
    if (error) return { data: null, error };
    rows.push(...(data || []));
  }
  return { data: rows, error: null };
}

/**
 * Verificación completa liviana: deja la copia de este equipo igual a la del servidor sin bajarlo
 * todo. Pide solo la clave y la fecha de cambio de cada fila (unos 60 bytes por cliente en vez del
 * cliente completo con su foto) y baja completas solo las filas que faltan aquí o cambiaron. Lo que
 * aquí se conocía del servidor y allá ya no está, se quita. Antes, al abrir la app solo se pedían
 * los cambios desde la última vez: si a la copia le faltaba algo (Cúcuta sin clientes), nunca volvía.
 * Las filas se aplican con la misma regla del tiempo real (receiveRow): lo que aquí está sin enviar
 * se combina, no se pisa. Devuelve false si la sesión cambió mientras se verificaba.
 */
async function reconcileWithServer(session = syncSession) {
  const db = await backend();
  if (!(await workerMayDownload(db, session))) {
    if (syncSession !== session) return false;
    throw new Error('Acceso no disponible en este momento.');
  }
  if (syncSession !== session) return false;
  if (purgeForeignRows()) pendingChanges.full = true;
  const knownBefore = new Map(versions);
  const [stamp, ...manifests] = await Promise.all([
    serverNow(db),
    ...SYNC_TABLES.map(table => fetchAllRows(() => tableQuery(db, table, session, `${TABLE_KEYS[table]},updated_at`), TABLE_KEYS[table], MANIFEST_PAGE)),
  ]);
  const manifestFailure = manifests.find(result => result.error);
  if (manifestFailure) throw manifestFailure.error;
  if (syncSession !== session) return false;
  const plan = SYNC_TABLES.map((table, index) => {
    const keyName = TABLE_KEYS[table];
    const server = new Map(manifests[index].data.map(row => [String(row[keyName]), versionKey(row.updated_at)]));
    const missing = [];
    server.forEach((at, key) => {
      if (!hasLocalCopy(table, key) || versionKey(versions.get(rowId(table, key))) !== at) missing.push(key);
    });
    const prefix = `${table}:`;
    const gone = [...knownBefore.keys()].filter(id => id.startsWith(prefix)).map(id => id.slice(prefix.length)).filter(key => !server.has(key));
    return { table, keyName, server, missing, gone };
  });
  const fetched = await Promise.all(plan.map(item => fetchRowsByKey(db, session, item)));
  const fetchFailure = fetched.find(result => result.error);
  if (fetchFailure) throw fetchFailure.error;
  if (syncSession !== session) return false;
  // Desde aquí, síncrono. Primero lo que ya no está en el servidor, luego las filas nuevas o cambiadas.
  let changed = 0;
  plan.forEach((item, index) => {
    item.gone.forEach(key => {
      const id = rowId(item.table, key);
      if (versions.get(id) !== knownBefore.get(id)) return; // llegó de nuevo mientras se verificaba
      if (receiveRow(item.table, { [item.keyName]: key }, true)) changed += 1;
    });
    fetched[index].data.forEach(row => {
      const key = String(row[item.keyName]);
      const id = rowId(item.table, key);
      // Mientras se verificaba llegó por tiempo real una versión más nueva: esta fila es vieja.
      if (versions.get(id) !== knownBefore.get(id) && versionAfter(versions.get(id), row.updated_at)) return;
      // Falta aquí aunque se conocía su versión: se aplica completa (sin «ya lo tengo»).
      if (!hasLocalCopy(item.table, key)) lastSynced.delete(id);
      if (receiveRow(item.table, row)) changed += 1;
    });
  });
  if (syncSession.role === 'worker' && !routeSettlements[syncSession.routeId]) routeSettlements[syncSession.routeId] = emptyRoute(syncSession.routeName || syncSession.routeId);
  cursor = stamp;
  lastFullSync = Date.now();
  verifiedAt = Date.now();
  if (changed || pendingChanges.full) queueRender({ full: changed > 150 || pendingChanges.full });
  saveSnapshotSoon();
  return true;
}

/** Copia local → reconcileWithServer; sin copia → descarga completa. false si la sesión cambió. */
async function verifyWithServer(session) {
  if (loaded) return reconcileWithServer(session);
  const applied = await downloadAll(session);
  if (applied) queueRender({ full: true });
  return applied;
}

/**
 * Verificación completa en segundo plano (reconexión, regreso a la pestaña, `online`, seguro de
 * 15 minutos). Primero envía lo pendiente; los errores se reintentan en el siguiente ciclo.
 */
async function fullSync() {
  if (!syncSession || syncing || !online || !navigator.onLine) return;
  if (Date.now() - lastFullSync < FULL_SYNC_DEBOUNCE_MS) return;
  const session = syncSession;
  const token = beginSync();
  const done = trackDownload();
  try {
    await flushing;
    if (syncSession !== session) return;
    if (!(await verifyWithServer(session))) return;
    if (readOutbox().length || pendingItems().length) scheduleFlush(50);
  } catch { /* se reintenta en el siguiente ciclo */ }
  finally { endSync(token); done(); }
}

/** Refresco incremental: filas cambiadas desde el cursor (con margen) y borrados. */
async function pullChanges() {
  if (!syncSession || syncing || !online || !loaded || !cursor || !navigator.onLine) return;
  const token = beginSync();
  try {
    await pullSince(syncSession);
  } catch { /* se reintenta en el siguiente ciclo */ }
  finally { endSync(token); updateSyncBadge(); }
}

/** Trae lo cambiado desde el cursor y lo aplica. Lanza error si falla la descarga. */
async function pullSince(session = syncSession) {
  const db = await backend();
  const since = new Date(Date.parse(cursor) - OVERLAP_MS).toISOString();
  // La hora del servidor se toma al empezar: lo que se confirme mientras se descarga
  // queda después del nuevo cursor y entra en el siguiente ciclo.
  const [stamp, deleted, ...results] = await Promise.all([
    serverNow(db),
    db.from('deleted_rows').select('*').gt('deleted_at', since),
    ...tableQueries(db, since, session),
  ]);
  const failure = [deleted, ...results].find(result => result.error);
  if (failure) throw failure.error;
  // De una sesión que ya se cerró: se descarta.
  if (syncSession !== session) return false;
  const latest = new Map();
  results.forEach(result => (result.data || []).forEach(row => latest.set(rowId(result.table, row[TABLE_KEYS[result.table]]), String(row.updated_at || ''))));
  let changed = false;
  // Primero los borrados (salvo que la fila se haya vuelto a crear después), luego las filas.
  (deleted.data || []).forEach(entry => {
    const table = entry.table_name;
    if (!TABLE_KEYS[table]) return;
    if ((latest.get(rowId(table, entry.row_key)) || '') > String(entry.deleted_at || '')) return;
    changed = receiveRow(table, { [TABLE_KEYS[table]]: entry.row_key }, true) || changed;
  });
  results.forEach(result => (result.data || []).forEach(row => { changed = receiveRow(result.table, row) || changed; }));
  cursor = stamp;
  if (changed) queueRender();
  saveSnapshotSoon();
  return true;
}

function schedulePoll() {
  window.clearTimeout(pollTimer);
  if (!syncSession) return;
  pollTimer = window.setTimeout(pollTick, POLL_MIN_MS + Math.random() * POLL_JITTER_MS);
}

async function pollTick() {
  if (syncSession && !document.hidden && navigator.onLine) {
    if (!online) await connectOnline();
    else if (Date.now() - lastFullSync >= FULL_SYNC_EVERY_MS) await fullSync();
    else await pullChanges();
  }
  schedulePoll();
}

// ── Tiempo real ──

async function subscribeRealtime() {
  if (!syncSession) return;
  const gen = ++channelGen;
  window.clearTimeout(reconnectTimer);
  const db = await backend();
  if (gen !== channelGen || !syncSession) return;
  removeChannel(db);
  setRealtime('connecting');
  const current = db.channel(`edgecredit-${syncSession.userId}-${gen}`);
  channel = current;
  Object.keys(TABLE_KEYS).forEach(table => {
    current.on('postgres_changes', { event: '*', schema: 'public', table }, payload => {
      if (gen !== channelGen) return;
      const removed = payload.eventType === 'DELETE';
      if (receiveRow(table, removed ? payload.old : payload.new, removed)) queueRender();
    });
  });
  current.subscribe(status => {
    if (gen !== channelGen || !syncSession) return;
    if (status === 'SUBSCRIBED') {
      window.clearTimeout(reconnectTimer);
      const recovering = realtimeFailed;
      realtimeFailed = false;
      reconnectAttempt = 0;
      setRealtime('live');
      // Lo que pasó mientras el canal estaba caído no llegó: descarga completa.
      if (recovering) { lastFullSync = 0; fullSync(); }
    } else if (status === 'CLOSED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
      realtimeFailed = true;
      setRealtime('down');
      scheduleReconnect();
    }
  });
}

function removeChannel(db, old = channel) {
  if (old === channel) channel = null;
  if (!old) return;
  try { (db?.removeChannel ? db.removeChannel(old) : old.unsubscribe?.())?.catch?.(() => {}); } catch { /* ya cerrado */ }
}

/** Reintento con espera progresiva: 1 s, 2 s, 4 s… hasta 1 minuto (con un poco de azar). */
function scheduleReconnect() {
  window.clearTimeout(reconnectTimer);
  if (!syncSession) return;
  const delay = Math.min(RECONNECT_MAX_MS, 1000 * 2 ** reconnectAttempt) + Math.random() * 500;
  reconnectAttempt += 1;
  reconnectTimer = window.setTimeout(() => {
    if (!syncSession) return;
    if (!navigator.onLine) { scheduleReconnect(); return; }
    subscribeRealtime();
  }, delay);
}

function setRealtime(status) {
  realtime = status;
  updateSyncBadge();
}

// ── Ciclo de vida ──

// ── Copia local (core/offline-store) ──

const snapshotKey = userId => `snapshot:${userId}`;

/** Foto de los datos y de lo que se sabe del servidor (todo en un mismo instante). */
function buildSnapshot() {
  return {
    v: SNAPSHOT_VERSION,
    savedAt: Date.now(),
    outboxAt: readOutboxAt(),
    session: { ...syncSession },
    cursor,
    lastFullSync,
    synced: JSON.stringify([...lastSynced]),
    versions: JSON.stringify([...versions]),
    data: JSON.stringify({
      clients, routeSettlements, personnel, pendingRequests, routeDirectory, shared,
      dailyRouteOrder: state.dailyRouteOrder, dailyRouteDates: state.dailyRouteDates, clientLibraryOrder: state.clientLibraryOrder,
      collectedRouteClients: state.collectedRouteClients, routeVisitOutcomes: state.routeVisitOutcomes,
      workerAccess: security.workerAccess, session: security.session,
    }),
  };
}

/** Guarda la copia ya (al ocultar o cerrar la app, al cerrar sesión). */
function saveSnapshot() {
  window.clearTimeout(snapshotTimer);
  snapshotTimer = null;
  if (!syncSession || !loaded) return;
  try { offlinePut(snapshotKey(syncSession.userId), buildSnapshot()); } catch (error) { console.warn('Copia local sin guardar', error); }
}

/** Guarda la copia en unos segundos (agrupa muchos cambios seguidos en una sola escritura). */
function saveSnapshotSoon() {
  if (!syncSession || !loaded || snapshotTimer) return;
  // El admin tiene todos los cobros (la copia completa tarda): se espacia más. Al ocultar o
  // cerrar la app la copia se guarda de inmediato igual.
  snapshotTimer = window.setTimeout(saveSnapshot, syncSession.role === 'admin' ? 12000 : 1500);
}

function usableSnapshot(snap, { userId, role, routeId }) {
  if (!snap || snap.v !== SNAPSHOT_VERSION || snap.session?.userId !== userId || snap.session?.role !== role) return false;
  return role === 'admin' || snap.session.routeId === routeId;
}

/** ¿Hay copia local de este usuario? (para entrar sin señal) */
export async function hasOfflineCopy({ userId, role, routeId }) {
  return usableSnapshot(await offlineGet(snapshotKey(userId)), { userId, role, routeId });
}

function replaceList(target, items) {
  target.splice(0, target.length, ...(Array.isArray(items) ? items : []));
}

/** Carga la copia local en la app (en lugar de descargar todo). */
function applySnapshot(snap) {
  const data = JSON.parse(snap.data);
  replaceObject(clients, data.clients || {});
  Object.keys(routeSettlements).forEach(key => delete routeSettlements[key]);
  Object.entries(data.routeSettlements || {}).forEach(([key, route]) => { routeSettlements[key] = { ...emptyRoute(route?.name || key), ...route }; });
  // El trabajador ya trae su perfil (del servidor o de su último ingreso).
  if (syncSession.role === 'admin' || !personnel.length) replaceList(personnel, data.personnel);
  replaceList(pendingRequests, data.pendingRequests);
  replaceList(routeDirectory, data.routeDirectory);
  replaceObject(shared.workBases, data.shared?.workBases || {});
  replaceObject(shared.workerLocations, data.shared?.workerLocations || {});
  replaceObject(state.dailyRouteOrder, data.dailyRouteOrder || {});
  replaceObject(state.dailyRouteDates, data.dailyRouteDates || {});
  replaceObject(state.clientLibraryOrder, data.clientLibraryOrder || {});
  replaceObject(state.collectedRouteClients, data.collectedRouteClients || {});
  replaceObject(state.routeVisitOutcomes, data.routeVisitOutcomes || {});
  if (data.workerAccess) Object.assign(security.workerAccess, data.workerAccess);
  if (data.session) Object.assign(security.session, data.session);
  lastSynced = new Map(JSON.parse(snap.synced || '[]'));
  serverRouteState = new Map([...lastSynced].filter(([id, value]) => id.startsWith('route_state:') && value !== PENDING_DELETE)
    .map(([id, value]) => { try { return [id.slice('route_state:'.length), JSON.parse(value)?.data || {}]; } catch { return [id.slice('route_state:'.length), {}]; } }));
  versions = new Map(JSON.parse(snap.versions || '[]'));
  cursor = snap.cursor || null;
  lastFullSync = snap.lastFullSync || 0;
  loaded = true;
}

/**
 * La cola de salida se escribe al instante; la copia local, unos segundos después. Si la app se
 * cerró entre las dos, la cola es más nueva: sus registros se aplican (gana lo de aquí) con la
 * versión del servidor que conocían, y al conectarse se combinan con lo del servidor.
 */
function applyNewerOutbox(snap) {
  const items = readOutbox();
  if (!items.length || readOutboxAt() <= (snap.outboxAt || 0)) return;
  items.forEach(item => {
    if (!TABLE_KEYS[item.table]) return;
    if (item.op === 'delete') {
      applyRow(item.table, { [TABLE_KEYS[item.table]]: item.key }, true);
      lastSynced.set(item.id, PENDING_DELETE);
      return;
    }
    if (item.table === 'profiles') {
      const index = personnel.findIndex(worker => worker.id === item.row.user_id);
      if (index < 0) return;
      replaceObject(personnel[index], { ...personnel[index], ...item.row.data, id: item.row.user_id, accessEnabled: item.row.access_enabled !== false });
    } else applyRow(item.table, item.row);
    if (item.base) lastSynced.set(item.id, item.base); else lastSynced.delete(item.id);
  });
}

/** Borra la copia local y la cola de un usuario (acceso desactivado por el administrador). */
export async function wipeOfflineUser(userId) {
  if (!userId) return;
  await offlineDelete(snapshotKey(userId));
  try {
    localStorage.removeItem(`edgecredit-outbox-${userId}`);
    localStorage.removeItem(`edgecredit-outbox-${userId}-at`);
  } catch { /* opcional */ }
}

// ── Conexión con el servidor ──

/**
 * Conecta la sesión (que ya trabaja con la copia local) con el servidor: revisa la sesión y el
 * acceso, trae lo que cambió y envía lo pendiente. Sin señal no hace nada: se reintenta al
 * volver internet y en cada ciclo de revisión.
 */
function connectOnline() {
  if (!syncSession || online) return Promise.resolve();
  if (connecting) return connecting;
  if (!navigator.onLine) { updateSyncBadge(); return Promise.resolve(); }
  const session = syncSession;
  const done = trackDownload();
  let run = null;
  run = (async () => {
    try {
      const authorized = await authHook(session);
      if (syncSession !== session) return;
      authMissing = !authorized;
      if (!authorized) return;
      const token = beginSync();
      if (!token) return; // otra descarga de esta sesión en curso: se reintenta en el siguiente ciclo
      try {
        await flushing;
        if (syncSession !== session) return;
        // Se verifica TODA la copia contra el servidor (liviano: claves y fechas), no solo lo
        // cambiado desde la última vez: así una copia incompleta se completa al abrir la app.
        if (!(await verifyWithServer(session))) return;
      } finally { endSync(token); }
      if (syncSession !== session) return;
      online = true;
      // Con los datos del servidor ya aquí se repasa lo que espera estar conectado (la base del
      // día que pasa del último cierre, el cobro según los abonos: app.js · refreshFromServer).
      queueRender();
      saveSnapshotSoon();
      subscribeRealtime();
      // Después del repaso de la pantalla (150 ms): se envía lo ya recalculado con los datos completos.
      scheduleFlush(400);
    } catch { /* sin red o error del servidor: se reintenta en el siguiente ciclo */ }
    finally { if (connecting === run) connecting = null; done(); updateSyncBadge(); }
  })();
  connecting = run;
  return run;
}

/** Tras volver a ingresar la contraseña (sesión del servidor nueva): conectar ya. */
export function retryConnection() {
  authMissing = false;
  updateSyncBadge();
  return connectOnline();
}

// ── Ciclo de vida ──

/**
 * Inicia la sincronización tras un inicio de sesión exitoso (o una sesión restaurada).
 * Con copia local en este celular entra al instante con ella (también sin señal) y se conecta
 * en segundo plano. Sin copia descarga todo (necesita internet). Devuelve { offline } si entró
 * con la copia sin estar conectado todavía.
 */
export async function startSync({ userId, role, routeId, routeName }) {
  syncSession = { userId, role, routeId, routeName };
  const session = syncSession;
  resetSessionState();
  loadSentWrites();
  requestPersistentOfflineStorage();
  const snap = await offlineGet(snapshotKey(userId));
  if (syncSession !== session) throw new Error('Sesión cerrada.');
  if (usableSnapshot(snap, session)) {
    try {
      applySnapshot(snap);
      // Copia de un trabajador con clientes o rutas de otra ruta: quedó mezclada con otra cuenta
      // usada en este celular. No se usa (mostraría la ruta sin sus clientes): se descarga todo.
      if (purgeForeignRows()) throw new MixedCopyError();
      applyNewerOutbox(snap);
      schedulePoll();
      updateSyncBadge();
      connectOnline(); // en segundo plano: la app ya puede mostrarse con la copia local
      return { offline: true };
    } catch (error) {
      console.warn(error instanceof MixedCopyError ? 'Copia local mezclada con otra ruta: se descarga todo' : 'Copia local dañada: se descarga todo', error);
      if (error instanceof MixedCopyError) dropUnbasedRouteItems();
      loaded = false;
      lastSynced = new Map();
      serverRouteState = new Map();
      versions = new Map();
    }
  }
  const token = beginSync();
  const done = trackDownload();
  try {
    if (!(await downloadAll(session))) throw new Error('Sesión cerrada.');
  } catch (error) {
    if (syncSession === session) syncSession = null;
    throw error;
  } finally {
    endSync(token);
    done();
  }
  online = true;
  flashUntil = Date.now() + 4000;
  window.setTimeout(updateSyncBadge, 4100);
  saveSnapshot();
  subscribeRealtime();
  schedulePoll();
  // Cambios que quedaron sin enviar en una sesión anterior en este dispositivo.
  scheduleFlush(readOutbox().length ? 50 : 300);
  updateSyncBadge();
  return { offline: false };
}

class MixedCopyError extends Error {
  constructor() { super('Copia local con datos de otra ruta'); }
}

/**
 * Copia mezclada: en la cola, la ruta y su estado sin versión del servidor conocida vienen de una
 * copia que perdió la cuenta de lo que tenía el servidor. No se suben: al combinarlos ganaría lo
 * viejo de este celular sobre lo del servidor (así se devolvió la «base pasada» de Cúcuta al 24/11).
 * Los clientes y solicitudes de la cola sí se conservan (abonos o clientes nuevos sin enviar).
 */
function dropUnbasedRouteItems() {
  const items = readOutbox();
  const kept = items.filter(item => !((item.table === 'routes' || item.table === 'route_state') && item.op === 'upsert' && !item.base));
  if (kept.length !== items.length) writeOutbox(kept);
}

/** Estado de sincronización de una sesión nueva (o ninguna). */
function resetSessionState() {
  loaded = false;
  online = false;
  authMissing = false;
  cursor = null;
  lastFullSync = 0;
  verifiedAt = 0;
  syncing = null;
  connecting = null;
  stopping = null;
  activeDownloads.clear();
  flashUntil = 0;
  lastSynced = new Map();
  serverRouteState = new Map();
  versions = new Map();
  realtimeFailed = false;
  reconnectAttempt = 0;
}

export async function stopSync() {
  const ending = syncSession;
  if (ending) {
    // flush() guarda la cola en el acto (antes de cualquier espera) y envía lo que pueda.
    window.clearTimeout(flushTimer);
    const sending = flush().catch(() => {});
    // Desde aquí no se inicia otro envío: lo pendiente queda en la cola de este usuario.
    stopping = ending;
    await sending;
    await flushing;
    // La copia local queda guardada (cerrar sesión no borra los datos del celular). Si había una
    // descarga en camino, se guarda lo de antes: la descarga se descarta al llegar.
    if (syncSession === ending) saveSnapshot();
    await offlineSaved();
    // Mientras se cerraba ya empezó otra sesión (salir y entrar enseguida): no se toca.
    if (syncSession !== ending) { if (stopping === ending) stopping = null; return; }
  }
  window.clearTimeout(flushTimer);
  window.clearTimeout(pollTimer);
  window.clearTimeout(reconnectTimer);
  window.clearTimeout(snapshotTimer);
  snapshotTimer = null;
  channelGen += 1;
  const oldChannel = channel;
  channel = null;
  // La sesión termina YA (antes de cualquier espera): lo que llegue de ella se descarta.
  syncSession = null;
  resetSessionState();
  realtime = 'off';
  updateSyncBadge();
  if (oldChannel) removeChannel(await backend().catch(() => null), oldChannel);
}

export function mount() {
  onPersist(() => scheduleFlush());
  window.addEventListener('online', () => {
    updateSyncBadge();
    if (!syncSession) return;
    if (!online) { connectOnline(); return; }
    scheduleFlush(100);
    if (realtimeFailed) { reconnectAttempt = 0; subscribeRealtime(); }
    lastFullSync = 0;
    fullSync();
  });
  window.addEventListener('offline', updateSyncBadge);
  document.addEventListener('visibilitychange', () => {
    if (!syncSession) return;
    if (document.hidden) { hiddenSince = Date.now(); flushNow(); saveSnapshot(); return; }
    const away = hiddenSince ? Date.now() - hiddenSince : 0;
    hiddenSince = 0;
    if (!online) { connectOnline(); schedulePoll(); return; }
    if (away > HIDDEN_FULL_SYNC_MS) { lastFullSync = 0; fullSync(); }
    else if (away > 0) pullChanges();
    schedulePoll();
  });
  // Al cerrar la app o cambiar de página: la cola queda guardada y se intenta enviar.
  window.addEventListener('pagehide', () => { flushNow(); saveSnapshot(); });
}
