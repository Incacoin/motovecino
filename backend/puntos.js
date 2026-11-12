// Monedas MotoVecino, parte 1 (nov-2026): las monedas viven en la base.
// Al completar un viaje, el pasajero y el chofer ganan monedas:
//   moto +10, taxi +20 (cada uno).
// Cuidados para que nadie se invente viajes:
//  - Solo viajes completados de pasaje (los envíos de negocios todavía no).
//  - No ganan cuentas de prueba, ni un viaje donde el pasajero usa el mismo
//    teléfono que el chofer.
//  - Tope por persona: DAILY_CAP viajes con monedas al día (hora de Yucatán).
//  - Tope por pareja: el mismo pasajero con el mismo chofer da monedas solo
//    PAIR_CAP veces al día (que dos amigos no se paguen vueltas).
//  - Cada viaje paga una sola vez por persona (UNIQUE en la tabla).
//  - El viaje debe ser de verdad: 2+ minutos y la MOTO se movió 300+ metros
//    (ubicación de la moto al empezar y al terminar, no el punto del pasajero).
// Interruptor: solo funciona con PUNTOS_ACTIVOS=1 en las variables de Render.
// Si está apagado, no se gana nada y la app no muestra la sección.
// Las monedas NO son dinero: no se venden, no se cambian por pesos y no se
// pasan entre personas. Solo se canjean por premios (parte 3).
const { LOCAL_OFFSET, LOCAL_TODAY } = require("./earnings");
const { walletInfo } = require("./puntosChain");

const PUNTOS = {
  MOTO: 10,
  TAXI: 20, // 11-nov: el dueño lo bajó de 30 a 20
  DAILY_CAP: 10,
  PAIR_CAP: 3,
  // Metas de la barra de avance ("Nivel"): al llegar a la siguiente, sube.
  LEVELS: [
    { name: "Vecino", from: 0 },
    { name: "Vecino frecuente", from: 300 },
    { name: "Vecino de oro", from: 1000 },
    { name: "Vecino leyenda", from: 3000 },
  ],
};

const isOn = () => process.env.PUNTOS_ACTIVOS === "1";

// Mínimos del viaje. Se pueden bajar SOLO en la copia de prueba (variables
// PUNTOS_VIAJE_MIN_SEG / PUNTOS_VIAJE_MIN_METROS en el .env de prueba, para que
// las pruebas viejas no tengan que esperar 2 minutos). En Render no se ponen.
function minimos() {
  const n = (k, def) => (process.env[k] === undefined || process.env[k] === "" ? def : Math.max(0, Number(process.env[k]) || 0));
  return { seg: n("PUNTOS_VIAJE_MIN_SEG", 120), metros: n("PUNTOS_VIAJE_MIN_METROS", 300) };
}

