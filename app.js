/**
 * EdgeCredit · raíz de composición.
 * Monta cada módulo (contenedor) y ejecuta la secuencia de arranque.
 * No contiene lógica de negocio: solo orquesta.
 */

import * as moneyInputModule from './js/ui/money-input.js';
import * as customModalModule from './js/ui/custom-modal.js';
import * as themeModule from './js/ui/theme.js';
import * as networkModule from './js/ui/network.js';
import * as navigationModule from './js/ui/navigation.js';
import * as backNavigationModule from './js/ui/back-navigation.js';
import * as shortcutsModule from './js/ui/shortcuts.js';
import * as imageViewerModule from './js/ui/image-viewer.js';
import * as deviceTrustModule from './js/features/auth/device-trust.js';
import * as twoFactorModule from './js/features/auth/two-factor.js';
import * as sessionModule from './js/features/auth/session.js';
import * as directoryModule from './js/features/clients/directory.js';
import * as newClientModule from './js/features/clients/new-client.js';
import * as clientPhotoModule from './js/features/clients/client-photo.js';
import * as clientDetailModule from './js/features/clients/client-detail.js';
import * as interestModule from './js/features/clients/interest.js';
import * as paymentModule from './js/features/payments/payment.js';
import * as dailyRouteModule from './js/features/daily-route/daily-route.js';
import * as cashBoxModule from './js/features/worker/cash-box.js';
import * as expensesModule from './js/features/worker/expenses.js';
import * as homeModule from './js/features/worker/home.js';
import * as locationModule from './js/features/worker/location.js';
import * as adminShellModule from './js/features/admin/admin-shell.js';
import * as routePickerModule from './js/features/admin/route-picker.js';
import * as settlementModule from './js/features/admin/settlement.js';
import * as reportsModule from './js/features/admin/reports.js';
import * as portfolioReportModule from './js/features/admin/portfolio-report.js';
import * as pendingModule from './js/features/admin/pending.js';
import * as personnelModule from './js/features/admin/personnel.js';
import * as accessHoursModule from './js/features/admin/access-hours.js';
import * as accountSettingsModule from './js/features/admin/account-settings.js';
import * as legacyImportModule from './js/features/admin/legacy-import.js';
import * as backupModule from './js/features/admin/backup.js';
import * as clientMapModule from './js/features/admin/client-map.js';
import * as evidenceModule from './js/features/admin/evidence.js';
import * as operationsListModule from './js/features/operations/operations-list.js';
import { routeSelect } from './js/core/dom.js';
import { state } from './js/core/state.js';
import { clients, ensureRoute, pendingRequests, hydrateBusinessData, pruneOrphanRoutes, normalizeClientNotes, normalizeGeoData, normalizeWorkerAccounts, persistBusinessData, personnel, routeSettlements, setLocalPersistence } from './js/core/store.js';
import { backendEnabled } from './js/core/backend.js';
import * as syncModule from './js/core/sync.js';
import * as photosModule from './js/core/photos.js';
import * as auditConsoleModule from './js/features/admin/audit-console.js';
import { setRenderHook, syncOnline, syncRole } from './js/core/sync.js';
import { setAfterServerLoad } from './js/features/auth/session.js';
import { renderPersonnel } from './js/features/admin/personnel.js';
import { applyCarriedBases } from './js/features/admin/settlement.js';
import { renderRouteBuilder } from './js/features/daily-route/daily-route.js';
import { filterClientCards } from './js/features/clients/directory.js';
import { normalizeClientSchedules, pruneExpiredPaymentHistories } from './js/domain/loan-schedule.js';
import { purgeExpiredReceipts, purgeReceipts } from './js/domain/receipt-retention.js';
import { normalizeCancelledCards } from './js/domain/accounting.js';
import { closureCutoff, ensureLedger, mergeExpensesIntoOther, pruneOldLedger, syncRouteCollections } from './js/domain/ledger.js';
import { applyPendingBaseTransfers } from './js/domain/base-transfer.js';
import { renderAdminRoute, syncRouteSelect } from './js/features/admin/admin-shell.js';
import { renderPendingRequests } from './js/features/admin/pending.js';
import { renderClientsBulk } from './js/features/clients/directory.js';
import { personCardIds, withPersonIndex } from './js/domain/person-cards.js';
import { updateCashTotal } from './js/features/worker/cash-box.js';
import { localDateISO, shiftDateISO } from './js/shared/dates.js';
import { routeKey } from './js/shared/format.js';
import { updateNetworkStatus } from './js/ui/network.js';
import { applyTheme } from './js/ui/theme.js';

