// Base de datos simulada: admin + trabajador "pablo" en la ruta "miradores" con 2 clientes de prueba.
const SECRET_A = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', SECRET_W = 'KRSXG5CTMVRXEZLUKRSXG5CTMVRXEZLU';
const today = process.env.TODAY;
function client(id, name, total, paid) {
  const principal = Math.round(total / 1.2);
  return { name, initials: name.slice(0, 2).toUpperCase(), route: 'miradores', balance: total - paid, principal, installment: total / 4, status: 'Al día', late: false,
    id: String(1000000 + Math.floor(Math.random() * 9e6)), address: 'CL 1 # 2-3 BARRIO PRUEBA', altAddress: '', addressHistory: [], phone: '3000000000',
    total, term: '28 días', breakdown: '', paid: paid / (total / 4), installments: 4, progress: 0, routeDay: 1, totalDays: 28, generalInterest: 0,
    interestPercent: 20, insurancePercent: null, insuranceAmount: principal / 10, insuranceCustom: false, insuranceReason: '', insuranceCollectedAt: '2026-11-20', insuranceCollectedTs: Date.parse('2026-11-20T15:00:00Z'),
    addressNotes: '', notes: '', notesUpdatedAt: null, notesUpdatedBy: null, payments: paid ? [{ at: '2026-11-27T15:00:00Z', date: '2026-11-27', amount: paid, method: 'cash', cycleIndex: 1, receiptData: '', receiptName: '' }] : [],
    interestHistory: [], noBaseImpact: false, frequency: 'weekly', creditStartDate: '2026-11-20', visitHistory: [], paymentWarning: false, paidPeriodIndexes: [], schedulePaidBaseline: 0,
    photoData: '', signatureData: '', totalPaidAmount: paid, settledAt: null, location: { latitude: 7.9, longitude: -72.54, accuracy: 5, source: 'ficha', capturedAt: '2026-11-20T15:00:00Z' } };
}
const route = { name: 'MIRADORES', collections: 0, loans: 0, base: 484000, cashDelivered: 0, otherExpenses: 0, otherExpenseEntries: [], cardsCancelled: [], loansEntered: [], loansNew: [],
  weeklyCollections: 0, weeklyCardCount: 0, monthlyInsurance: 0, ledger: {}, cashBox: { opening: 0, openingDate: null }, insuranceCuts: [] };
const stamp = '2026-12-01T00:00:00.000000Z';
const db = {
  users: [{ id: 'u-admin', email: 'admin@edgecredit.app', password: 'Admin#2026' }, { id: 'u-pablo', email: 'pablo@edgecredit.app', password: 'Pablo#2026' }],
  factors: [{ id: 'f1', user_id: 'u-admin', secret: SECRET_A, status: 'verified', created_at: stamp }, { id: 'f2', user_id: 'u-pablo', secret: SECRET_W, status: 'verified', created_at: stamp }],
  tables: {
    profiles: [
      { user_id: 'u-admin', email: 'admin@edgecredit.app', username: 'admin', role: 'admin', route_id: null, access_enabled: true, data: { name: 'Administrador' }, updated_at: stamp },
      { user_id: 'u-pablo', email: 'pablo@edgecredit.app', username: 'pablo', role: 'worker', route_id: 'miradores', access_enabled: true, data: { name: 'Pablo', route: 'miradores', username: 'pablo' }, updated_at: stamp }],
    routes: [{ id: 'miradores', data: route, updated_at: stamp }],
    route_state: [{ route_id: 'miradores', data: {}, updated_at: stamp }],
    clients: [
      { id: 'client-1000000000001', route_id: 'miradores', data: client('client-1000000000001', 'KIMBERLY PRUEBA', 600000, 450000), updated_at: stamp },
      { id: 'client-1000000000002', route_id: 'miradores', data: client('client-1000000000002', 'MARIA PRUEBA', 120000, 0), updated_at: stamp },
      { id: 'client-1000000000003', route_id: 'miradores', data: client('client-1000000000003', 'FERNELIS PRUEBA', 600000, 100000), updated_at: stamp },
      ...[4,5,6,7].map(n => ({ id: `client-100000000000${n}`, route_id: 'miradores', data: client(`client-100000000000${n}`, `CLIENTE${n} PRUEBA`, 240000, 180000), updated_at: stamp }))],
    pending_requests: [], app_settings: [], deleted_rows: [], worker_device_status: [], audit_log: [] } };
module.exports = { db, SECRET_A, SECRET_W };