function metrosEntre(aLat, aLng, bLat, bLng) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (bLat - aLat) * rad, dLng = (bLng - aLng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// ¿El viaje fue de verdad? Regresa null si sí, o el motivo si no.
function viajeNoValido(ride, min = minimos()) {
  if (min.seg > 0) {
    const fin = Date.parse(String(ride.completed_at || "").replace(" ", "T") + "Z");
    const ini = Number(ride.started_at_ms);
    if (!Number.isFinite(fin) || !ini || (fin - ini) / 1000 < min.seg) return "corto";
  }
  if (min.metros > 0) {
    const ok = [ride.start_lat, ride.start_lng, ride.end_lat, ride.end_lng].every((v) => v != null && Number.isFinite(Number(v)));
    if (!ok) return "sin_ubicacion";
    if (metrosEntre(Number(ride.start_lat), Number(ride.start_lng), Number(ride.end_lat), Number(ride.end_lng)) < min.metros) return "cerca";
  }
  return null;
}

const LOCAL_CREATED = `date(created_at, '${LOCAL_OFFSET}')`;

async function earnedToday(db, ownerType, ownerId) {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM puntos_movimientos
       WHERE owner_type = ? AND owner_id = ? AND kind = 'viaje' AND ${LOCAL_CREATED} = ${LOCAL_TODAY}`
    )
    .get(ownerType, ownerId);
  return row.n || 0;
}

// Viajes con monedas hoy entre este pasajero y este chofer. Cuenta los dos
// lados: si el pasajero ya llegó a su tope del día, el chofer igual deja de
// ganar con ese mismo pasajero (que dos amigos no se paguen vueltas).
async function pairToday(db, rider, driverId) {
  const row = await db
    .prepare(
      `SELECT COUNT(DISTINCT p.ride_id) AS n FROM puntos_movimientos p
       JOIN rides r ON r.id = p.ride_id
       WHERE p.kind = 'viaje' AND r.driver_id = ? AND (r.rider_id = ? OR r.rider_phone = ?)
         AND date(p.created_at, '${LOCAL_OFFSET}') = ${LOCAL_TODAY}`
    )
    .get(driverId, rider.id, rider.phone);
  return row.n || 0;
}

async function give(db, ownerType, ownerId, rideId, amount) {
  if ((await earnedToday(db, ownerType, ownerId)) >= PUNTOS.DAILY_CAP) return 0;
  const r = await db
    .prepare("INSERT OR IGNORE INTO puntos_movimientos (owner_type, owner_id, ride_id, kind, amount) VALUES (?, ?, ?, 'viaje', ?)")
    .run(ownerType, ownerId, rideId, amount);
  return r.changes ? amount : 0;
}

// Se llama al completar el viaje (routes/rides.js). Nunca lanza error hacia
// afuera: el que llama lo envuelve en try/catch igual, por si acaso.
// Regresa lo que ganó cada uno: { rider, driver } (0 si no aplicó).
async function awardRide(db, rideId) {
  if (!isOn()) return { rider: 0, driver: 0 };
  const r = await awardRideInner(db, rideId);
  // Ya se revisó (dio monedas o no aplicaba). Si algo falló arriba, se queda
  // en 0 y el repaso de cada hora lo vuelve a intentar.
  await db.prepare("UPDATE rides SET puntos_revisado = 1 WHERE id = ?").run(rideId);
  return r;
}

async function awardRideInner(db, rideId) {
  const none = { rider: 0, driver: 0 };
  const ride = await db
    .prepare(
      `SELECT id, status, ride_type, service_kind, driver_id, rider_id, rider_phone,
         started_at_ms, completed_at, start_lat, start_lng, end_lat, end_lng FROM rides WHERE id = ?`
    )
    .get(rideId);
  if (!ride || ride.status !== "completado" || !ride.driver_id) return none;
  if ((ride.service_kind || "pasaje") !== "pasaje") return none;
  if (viajeNoValido(ride)) return none;

  const driver = await db.prepare("SELECT id, phone, es_prueba, deleted_at FROM drivers WHERE id = ?").get(ride.driver_id);
  const rider = ride.rider_id
    ? await db.prepare("SELECT id, phone, es_prueba FROM riders WHERE id = ?").get(ride.rider_id)
    : await db.prepare("SELECT id, phone, es_prueba FROM riders WHERE phone = ?").get(ride.rider_phone);
  if (!driver || !rider || driver.es_prueba || rider.es_prueba || driver.deleted_at) return none;
  if (rider.phone === driver.phone) return none;

  const amount = ride.ride_type === "taxi" ? PUNTOS.TAXI : PUNTOS.MOTO;
  // Candado sobre el pasajero y el chofer (siempre en ese orden): dos viajes
  // terminados en el mismo segundo no se saltan los topes del día.
  return db.tx(async () => {
    await db.prepare("SELECT id FROM riders WHERE id = ? FOR UPDATE").get(rider.id);
    await db.prepare("SELECT id FROM drivers WHERE id = ? FOR UPDATE").get(driver.id);
    if ((await pairToday(db, rider, driver.id)) >= PUNTOS.PAIR_CAP) return none;
    return {
      rider: await give(db, "rider", rider.id, ride.id, amount),
      driver: await give(db, "driver", driver.id, ride.id, amount),
    };
  });
}

function levelOf(balance) {
  let i = 0;
  while (i + 1 < PUNTOS.LEVELS.length && balance >= PUNTOS.LEVELS[i + 1].from) i++;
  const cur = PUNTOS.LEVELS[i];
  const next = PUNTOS.LEVELS[i + 1] || null;
  const pct = next ? Math.round(((balance - cur.from) / (next.from - cur.from)) * 100) : 100;
  return { level: cur.name, nextLevel: next ? next.name : null, nextAt: next ? next.from : null, pct };
}

// Saldo + últimos movimientos, para la pantalla "Mis monedas".
// No regresa teléfonos ni datos de la otra persona: solo tipo de viaje y fecha.
async function summary(db, ownerType, ownerId) {
  const { balance, earned } = await db
    .prepare(
      `SELECT COALESCE(SUM(amount), 0) AS balance, COALESCE(SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END), 0) AS earned
       FROM puntos_movimientos WHERE owner_type = ? AND owner_id = ?`
    )
    .get(ownerType, ownerId);
  const moves = await db
    .prepare(
      `SELECT p.amount, p.kind, p.created_at AS createdAt, r.ride_type AS rideType, pr.title AS premio
       FROM puntos_movimientos p
       LEFT JOIN rides r ON r.id = p.ride_id
       LEFT JOIN puntos_canjes c ON c.id = p.canje_id
       LEFT JOIN puntos_premios pr ON pr.id = c.premio_id
       WHERE p.owner_type = ? AND p.owner_id = ? ORDER BY p.id DESC LIMIT 20`
    )
    .all(ownerType, ownerId);
  return {
    active: true,
    balance,
    earned,
    // El nivel va por lo ganado en total: canjear premios no te baja de nivel.
    ...levelOf(earned),
    todayTrips: await earnedToday(db, ownerType, ownerId),
    dailyCap: PUNTOS.DAILY_CAP,
    perTrip: { moto: PUNTOS.MOTO, taxi: PUNTOS.TAXI },
    moves,
    // Parte 2: su billetera en la blockchain (null si esa parte está apagada).
    wallet: await walletInfo(db, ownerType, ownerId).catch(() => null),
  };
}

// Repaso: viajes terminados que se quedaron sin revisar (falló algo justo al
// terminar). Solo los de las últimas 24 h y con 5+ minutos de terminados.
async function repasoPuntos(db) {
  if (!isOn()) return 0;
  const rows = await db
    .prepare(
      `SELECT id FROM rides WHERE puntos_revisado = 0 AND status = 'completado'
         AND completed_at >= datetime('now', '-1 day') AND completed_at <= datetime('now', '-5 minutes')
       ORDER BY id LIMIT 200`
    )
    .all();
  let n = 0;
  for (const r of rows) {
    try { await awardRide(db, r.id); n++; } catch (e) { console.error("[puntos] repaso", r.id, e.message); }
  }
  return n;
}

function startPuntosRepaso(db) {
  setInterval(() => repasoPuntos(db).catch((e) => console.error("[puntos] repaso", e.message)), 60 * 60 * 1000);
}

module.exports = { PUNTOS, isOn, awardRide, summary, levelOf, viajeNoValido, metrosEntre, repasoPuntos, startPuntosRepaso };