/**
 * Composición de módulos (equivalente a un docker-compose): cada entrada es un
 * contenedor autónomo que expone mount(). El orden importa solo para listeners
 * que comparten el mismo evento global (keydown, pointermove/pointerup).
 */
const MODULES = [
  syncModule,
  photosModule,
  moneyInputModule,
  customModalModule,
  themeModule,
  networkModule,
  navigationModule,
  backNavigationModule,
  shortcutsModule,
  imageViewerModule,
  deviceTrustModule,
  twoFactorModule,
  sessionModule,
  directoryModule,
  newClientModule,
  clientPhotoModule,
  clientDetailModule,
  interestModule,
  paymentModule,
  dailyRouteModule,
  cashBoxModule,
  expensesModule,
  homeModule,
  locationModule,
  adminShellModule,
  routePickerModule,
  settlementModule,
  reportsModule,
  portfolioReportModule,
  pendingModule,
  personnelModule,
  accessHoursModule,
  accountSettingsModule,
  legacyImportModule,
  backupModule,
  clientMapModule,
  evidenceModule,
  operationsListModule,
  auditConsoleModule,
];

/** Secuencia de arranque: hidrata datos, normaliza y pinta el estado inicial. */
function boot() {
  let savedTheme = 'dark';
  try { savedTheme = localStorage.getItem('edgecredit-theme') || 'dark'; } catch { /* almacenamiento opcional */ }
  // Con servidor configurado los datos llegan al iniciar sesión (core/sync.js) y no se
  // guardan en el navegador; sin servidor se usa lo guardado en este dispositivo.
  if (backendEnabled()) {
    setLocalPersistence(false);
    personnel.splice(0, personnel.length);
    setAfterServerLoad(refreshFromServer);
    setRenderHook(refreshFromServer);
  } else hydrateBusinessData();
  Object.values(routeSettlements).forEach(route => { delete route.entries; });
  Object.values(routeSettlements).forEach(route => (route.cardsCancelled || []).forEach(entry => { if (!entry.date) entry.date = shiftDateISO(localDateISO(), -1); }));
  normalizeWorkerAccounts();
  normalizeGeoData();
  normalizeClientNotes();
  normalizeCancelledCards();
  Object.values(routeSettlements).forEach(ensureLedger);
  normalizeClientSchedules();
  pruneExpiredPaymentHistories();
  purgeExpiredReceipts();
  persistBusinessData();
  window.setInterval(pruneExpiredPaymentHistories, 60 * 60 * 1000);
  // Fotos de comprobantes: se borran a las 24 horas (revisión cada 15 minutos).
  window.setInterval(purgeExpiredReceipts, 15 * 60 * 1000);
  // Cierres de caja: se guardan los últimos 4 meses (sin servidor, en este navegador).
  if (!backendEnabled() && pruneLedgers()) persistBusinessData();
  if (!backendEnabled() && mergeOldExpenses()) persistBusinessData();
  if (!backendEnabled() && applyCarriedBases()) persistBusinessData();
  if (!backendEnabled() && syncRouteCollections(clients, routeSettlements)) persistBusinessData();
  window.setInterval(() => {
    if ((!backendEnabled() || syncRole() === 'admin') && pruneLedgers()) persistBusinessData();
    if ((!backendEnabled() || (syncRole() && syncOnline())) && applyCarriedBases()) { persistBusinessData(); updateCashTotal(); }
  }, 60 * 60 * 1000);
  if (!backendEnabled()) pruneOrphanRoutes();
  syncRouteSelect();
  state.activeSettlement = routeSettlements[routeSelect.value] || null;
  state.activeWorker = personnel[0] || { id: 'worker-unassigned', name: 'Trabajador', route: '', openingAmount: 0 };
  state.workerRoute = routeKey(state.activeWorker.route);
  // Filas de todos los clientes; el filtro del directorio se aplica una sola vez al final.
  renderClientsBulk(Object.keys(clients));
  filterClientCards();
  renderPendingRequests();
  applyTheme(savedTheme);
  renderAdminRoute(routeSelect.value);
  updateCashTotal();
  updateNetworkStatus();
}

