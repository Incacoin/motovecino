// Monedas MotoVecino, parte 1 (nov-2026): las monedas viven en la base.
// Al completar un viaje, el pasajero y el chofer ganan monedas:
//   moto +10, taxi +20 (cada uno).
// Envíos de negocios (12-nov-2026): al entregar, el chofer gana +10, el
// cliente que pidió por la app +10 y el NEGOCIO +5 (sus monedas las canjea por
// visibilidad de MotoVecino o premios de otros aliados). Mandados y domicilios
// que pide un pasajero cuentan igual que un viaje.
// Vencimiento (12-nov-2026): si alguien no usa la app en 3 meses (sin ganar ni
// canjear), sus monedas se vencen. 15 días antes se le avisa.
// Cuidados para que nadie se invente viajes:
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
const { isFeeFreeRide } = require("./cities");
const { walletInfo } = require("./puntosChain");

const PUNTOS = {
  MOTO: 10,
  TAXI: 20, // 11-nov: el dueño lo bajó de 30 a 20
  DAILY_CAP: 10,
  PAIR_CAP: 3,
  ENVIO: 10, // chofer y cliente, por envío de negocio entregado
  NEGOCIO: 5, // el negocio, por envío entregado
  NEGOCIO_DAILY_CAP: 20, // envíos con monedas al día por negocio
  PAIR_CAP_NEGOCIO: 8, // mismo negocio + mismo chofer al día (un negocio trabaja seguido con el mismo repartidor)
  VENCE_DIAS: 90, // sin usar la app → se vencen
  AVISO_DIAS: 15, // aviso antes de vencer
  // Metas de la barra de avance ("Nivel"): al llegar a la siguiente, sube.
  LEVELS: [
    { name: "Vecino", from: 0 },
    { name: "Vecino frecuente", from: 300 },
    { name: "Vecino de oro", from: 1000 },
    { name: "Vecino leyenda", from: 3000 },
  ],
};

const isOn = () => process.env.PUNTOS_ACTIVOS === "1";