/** Borra los cierres de caja de más de 4 meses en todos los cobros. ¿Borró algo? */
function pruneLedgers() {
  return Object.values(routeSettlements).map(route => pruneOldLedger(route)).some(Boolean);
}

/** «Gastos» se quitó: lo anotado ahí pasa a «Otros gastos» (domain/ledger · mergeExpensesIntoOther). */
function mergeOldExpenses() {
  return Object.values(routeSettlements).map(route => mergeExpensesIntoOther(route)).some(Boolean);
}

/** Último cierre conocido de cada ruta: si cambia, hay que repintar sus clientes. */
const knownClosures = new Map();
function routesWithNewClosure() {
  const changed = new Set();
  Object.entries(routeSettlements).forEach(([routeId, route]) => {
    const cutoff = closureCutoff(route);
    const key = cutoff ? `${cutoff.date}|${cutoff.ts || 0}` : '';
    if (knownClosures.has(routeId) && knownClosures.get(routeId) !== key) changed.add(routeId);
    knownClosures.set(routeId, key);
  });
  return changed;
}

/**
 * Repinta tras cargar o recibir datos del servidor. `changes` (de core/sync): `full` para
 * repintar todo; si no, solo los clientes que cambiaron (y las otras cartulinas de esas
 * personas). Sin `changes` (carga inicial) se repinta todo.
 */
function refreshFromServer(changes) {
  const full = !changes || changes.full;
  personnel.forEach(worker => { if (worker.route) ensureRoute(worker.route); });
  Object.values(routeSettlements).forEach(ensureLedger);
  // El admin quita las rutas sin trabajador ni clientes (la sincronización las borra del servidor).
  if ((state.userRole === 'admin' || syncRole() === 'admin') && pruneOrphanRoutes()) persistBusinessData();
  // Solo el admin depura el libro (una sola fuente de cambios sobre las rutas).
  if ((state.userRole === 'admin' || syncRole() === 'admin') && pruneLedgers()) persistBusinessData();
  if ((state.userRole === 'admin' || syncRole() === 'admin') && mergeOldExpenses()) persistBusinessData();
  // Día nuevo: el efectivo del último cierre pasa a ser la base de hoy (admin o trabajador, el primero que entre).
  // Solo con los datos del servidor ya recibidos: con la copia guardada del celular (al abrir sin
  // señal o antes de conectarse) el último cierre o una corrección del admin pueden faltar todavía.
  if ((!backendEnabled() || syncOnline()) && applyCarriedBases()) persistBusinessData();
  // Cobro de cada ruta = abonos registrados desde su último cierre (no un acumulador que se pueda pisar).
  if (syncRouteCollections(clients, routeSettlements)) persistBusinessData();
  // Fotos de comprobantes de más de 24 horas: con servidor, los datos llegan después del arranque.
  if (full && purgeReceipts(clients, routeSettlements)) persistBusinessData();
  // Admin: los traspasos de base que mandaron los trabajadores se suman al cobro de destino.
  if ((state.userRole === 'admin' || syncRole() === 'admin') && applyPendingBaseTransfers(pendingRequests, routeSettlements)) persistBusinessData();
  syncRouteSelect();
  state.activeSettlement = routeSettlements[routeSelect.value] || null;
  normalizeClientNotes();
  normalizeClientSchedules();
  // Si una ruta se cerró (aquí o en otro equipo), sus clientes pierden el indicador «Abono por cerrar».
  const closedRoutes = routesWithNewClosure();
  if (full) renderClientsBulk(Object.keys(clients));
  else if (changes.clients.size || closedRoutes.size) {
    const ids = new Set();
    if (closedRoutes.size) Object.entries(clients).forEach(([id, client]) => { if (closedRoutes.has(client?.route)) ids.add(id); });
    withPersonIndex(clients, () => changes.clients.forEach(id => {
      ids.add(id);
      if (clients[id]) personCardIds(clients, clients[id].id).forEach(other => ids.add(other));
    }));
    renderClientsBulk([...ids]);
  }
  if (full || changes.clients.size) filterClientCards();
  renderPendingRequests();
  if (state.userRole === 'admin') {
    if (routeSettlements[routeSelect.value]) renderAdminRoute(routeSelect.value);
    if (state.activeAdminPanel === 'personnel') renderPersonnel();
  } else {
    updateCashTotal();
    renderRouteBuilder();
  }
}

MODULES.forEach(module => module.mount());
boot();