// Fecha de fin (18-dic-2026, decisión del dueño): los viajes dan monedas hasta
// el 31-mar-2027 (fin del día en Yucatán) y se pueden canjear un mes más, hasta
// el 30-abr-2027. Los premios ya canjeados se respetan siempre. Para alargar la
// promoción: PUNTOS_FIN_GANAR / PUNTOS_FIN_CANJE en Render (fecha ISO en UTC).
const FIN_DEF = { ganar: "2027-04-01T06:00:00Z", canje: "2027-05-01T06:00:00Z" };
function finMs(k) {
  const v = Date.parse(process.env[k === "ganar" ? "PUNTOS_FIN_GANAR" : "PUNTOS_FIN_CANJE"] || "");
  return Number.isFinite(v) ? v : Date.parse(FIN_DEF[k]);
}
const ganarAbierto = (atMs = Date.now()) => atMs < finMs("ganar");
const canjeAbierto = (atMs = Date.now()) => atMs < finMs("canje");
// "31 de marzo de 2027": el último día (en Yucatán) antes del fin.
function finTexto(k) {
  return new Date(finMs(k) - 1).toLocaleDateString("es-MX", { timeZone: "America/Merida", day: "numeric", month: "long", year: "numeric" });
}
function finInfo() {
  return { ganarHasta: finTexto("ganar"), canjeHasta: finTexto("canje"), ganarAbierto: ganarAbierto(), canjeAbierto: canjeAbierto() };
}
// Monedas de NEGOCIOS (ganar por envíos, destacado, premios de aliados):
// apagadas aunque las monedas estén prendidas. 18-dic-2026 el dueño decidió
// empezar solo con pasajeros y choferes. Se prende con PUNTOS_NEGOCIOS=1.
const negociosOn = () => isOn() && process.env.PUNTOS_NEGOCIOS === "1";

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
       WHERE p.kind = 'viaje' AND r.driver_id = ?
         AND ((p.owner_type = 'rider' AND p.owner_id = ?) OR (r.business_id IS NULL AND r.rider_phone = ?))
         AND date(p.created_at, '${LOCAL_OFFSET}') = ${LOCAL_TODAY}`
    )
    .get(driverId, rider.id, rider.phone);
  return row.n || 0;
}

async function give(db, ownerType, ownerId, rideId, amount, cap = PUNTOS.DAILY_CAP) {
  if ((await earnedToday(db, ownerType, ownerId)) >= cap) return 0;
  const r = await db
    .prepare("INSERT OR IGNORE INTO puntos_movimientos (owner_type, owner_id, ride_id, kind, amount) VALUES (?, ?, ?, 'viaje', ?)")
    .run(ownerType, ownerId, rideId, amount);
  return r.changes ? amount : 0;
}

// Se llama al completar el viaje (routes/rides.js). Nunca lanza error hacia
// afuera: el que llama lo envuelve en try/catch igual, por si acaso.
// Regresa lo que ganó cada uno: { rider, driver, business } (0 si no aplicó).
async function awardRide(db, rideId) {
  if (!isOn()) return { rider: 0, driver: 0, business: 0 };
  const r = await awardRideInner(db, rideId);
  // Ya se revisó (dio monedas o no aplicaba). Si algo falló arriba, se queda
  // en 0 y el repaso de cada hora lo vuelve a intentar.
  await db.prepare("UPDATE rides SET puntos_revisado = 1 WHERE id = ?").run(rideId);
  return r;
}

async function awardRideInner(db, rideId) {
  const none = { rider: 0, driver: 0, business: 0 };
  const ride = await db
    .prepare(
      `SELECT id, status, ride_type, service_kind, driver_id, rider_id, rider_phone, business_id, order_id,
         started_at_ms, completed_at, start_lat, start_lng, end_lat, end_lng, city, created_at FROM rides WHERE id = ?`
    )
    .get(rideId);
  if (!ride || ride.status !== "completado" || !ride.driver_id) return none;
  // Prueba sin costo (Tamulté, cities.js): sin cuota no hay Monedas.
  if (isFeeFreeRide(ride)) return none;
  // Terminó la promoción: cuenta la hora en que terminó el viaje (el repaso
  // de cada hora puede llegar después de medianoche para un viaje del 31-mar).
  const doneMs = Date.parse(String(ride.completed_at || "").replace(" ", "T") + "Z");
  if (!ganarAbierto(Number.isFinite(doneMs) ? doneMs : Date.now())) return none;
  if (!["pasaje", "domicilio", "mandado"].includes(ride.service_kind || "pasaje")) return none;
  if (viajeNoValido(ride)) return none;

  const driver = await db.prepare("SELECT id, phone, es_prueba, deleted_at FROM drivers WHERE id = ?").get(ride.driver_id);
  if (!driver || driver.es_prueba || driver.deleted_at) return none;
  // Envío que pidió un negocio: reglas propias (abajo).
  if (ride.business_id) return awardEnvio(db, ride, driver);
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
      business: 0,
    };
  });
}

// Envíos del negocio con el mismo chofer hoy (con monedas).
async function pairNegocioToday(db, businessId, driverId) {
  const row = await db
    .prepare(
      `SELECT COUNT(DISTINCT p.ride_id) AS n FROM puntos_movimientos p
       JOIN rides r ON r.id = p.ride_id
       WHERE p.kind = 'viaje' AND p.owner_type = 'business' AND p.owner_id = ? AND r.driver_id = ?
         AND date(p.created_at, '${LOCAL_OFFSET}') = ${LOCAL_TODAY}`
    )
    .get(businessId, driverId);
  return row.n || 0;
}

// Envío de un negocio entregado: chofer +10, negocio +5 y, si el cliente pidió
// por la app (hay pedido), el cliente +10. No gana nadie si el chofer es el
// mismo dueño del negocio (mismo teléfono) ni con cuentas de prueba; el cliente
// no gana si es el mismo dueño o el chofer.
async function awardEnvio(db, ride, driver) {
  const none = { rider: 0, driver: 0, business: 0 };
  const biz = await db
    .prepare(
      `SELECT b.id, b.status, b.active, r.id AS owner_id, r.phone AS owner_phone, r.es_prueba AS owner_prueba
       FROM businesses b JOIN riders r ON r.id = b.rider_id WHERE b.id = ?`
    )
    .get(ride.business_id);
  if (!biz || biz.status !== "aprobado" || Number(biz.active) !== 1 || biz.owner_prueba || biz.owner_phone === driver.phone) return none;
  let client = null;
  if (ride.order_id) {
    const o = await db.prepare("SELECT rider_id FROM business_orders WHERE id = ? AND business_id = ?").get(ride.order_id, biz.id);
    client = o ? await db.prepare("SELECT id, phone, es_prueba FROM riders WHERE id = ?").get(o.rider_id) : null;
    if (client && (client.es_prueba || client.id === biz.owner_id || client.phone === driver.phone || client.phone === biz.owner_phone)) client = null;
  }
  // Candados siempre en el mismo orden (negocio → cliente → chofer).
  return db.tx(async () => {
    await db.prepare("SELECT id FROM businesses WHERE id = ? FOR UPDATE").get(biz.id);
    if (client) await db.prepare("SELECT id FROM riders WHERE id = ? FOR UPDATE").get(client.id);
    await db.prepare("SELECT id FROM drivers WHERE id = ? FOR UPDATE").get(driver.id);
    if ((await pairNegocioToday(db, biz.id, driver.id)) >= PUNTOS.PAIR_CAP_NEGOCIO) return none;
    const out = {
      business: negociosOn() ? await give(db, "business", biz.id, ride.id, PUNTOS.NEGOCIO, PUNTOS.NEGOCIO_DAILY_CAP) : 0,
      driver: await give(db, "driver", driver.id, ride.id, PUNTOS.ENVIO),
      rider: 0,
    };
    if (client && (await pairToday(db, client, driver.id)) < PUNTOS.PAIR_CAP) {
      out.rider = await give(db, "rider", client.id, ride.id, PUNTOS.ENVIO);
    }
    return out;
  });
}

// --- Vencimiento: 3 meses sin usar la app ---
// "Usar la app" = ganar o canjear monedas (cualquier movimiento que no sea un vencimiento).
async function lastActivity(db, ownerType, ownerId) {
  const r = await db
    .prepare("SELECT MAX(created_at) AS at FROM puntos_movimientos WHERE owner_type = ? AND owner_id = ? AND kind <> 'vencidas'")
    .get(ownerType, ownerId);
  return r && r.at ? r.at : null;
}
function venceInfo(lastAt, balance) {
  if (!lastAt || !(balance > 0)) return null;
  const t = Date.parse(String(lastAt).replace(" ", "T") + "Z");
  if (!Number.isFinite(t)) return null;
  const at = new Date(t + PUNTOS.VENCE_DIAS * 86400000);
  return { at: at.toISOString().slice(0, 10), dias: Math.max(0, Math.ceil((at.getTime() - Date.now()) / 86400000)), meses: Math.round(PUNTOS.VENCE_DIAS / 30) };
}

const OWNER_PUSH = { rider: "/pasajero.html", driver: "/chofer.html" };
const OWNER_LOCK = { rider: "riders", driver: "drivers", business: "businesses" };
// Corre cada hora: avisa (una vez) a quien le faltan AVISO_DIAS o menos, y vence
// a quien ya pasó VENCE_DIAS. No vence si tiene un código de canje vivo.
async function vencerMonedas(db, push) {
  // Terminada la promoción (31-mar) ya no se avisa ni se vence: un viaje ya no
  // "salva" las monedas y lo que queda se canjea hasta el 30-abr.
  if (!isOn() || !ganarAbierto()) return { avisos: 0, vencidas: 0 };
  const owners = await db
    .prepare(
      `SELECT o.* FROM (
         SELECT owner_type, owner_id, SUM(amount) AS balance,
           MAX(CASE WHEN kind <> 'vencidas' THEN created_at END) AS last_at
         FROM puntos_movimientos GROUP BY owner_type, owner_id
         HAVING SUM(amount) > 0 AND MAX(CASE WHEN kind <> 'vencidas' THEN created_at END) < datetime('now', '-${Number(PUNTOS.VENCE_DIAS - PUNTOS.AVISO_DIAS)} days')
       ) o
       WHERE o.last_at < datetime('now', '-${Number(PUNTOS.VENCE_DIAS)} days')
          OR NOT EXISTS (SELECT 1 FROM puntos_avisos_vence a WHERE a.owner_type = o.owner_type AND a.owner_id = o.owner_id AND a.created_at > o.last_at)
       ORDER BY o.last_at
       LIMIT 2000`
    )
    .all();
  let avisos = 0, vencidas = 0;
  for (const o of owners) {
    const v = venceInfo(o.last_at, Number(o.balance));
    if (!v) continue;
    if (v.dias <= 0) {
      const vivo = await db
        .prepare("SELECT 1 AS x FROM puntos_canjes WHERE owner_type = ? AND owner_id = ? AND status = 'pendiente' AND expires_at >= datetime('now')")
        .get(o.owner_type, o.owner_id);
      if (vivo) continue;
      // Dentro de una transacción y revisando de nuevo: si justo ganó monedas, no se vence.
      const done = await db.tx(async () => {
        await db.prepare(`SELECT id FROM ${OWNER_LOCK[o.owner_type]} WHERE id = ? FOR UPDATE`).get(o.owner_id);
        const last = await lastActivity(db, o.owner_type, o.owner_id);
        const { bal } = await db.prepare("SELECT COALESCE(SUM(amount), 0) AS bal FROM puntos_movimientos WHERE owner_type = ? AND owner_id = ?").get(o.owner_type, o.owner_id);
        const again = venceInfo(last, Number(bal));
        if (!again || again.dias > 0) return false;
        await db.prepare("INSERT INTO puntos_movimientos (owner_type, owner_id, kind, amount) VALUES (?, ?, 'vencidas', ?)").run(o.owner_type, o.owner_id, -Number(bal));
        return true;
      });
      if (done) vencidas++;
      continue;
    }
    // Aviso: una sola vez por cada fecha de vencimiento, y solo si hay un celular
    // a dónde mandarlo (si no, lo ve dentro de la app al abrir "Mis monedas").
    if (!push) continue;
    const subs = o.owner_type === "business"
      ? await db.prepare("SELECT COUNT(*) AS n FROM business_push_subs WHERE business_id = ?").get(o.owner_id)
      : await db.prepare("SELECT COUNT(*) AS n FROM support_push_subs WHERE user_type = ? AND user_id = ?").get(o.owner_type, o.owner_id);
    if (!(Number(subs && subs.n) > 0)) continue;
    const r = await db
      .prepare("INSERT OR IGNORE INTO puntos_avisos_vence (owner_type, owner_id, vence_el) VALUES (?, ?, ?)")
      .run(o.owner_type, o.owner_id, v.at);
    if (!r.changes) continue;
    avisos++;
    const [y, m, d] = v.at.split("-").map(Number);
    const fecha = new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString("es-MX", { day: "numeric", month: "long", timeZone: "UTC" });
    const msg = {
      title: "🪙 Tus monedas MotoVecino se vencen pronto",
      body: `Tienes ${Number(o.balance)} monedas. Se vencen el ${fecha} si no usas la app. ${o.owner_type === "business" ? "Pide un envío" : "Haz un viaje"} y se quedan contigo.`,
      tag: `vence-${o.owner_type}-${o.owner_id}`,
    };
    const send = o.owner_type === "business"
      ? push.notifyBusiness(o.owner_id, msg)
      : push.notifySupport(o.owner_type, o.owner_id, { kind: "ayuda", url: OWNER_PUSH[o.owner_type], ...msg });
    await Promise.resolve(send).catch((e) => console.warn("[puntos] aviso vence:", e.message));
  }
  return { avisos, vencidas };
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
      `SELECT p.amount, p.kind, p.created_at AS createdAt, r.ride_type AS rideType, r.service_kind AS serviceKind,
         CASE WHEN r.business_id IS NOT NULL THEN 1 ELSE 0 END AS envio, pr.title AS premio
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
    dailyCap: ownerType === "business" ? PUNTOS.NEGOCIO_DAILY_CAP : PUNTOS.DAILY_CAP,
    perTrip: { moto: PUNTOS.MOTO, taxi: PUNTOS.TAXI, envio: PUNTOS.ENVIO, negocio: PUNTOS.NEGOCIO },
    vence: ganarAbierto() ? venceInfo(await lastActivity(db, ownerType, ownerId), balance) : null,
    venceMeses: Math.round(PUNTOS.VENCE_DIAS / 30),
    fin: finInfo(),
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
  const push = require("./push");
  setInterval(() => {
    repasoPuntos(db).catch((e) => console.error("[puntos] repaso", e.message));
    vencerMonedas(db, push).catch((e) => console.error("[puntos] vencer", e.message));
  }, 60 * 60 * 1000);
}

module.exports = { PUNTOS, isOn, negociosOn, ganarAbierto, canjeAbierto, finInfo, awardRide, summary, levelOf, viajeNoValido, metrosEntre, repasoPuntos, startPuntosRepaso, vencerMonedas, venceInfo };
