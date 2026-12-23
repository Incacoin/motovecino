const { WebSocketServer } = require("ws");
const url = require("node:url");
const proxyAddr = require("proxy-addr");
const db = require("./db");
const { driverSuspension } = require("./driverSuspend");
const { isRateLimited, recordFailedAttempt, clearAttempts } = require("./pinRateLimit");
const { recordError } = require("./errorAlerts");
const { photoUrls } = require("./photos");
const push = require("./push");
const livePos = require("./livePos");
const { mapCode } = require("./mapCode");
const { sameComisaria, sameCityForRide } = require("./cities");
const { MAX_MATCH_DISTANCE_KM, MAX_MATCH_DISTANCE_KM_TAXI, ABANDONED_AFTER_MIN_TAXI, TAXI_SEARCH_MS, TAXI_OFFER_TTL_SEC, DRIVER_STALE_SECONDS } = require("./constants");

// driverId -> WebSocket
const driverSockets = new Map();
// rideId -> Set<WebSocket>
const rideSubscribers = new Map();
// rideId -> Timeout (cuenta regresiva de "chofer desconectado" -> "chofer perdido")
const disconnectTimers = new Map();
// rideId -> Timeout (cuenta regresiva de "nadie ha aceptado el viaje")
const noDriverTimers = new Map();
// El chat solo existe entre el chofer y el pasajero de un viaje YA aceptado.
// Antes de aceptar no hay chat: el precio del taxi se negocia con las ofertas
// (quedan registradas y son la base de la comisión) y así nadie se pasa el
// número para arreglar el viaje por fuera de la app.
const CHAT_STATUSES = ["aceptado", "llegue", "en_curso"];
// «Avisar otra vez» del chofer: cada cuánto se deja (por viaje). Se borra
// sola: guardar unos cuantos números por viaje no pesa, y se limpia cada hora.
const NUDGE_EVERY_MS = 30 * 1000;
const lastNudge = new Map();
// «Ya voy» del pasajero: igual, uno cada tanto por viaje. Algo más corto
// que el del chofer, para que al «Avisar otra vez» sí pueda volver a contestar.
const COMING_EVERY_MS = 20 * 1000;
const lastComing = new Map();
setInterval(() => {
  const cutoff = Date.now() - 3600 * 1000;
  for (const m of [lastNudge, lastComing]) for (const [id, at] of m) if (at < cutoff) m.delete(id);
}, 3600 * 1000).unref();

// Tapa los números de teléfono en el chat (7 o más dígitos seguidos, aunque
// vengan separados por espacios, guiones, puntos o paréntesis) para que el
// viaje no se arregle por fuera de la app. Precios ($200) o calles (Calle 41)
// no llegan a 7 dígitos y pasan tal cual.
function maskPhones(text) {
  return text.replace(/\+?\d(?:[\s.\-()]*\d){6,}/g, (m) => m.replace(/\d/g, "•"));
}

// Ventana de gracia antes de avisarle al pasajero que el chofer no vuelve.
// Cubre un parpadeo normal de señal (el chofer reconecta solo, en ~2s) sin
// alarmar al pasajero de más; si pasa esto, algo de verdad se cayó.
const DISCONNECT_GRACE_MS = 20000;

// Cuánto esperar después de crear un viaje antes de avisarle al pasajero que
// no hay choferes disponibles. Si se queda "buscando" más de esto sin que
// nadie lo acepte, probablemente no hay oferta suficiente en ese momento.
const NO_DRIVER_GRACE_MS = 60000;

// El taxi negocia por ofertas (ver rides.js /offer), así que busca más tiempo;
// igual el motocarro con "Propón tu precio" (Progreso).
function searchWindowMs(rideType, hasOffer) {
  return rideType === "taxi" || hasOffer ? TAXI_SEARCH_MS : NO_DRIVER_GRACE_MS;
}
// Viaje agendado sin chofer confirmado (routes/bookings.js): sale 10 min antes
// de la hora y se busca hasta 5 min después, para no cancelarlo antes de la
// hora que pidió el pasajero.
const BOOKING_SEARCH_MS = 15 * 60 * 1000;

// Si un pasajero o chofer se quedó a medias (app cerrada, celular apagado,
// etc.) con un viaje ya asignado, se da por abandonado tras esto — mismo
// límite que usaba antes la limpieza perezosa de GET /rides/:id.
const ABANDONED_AFTER_MIN = 60;

// Cada cuánto revisa el barrido de viajes vencidos (ver sweepStaleRides).
const SWEEP_INTERVAL_MS = 30000;

// Un chofer normalmente solo tiene un viaje activo a la vez, pero si su app se
// recargó a medio viaje (pantalla apagada, refresh) el viaje viejo se queda
// "aceptado" en la base aunque el chofer ya siga con otro. ORDER BY id DESC
// asegura que siempre agarremos el viaje que el chofer está atendiendo de
// verdad (el más reciente), no un viaje fantasma abandonado.
// Corre algo "por su cuenta" (un timer, un mensaje del socket): si falla, se
// anota en el registro y ya — no hay petición a la que contestarle el error.
function bg(label, promise) {
  promise.catch((err) => {
    console.error(`[${label}] error:`, err);
    recordError(`en vivo (${label})`, err);
  });
}

async function activeRideForDriver(driverId) {
  return await db
    .prepare(
      "SELECT id, driver_disconnected_at FROM rides WHERE driver_id = ? AND status IN ('aceptado', 'llegue', 'en_curso') ORDER BY id DESC LIMIT 1"
    )
    .get(driverId);
}

// Cada ubicación necesita saber si el chofer trae viaje (para mandársela al
// pasajero). Preguntarle a la base cada 1-3 s por chofer era la otra mitad de
// la carga; se recuerda unos segundos. Al aceptar un viaje, el pasajero
// empieza a ver al chofer moverse a lo mucho ACTIVE_RIDE_TTL_MS después (ya
// recibe su posición inicial con los datos del chofer).
const ACTIVE_RIDE_TTL_MS = 5000;
const activeRideCache = new Map(); // driverId -> { ride, at }
async function activeRideForLocation(driverId) {
  const hit = activeRideCache.get(driverId);
  if (hit && Date.now() - hit.at < ACTIVE_RIDE_TTL_MS) return hit.ride;
  const ride = await activeRideForDriver(driverId);
  activeRideCache.set(driverId, { ride, at: Date.now() });
  return ride;
}

async function handleDriverDisconnected(driverId) {
  const ride = await activeRideForDriver(driverId);
  if (!ride) return;

  await db.prepare("UPDATE rides SET driver_disconnected_at = datetime('now') WHERE id = ?").run(ride.id);
  notifyRide(ride.id, "driver_disconnected", {});

  const timer = setTimeout(() => bg("driver_lost", (async () => {
    disconnectTimers.delete(ride.id);
    const current = await db
      .prepare("SELECT status, driver_disconnected_at FROM rides WHERE id = ?")
      .get(ride.id);
    const stillStuck =
      current &&
      ["aceptado", "llegue", "en_curso"].includes(current.status) &&
      current.driver_disconnected_at &&
      !driverSockets.has(driverId);
    if (stillStuck) notifyRide(ride.id, "driver_lost", {});
  })()), DISCONNECT_GRACE_MS);
  disconnectTimers.set(ride.id, timer);
}

async function handleDriverReconnected(driverId) {
  const ride = await activeRideForDriver(driverId);
  if (!ride || !ride.driver_disconnected_at) return;

  await db.prepare("UPDATE rides SET driver_disconnected_at = NULL WHERE id = ?").run(ride.id);
  const timer = disconnectTimers.get(ride.id);
  if (timer) {
    clearTimeout(timer);
    disconnectTimers.delete(ride.id);
  }
  notifyRide(ride.id, "driver_reconnected", {});
}

function startNoDriverTimer(rideId, rideType, hasOffer, fromBooking = false) {
  const timer = setTimeout(() => bg("no_driver", (async () => {
    noDriverTimers.delete(rideId);
    // Solo si sigue buscando EN ESTE INSTANTE: si un chofer lo aceptó justo
    // antes, no se toca.
    const result = await db.prepare(
      "UPDATE rides SET status = 'cancelado', updated_at = datetime('now'), cancelled_by = 'system', cancel_reason = 'Nadie lo tomó a tiempo' WHERE id = ? AND status = 'buscando'"
    ).run(rideId);
    if (result.changes === 0) return;
    await closeOpenOffers(rideId, "cerrada");
    notifyRide(rideId, "no_drivers_available", {});
    broadcastRideRemoved(rideId);
  })()), fromBooking ? BOOKING_SEARCH_MS : searchWindowMs(rideType, hasOffer));
  noDriverTimers.set(rideId, timer);
}

function clearNoDriverTimer(rideId) {
  const timer = noDriverTimers.get(rideId);
  if (timer) {
    clearTimeout(timer);
    noDriverTimers.delete(rideId);
  }
}

// Cierra solo, sin que nadie tenga que pedirlo, cualquier viaje que ya se
// pasó de su tiempo — antes esto dependía de que alguien siguiera
// consultando ese viaje específico (GET /rides/:id) o de un setTimeout en
// memoria que se borra cada vez que el servidor reinicia (cada deploy).
// Un pasajero que pide un viaje y cierra la app sin cancelar dejaba el
// viaje "buscando" para siempre — y con notifyPendingRides ahora activo,
// ese viaje fantasma se le podía ofrecer a cualquier chofer que se
// conectara días después. Este barrido corre solo mientras el proceso esté
// vivo, sin depender de que nadie lo dispare.
// Si un barrido tarda más que el intervalo (base lenta), no se encima otro.
let sweeping = false;

async function sweepStaleRides() {
  if (sweeping) return;
  sweeping = true;
  try {
    const stuckSearching = await db
      .prepare(
        "SELECT id FROM rides WHERE status = 'buscando' AND (julianday('now') - julianday(created_at)) * 86400000 > CASE WHEN booking_id IS NOT NULL THEN CAST(? AS double precision) WHEN ride_type = 'taxi' OR offer_price IS NOT NULL THEN CAST(? AS double precision) ELSE CAST(? AS double precision) END"
      )
      .all(BOOKING_SEARCH_MS, TAXI_SEARCH_MS, NO_DRIVER_GRACE_MS);
    for (const ride of stuckSearching) {
      const result = await db.prepare(
        "UPDATE rides SET status = 'cancelado', updated_at = datetime('now'), cancelled_by = 'system', cancel_reason = 'Nadie lo tomó a tiempo' WHERE id = ? AND status = 'buscando'"
      ).run(ride.id);
      if (result.changes === 0) continue; // un chofer lo tomó justo ahora
      clearNoDriverTimer(ride.id);
      await closeOpenOffers(ride.id, "cerrada");
      notifyRide(ride.id, "no_drivers_available", {});
      broadcastRideRemoved(ride.id);
    }

    // Contraofertas de taxi que el pasajero no contestó a tiempo.
    const expiredOffers = await db
      .prepare(
        "SELECT id, ride_id, driver_id FROM ride_offers WHERE status = 'pendiente' AND (julianday('now') - julianday(created_at)) * 86400 > ?"
      )
      .all(TAXI_OFFER_TTL_SEC);
    for (const offer of expiredOffers) {
      const result = await db.prepare("UPDATE ride_offers SET status = 'vencida', responded_at = datetime('now') WHERE id = ? AND status = 'pendiente'").run(offer.id);
      if (result.changes === 0) continue; // el pasajero la contestó justo ahora
      notifyDriver(offer.driver_id, "offer_closed", { rideId: offer.ride_id, offerId: offer.id, reason: "vencida" });
      notifyRide(offer.ride_id, "offer_removed", { offerId: offer.id });
    }

    // Se mide desde updated_at (el último cambio de estado real), no desde
    // created_at — un viaje largo que sigue avanzando de verdad (aceptado ->
    // llegue -> en_curso, cada paso resetea updated_at) nunca debe cancelarse
    // solo por llevar mucho tiempo pedido; lo que importa es que lleve mucho
    // tiempo SIN AVANZAR.
    // El taxi foráneo tiene más margen (ver ABANDONED_AFTER_MIN_TAXI): solo
    // llegar a una comisaría a ~50 km, esperando antes el anticipo, puede
    // pasar de una hora sin que el viaje cambie de estado.
    const stuckActive = await db
      .prepare(
        `SELECT id, driver_id, ride_type FROM rides WHERE status IN ('aceptado', 'llegue', 'en_curso')
           AND (julianday('now') - julianday(updated_at)) * 24 * 60 > CASE WHEN ride_type = 'taxi' THEN CAST(? AS double precision) ELSE CAST(? AS double precision) END`
      )
      .all(ABANDONED_AFTER_MIN_TAXI, ABANDONED_AFTER_MIN);
    for (const ride of stuckActive) {
      const limitMin = ride.ride_type === "taxi" ? ABANDONED_AFTER_MIN_TAXI : ABANDONED_AFTER_MIN;
      // Solo si sigue activo EN ESTE INSTANTE (el chofer pudo completarlo justo
      // entre la consulta de arriba y esta).
      const result = await db.prepare(
        "UPDATE rides SET status = 'cancelado', updated_at = datetime('now'), cancelled_by = 'system', cancel_reason = ? WHERE id = ? AND status IN ('aceptado', 'llegue', 'en_curso')"
      ).run(`Abandonado automáticamente tras ${limitMin} min sin avanzar`, ride.id);
      if (result.changes === 0) continue;
      if (ride.driver_id) {
        await db.prepare("UPDATE drivers SET status = 'disponible' WHERE id = ?").run(ride.driver_id);
        notifyDriver(ride.driver_id, "ride_cancelled", { rideId: ride.id });
      }
      clearDisconnectTimer(ride.id);
      clearNoDriverTimer(ride.id);
      // El pasajero escucha "status_change" (igual que /cancel y el resto
      // del ciclo de vida del viaje), no "ride_cancelled" — ese tipo es solo
      // para el canal del chofer. Mandar el equivocado aquí dejaba al
      // pasajero pegado en la pantalla de viaje activo para siempre.
      notifyRide(ride.id, "status_change", { status: "cancelado" });
    }
  } catch (err) {
    // Un error aquí (ej. la base ocupada un instante) no debe tumbar todo el
    // servidor — este intervalo corre para siempre en segundo plano, sin la
    // red de seguridad que Express ya le da a las rutas normales.
    console.error("[sweepStaleRides] error:", err);
  } finally {
    sweeping = false;
  }
}

// IP real de quien se conecta, con las mismas reglas de proxy (Cloudflare)
// que usa Express para req.ip — así el límite de intentos de PIN cuenta igual
// aquí que en las rutas REST.
let trustProxy = null;
function clientIp(req) {
  return trustProxy ? proxyAddr(req, trustProxy) : req.socket.remoteAddress;
}

// Una app vieja con un PIN que ya no sirve (se lo cambiaron o lo dieron de
// baja) reintenta cada 2 s con el mismo PIN: eso cuenta como UN intento, no
// uno por reintento — si no, en 30 s bloqueaba la IP (que en México suelen
// compartir varios celulares). Probar PINs distintos sí cuenta cada uno.
const recentFailed = new Map(); // "ip|driverId|pin" -> vence (ms)
const FAILED_REPEAT_MS = 15 * 60 * 1000;
function recordDriverFailure(ip, driverId, pin) {
  const now = Date.now();
  const key = `${ip}|${driverId}|${pin}`;
  if ((recentFailed.get(key) || 0) > now) return;
  if (recentFailed.size > 5000) {
    for (const [k, until] of recentFailed) if (until <= now) recentFailed.delete(k);
  }
  recentFailed.set(key, now + FAILED_REPEAT_MS);
  recordFailedAttempt(ip, { driverId, pin });
}

// Código del mapa (mapCode.js) que tiene cada chofer conectado. Solo se le
// manda de nuevo cuando cambia (a medianoche de Yucatán).
function sendMapCode(ws, driverId) {
  const code = mapCode(driverId);
  if (ws.mvMapCode === code) return;
  ws.mvMapCode = code;
  send(ws, "map_code", { code });
}
function sendMapCodes() {
  for (const [driverId, ws] of driverSockets) sendMapCode(ws, driverId);
}

function attach(httpServer, trustFn) {
  trustProxy = trustFn || null;
  const wss = new WebSocketServer({ server: httpServer, path: "/ws" });
  setInterval(sweepStaleRides, SWEEP_INTERVAL_MS);
  setInterval(sendMapCodes, 30 * 1000).unref();

  wss.on("connection", (ws, req) => {
    // Revisar el PIN/token en la base toma unos milisegundos; lo que mande el
    // celular mientras (la app del chofer manda "disponible" y su ubicación
    // apenas abre la conexión) se guarda y se procesa en orden después.
    const early = [];
    const keepEarly = (raw) => early.push(raw);
    ws.on("message", keepEarly);
    bg("ws", setupConnection(ws, req, early, keepEarly));
  });

  return wss;
}

// Procesa los mensajes de un socket uno por uno, en el orden en que llegaron
// (ubicación y luego "disponible" no deben pisarse entre sí).
function serialHandler(label, handle) {
  let queue = Promise.resolve();
  return (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    queue = queue.then(() => handle(msg)).catch((err) => {
      console.error(`[${label}] error:`, err);
      recordError(`en vivo (${label})`, err);
    });
  };
}

// Un id que no es entero positivo de Postgres (ej. 14 dígitos) hacía tronar
// la consulta y la conexión se quedaba abierta colgando: se rechaza antes.
const validId = (n) => Number.isInteger(n) && n > 0 && n <= 2147483647;

async function setupConnection(ws, req, early, keepEarly) {
  const { query } = url.parse(req.url, true);

  if (query.role === "driver") {
    const driverId = Number(query.driverId);
    // 23-oct: sin este límite, la conexión en vivo dejaba probar PINs sin
    // tope (ids consecutivos + PIN de 4 dígitos) aunque las rutas REST sí lo
    // tuvieran. Comparte el contador por IP de pinRateLimit.js.
    const ip = clientIp(req);
    if (isRateLimited(ip, { driverId: query.driverId })) {
      ws.close(4029, "too many attempts");
      return;
    }
    // El id de chofer es consecutivo y adivinable — sin exigir también su
    // PIN (igual que cualquier ruta REST de chofer), cualquiera podía
    // conectarse "como" otro chofer sin credenciales: mandar su ubicación
    // falsa, tumbarle la sesión real, o escribirle a sus pasajeros.
    const driver = validId(driverId) && query.pin
      ? await db.prepare("SELECT id FROM drivers WHERE id = ? AND pin = ? AND deleted_at IS NULL").get(driverId, query.pin)
      : null;
    if (!driver) {
      recordDriverFailure(ip, query.driverId, query.pin);
      ws.close(4004, "unknown driver");
      return;
    }
    clearAttempts(ip);
    // Se desconectó mientras se revisaba el PIN: no hay nada que abrir.
    if (ws.readyState !== ws.OPEN) return;

    const existing = driverSockets.get(driverId);
    if (existing && existing.readyState === existing.OPEN) {
      existing.close(4001, "logged in elsewhere");
    }

    driverSockets.set(driverId, ws);
    notePeak();

    ws.on("close", () => {
      if (driverSockets.get(driverId) === ws) {
        driverSockets.delete(driverId);
        activeRideCache.delete(driverId);
        bg("driver_close", (async () => {
          await db.prepare(
            "UPDATE drivers SET status = 'offline' WHERE id = ?"
          ).run(driverId);
          await db.prepare(
            "UPDATE driver_activity_log SET disconnected_at = datetime('now') WHERE driver_id = ? AND disconnected_at IS NULL"
          ).run(driverId);
          await handleDriverDisconnected(driverId);
        })());
      }
    });

    await handleDriverReconnected(driverId);

    // Cierra cualquier sesión que se haya quedado abierta (el socket
    // viejo de "logged in elsewhere" todavía no dispara su 'close', o el
    // servidor se reinició con el chofer conectado) antes de abrir una
    // nueva, para que nunca queden dos sesiones abiertas a la vez ni una
    // colgada para siempre.
    await db.prepare(
      "UPDATE driver_activity_log SET disconnected_at = datetime('now') WHERE driver_id = ? AND disconnected_at IS NULL"
    ).run(driverId);
    await db.prepare("INSERT INTO driver_activity_log (driver_id) VALUES (?)").run(driverId);

    // Su código del mapa de choferes libres (mapCode.js), para que su app no
    // lo pinte a él mismo. Cambia a medianoche: sendMapCodes() (cada 30 s) se
    // lo vuelve a mandar aunque esté parado y su GPS no mande nada.
    sendMapCode(ws, driverId);

    // Suspendido desde el panel (driverSuspend.js): su app enseña el aviso.
    const susp = await driverSuspension(driverId);
    if (susp) send(ws, "suspended", susp);

    const onMessage = serialHandler("driver_ws", async (msg) => {
      if (msg.type === "location") {
        const { lat, lng } = msg;
        // Al pizarrón (memoria); a la base pasa en lote (ver livePos.js).
        livePos.set(driverId, Number(lat), Number(lng));

        const activeRide = await activeRideForLocation(driverId);
        if (activeRide) {
          notifyRide(activeRide.id, "driver_location", { lat, lng });
        }
      } else if (msg.type === "status" && msg.status === "disponible" && await driverSuspension(driverId)) {
        // Suspendido: no se pone disponible ni recibe solicitudes.
        await db.prepare("UPDATE drivers SET status = 'offline' WHERE id = ?").run(driverId);
        await push.setWantsRides(driverId, false);
        send(ws, "suspended", await driverSuspension(driverId));
      } else if (msg.type === "status") {
        // Con un viaje en curso el chofer sigue "en_viaje" aunque su app mande
        // "disponible" (se reconectó, o la reabrió): si no, aparecía libre en
        // el mapa y le llegaban solicitudes de otros pasajeros a media carrera.
        const status =
          msg.status === "disponible" && (await activeRideForDriver(driverId)) ? "en_viaje" : msg.status;
        await db.prepare("UPDATE drivers SET status = ? WHERE id = ?").run(
          status,
          driverId
        );
        if (status === "disponible") await notifyPendingRides(driverId);
        // "Disponible" = quiere trabajar (le siguen llegando avisos push
        // aunque cierre la app); "offline" mandado a propósito = ya terminó.
        if (msg.status === "disponible") await push.setWantsRides(driverId, true);
        else if (msg.status === "offline") await push.setWantsRides(driverId, false);
      } else if (msg.type === "wants_rides") {
        // Suspendido: no vuelve a pedir avisos.
        await push.setWantsRides(driverId, !!msg.on && !(await driverSuspension(driverId)));
      } else if (msg.type === "nudge") {
        // «Avisar otra vez» (10-dic): el chofer ya llegó y el pasajero no sale.
        // Le vuelve a sonar la pantalla verde y le llega otro push. Máximo uno
        // cada NUDGE_EVERY_MS por viaje, para que no sea una alarma sin fin.
        const ride = await db
          .prepare("SELECT id FROM rides WHERE driver_id = ? AND status = 'llegue' ORDER BY id DESC LIMIT 1")
          .get(driverId);
        if (!ride) return;
        const last = lastNudge.get(ride.id) || 0;
        if (Date.now() - last < NUDGE_EVERY_MS) {
          send(ws, "nudge_wait", { rideId: ride.id, inMs: NUDGE_EVERY_MS - (Date.now() - last) });
          return;
        }
        lastNudge.set(ride.id, Date.now());
        notifyRide(ride.id, "driver_nudge", {});
        send(ws, "nudge_sent", { rideId: ride.id });
      } else if (msg.type === "chat" && typeof msg.text === "string" && msg.text.trim()) {
        const text = maskPhones(msg.text.trim().slice(0, 300));
        const ride = await activeRideForDriver(driverId);
        // activeRideForDriver ya filtra aceptado/llegue/en_curso.
        if (ride) {
          notifyRide(ride.id, "chat", { text, rideId: ride.id });
        }
      }
    });
    ws.off("message", keepEarly);
    ws.on("message", onMessage);
    for (const raw of early) onMessage(raw);
    return;
  }

  if (query.role === "rider") {
    const rideId = Number(query.rideId);
    // Mismo motivo que el rol "driver": el rideId es consecutivo. El token
    // (ver db.js/rides.js) es lo que de verdad limita esto a quien de
    // verdad tiene el viaje o recibió el enlace "Compartir", no a
    // cualquiera que pruebe ids seguidos.
    const ride = validId(rideId) && query.t
      ? await db.prepare("SELECT id FROM rides WHERE id = ? AND share_token = ?").get(rideId, query.t)
      : null;
    if (!ride) {
      ws.close(4004, "unknown ride");
      return;
    }
    if (ws.readyState !== ws.OPEN) return;

    if (!rideSubscribers.has(rideId)) rideSubscribers.set(rideId, new Set());
    rideSubscribers.get(rideId).add(ws);
    ws.on("close", () => {
      rideSubscribers.get(rideId)?.delete(ws);
    });

    const onMessage = serialHandler("rider_ws", async (msg) => {
      // La app del pasajero avisa si está en pantalla: a ESE celular no se le
      // manda push mientras tanto (ya lo está viendo, y Chrome se queja si
      // llega un push que no muestra nada). Va por celular, no por viaje, para
      // que a la familia le siga llegando aunque el pasajero tenga la app abierta.
      if (msg.type === "visible") {
        ws.visible = !!msg.on;
        ws.pushEndpoint = typeof msg.endpoint === "string" ? msg.endpoint.slice(0, 1000) : null;
        return;
      }
      // «Ya voy» (10-dic): el pasajero vio la pantalla verde de «Tu chofer ya
      // llegó». El chofer ve «María ya va saliendo». Solo con el chofer esperando.
      if (msg.type === "coming") {
        const current = await db.prepare("SELECT driver_id, status FROM rides WHERE id = ?").get(rideId);
        // Máximo uno cada COMING_EVERY_MS por viaje: el chofer no debe recibir
        // una alarma si alguien aprieta «Ya voy» muchas veces.
        const last = lastComing.get(rideId) || 0;
        if (current?.driver_id && current.status === "llegue" && Date.now() - last >= COMING_EVERY_MS) {
          lastComing.set(rideId, Date.now());
          notifyDriver(current.driver_id, "rider_coming", { rideId });
        }
        return;
      }
      if (msg.type === "chat" && typeof msg.text === "string" && msg.text.trim()) {
        const current = await db.prepare("SELECT driver_id, status FROM rides WHERE id = ?").get(rideId);
        if (current?.driver_id && CHAT_STATUSES.includes(current.status)) {
          notifyDriver(current.driver_id, "chat", { text: maskPhones(msg.text.trim().slice(0, 300)), rideId });
        }
      }
    });
    ws.off("message", keepEarly);
    ws.on("message", onMessage);
    for (const raw of early) onMessage(raw);
    return;
  }

  ws.close(4000, "missing role");
}

// ---- Medidor del servidor (25-oct) ----
// Cuántos choferes tienen la app abierta AHORA en todo el servidor (todas las
// zonas, cuentas de prueba incluidas: es la carga real). La prueba de carga
// del 13-oct aguantó 500 motos en viaje sin errores con la base de $6; arriba
// de ~300 toca subir el plan de la base. El récord del día vive en memoria
// (se reinicia si el servidor se reinicia).
let peak = { day: null, n: 0, at: null };
const mxDay = () => new Date(Date.now() - 6 * 3600 * 1000).toISOString().slice(0, 10);
function notePeak() {
  const day = mxDay();
  if (peak.day !== day) peak = { day, n: 0, at: null };
  if (driverSockets.size > peak.n) peak = { day, n: driverSockets.size, at: new Date().toISOString() };
}

async function liveCapacity() {
  notePeak();
  const rows = await db
    .prepare(
      `SELECT status, COUNT(*) AS n FROM drivers
       WHERE deleted_at IS NULL
         AND (status = 'en_viaje' OR (status = 'disponible' AND last_seen >= datetime('now', '-${DRIVER_STALE_SECONDS} seconds')))
       GROUP BY status`
    )
    .all();
  const byStatus = Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
  let ridersWatching = 0;
  for (const set of rideSubscribers.values()) ridersWatching += set.size;
  return {
    driversConnected: driverSockets.size,
    available: byStatus.disponible || 0,
    inRide: byStatus.en_viaje || 0,
    ridersWatching,
    peakToday: peak.n,
    peakAt: peak.at,
    warnAt: 300,
    testedOk: 500,
  };
}

function send(ws, type, payload) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify({ type, payload }));
  }
}

function notifyRide(rideId, type, payload) {
  const clients = rideSubscribers.get(rideId);
  const onScreen = new Set();
  if (clients) {
    for (const ws of clients) {
      send(ws, type, payload);
      if (ws.visible && ws.pushEndpoint) onScreen.add(ws.pushEndpoint);
    }
  }
  // Y al celular del pasajero si activó los avisos (app cerrada o pantalla
  // apagada). Si algo falla con los avisos, el viaje sigue igual. No se
  // espera: el WebSocket ya salió y la ruta puede contestar de inmediato.
  push.notifyRider(rideId, type, payload, onScreen).catch((e) => {
    console.warn("[push] no se pudo avisar al pasajero:", e.message);
  });
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// El chofer que de verdad toma el viaje recibe el teléfono completo del
// pasajero en la respuesta de /accept — este aviso es solo para que decida
// si le conviene aceptar, no hace falta el teléfono todavía, y mandárselo a
// varios choferes cercanos que ni siquiera van a tomar ese viaje era exponer
// el número de alguien a desconocidos de más.
// Lo que mandamos a los choferes de una solicitud: sin teléfono del
// pasajero, sin la clave de entrega del domicilio ni el token del viaje
// (con él se podría leer la clave), y sin fotos de comprobantes.
function omitRiderPhone(ride) {
  const { rider_phone, delivery_code, share_token, delivery_photo, deposit_receipt, ...rest } = ride;
  return { ...rest, delivery_code_required: !!delivery_code, waitingSec: waitingSecOf(ride) };
}

// Cuántos segundos lleva el pasajero esperando (22-dic-2026, «Esperando hace
// X min» en la solicitud del chofer). Se mide con el reloj del servidor y se
// manda ya calculado: así un celular con la hora mal no muestra «hace 3 horas».
function waitingSecOf(ride) {
  const t = ride && ride.created_at ? Date.parse(String(ride.created_at).replace(" ", "T") + "Z") : NaN;
  return Number.isFinite(t) ? Math.max(0, Math.round((Date.now() - t) / 1000)) : 0;
}

async function broadcastNewRide(ride) {
  const rideType = ride.ride_type === "taxi" ? "taxi" : "moto";
  const maxDistance = rideType === "taxi" ? MAX_MATCH_DISTANCE_KM_TAXI : MAX_MATCH_DISTANCE_KM;
  const available = await db
    .prepare(
      "SELECT id, lat, lng, city, zone FROM drivers WHERE status = 'disponible' AND vehicle_type = ? AND suspended_at IS NULL AND (cooldown_until IS NULL OR cooldown_until <= datetime('now'))"
    )
    .all(rideType);
  const payload = omitRiderPhone(ride);
  for (const driver of available) {
    livePos.overlay(driver);
    if (driver.lat == null || driver.lng == null) continue;
    const distanceKm = haversineKm(ride.pickup_lat, ride.pickup_lng, driver.lat, driver.lng);
    if (distanceKm > maxDistance) continue;
    if (!sameCityForRide(ride.ride_type, ride.city, driver.city)) continue;
    if (!sameComisaria(ride.city, ride.pickup_lat, ride.pickup_lng, driver.lat, driver.lng, driver.zone)) continue;
    const ws = driverSockets.get(driver.id);
    if (ws) send(ws, "new_ride", payload);
  }
  // Y a los que quieren trabajar pero tienen la app cerrada o la pantalla
  // apagada. Si algo falla con los avisos, el viaje se pide igual.
  push.notifyNewRide(ride).catch((e) => {
    console.warn("[push] no se pudo avisar:", e.message);
  });
}

// Un chofer que se marca disponible (o reconecta) DESPUÉS de que ya se creó
// un viaje nunca se enteraba de él — broadcastNewRide solo avisa una vez, al
// momento de crear el viaje. Esto lo pone al día con lo que ya está
// esperando chofer y sigue dentro de su alcance real.
async function notifyPendingRides(driverId) {
  const driver = await db
    .prepare(
      "SELECT id, lat, lng, vehicle_type, city, zone FROM drivers WHERE id = ? AND status = 'disponible' AND suspended_at IS NULL AND (cooldown_until IS NULL OR cooldown_until <= datetime('now'))"
    )
    .get(driverId);
  livePos.overlay(driver);
  if (!driver || driver.lat == null || driver.lng == null) return;
  const ws = driverSockets.get(driverId);
  if (!ws) return;

  const pending = await db
    .prepare(
      "SELECT * FROM rides WHERE status = 'buscando' AND ride_type = ? AND (julianday('now') - julianday(created_at)) * 86400000 <= CASE WHEN booking_id IS NOT NULL THEN CAST(? AS double precision) WHEN ride_type = 'taxi' OR offer_price IS NOT NULL THEN CAST(? AS double precision) ELSE CAST(? AS double precision) END"
    )
    .all(driver.vehicle_type, BOOKING_SEARCH_MS, TAXI_SEARCH_MS, NO_DRIVER_GRACE_MS);
  const maxDistance = driver.vehicle_type === "taxi" ? MAX_MATCH_DISTANCE_KM_TAXI : MAX_MATCH_DISTANCE_KM;
  for (const ride of pending) {
    const distanceKm = haversineKm(ride.pickup_lat, ride.pickup_lng, driver.lat, driver.lng);
    if (distanceKm > maxDistance) continue;
    if (!sameCityForRide(ride.ride_type, ride.city, driver.city)) continue;
    if (!sameComisaria(ride.city, ride.pickup_lat, ride.pickup_lng, driver.lat, driver.lng, driver.zone)) continue;
    const riderRow = await db.prepare("SELECT id, photo FROM riders WHERE phone = ?").get(ride.rider_phone);
    const { trips } = await db
      .prepare("SELECT COUNT(*) AS trips FROM rides WHERE rider_phone = ? AND status = 'completado'")
      .get(ride.rider_phone);
    send(ws, "new_ride", { ...omitRiderPhone(ride), riderTripCount: trips, riderPhoto: riderRow ? photoUrls("r", riderRow.id, riderRow.photo).photo : null });
  }
}

function broadcastRideTaken(rideId, winningDriverId) {
  for (const [driverId, ws] of driverSockets) {
    if (driverId !== winningDriverId) send(ws, "ride_taken", { rideId });
  }
}

function broadcastRideRemoved(rideId) {
  for (const ws of driverSockets.values()) send(ws, "ride_taken", { rideId });
}

function notifyDriver(driverId, type, payload) {
  const ws = driverSockets.get(driverId);
  if (ws) send(ws, type, payload);
}

function clearDisconnectTimer(rideId) {
  const timer = disconnectTimers.get(rideId);
  if (timer) {
    clearTimeout(timer);
    disconnectTimers.delete(rideId);
  }
}

// Cierra las contraofertas que sigan pendientes en ese viaje (el pasajero
// aceptó otra, canceló, o se venció la búsqueda) y le avisa a cada chofer
// para que su tarjeta deje de decir "esperando al pasajero".
async function closeOpenOffers(rideId, newStatus, exceptOfferId) {
  const open = await db
    .prepare("SELECT id, driver_id FROM ride_offers WHERE ride_id = ? AND status = 'pendiente' AND id != ?")
    .all(rideId, exceptOfferId || 0);
  for (const offer of open) {
    const result = await db
      .prepare("UPDATE ride_offers SET status = ?, responded_at = datetime('now') WHERE id = ? AND status = 'pendiente'")
      .run(newStatus, offer.id);
    if (result.changes === 0) continue;
    notifyDriver(offer.driver_id, "offer_closed", { rideId, offerId: offer.id, reason: newStatus });
  }
}

module.exports = {
  attach,
  ABANDONED_AFTER_MIN,
  notifyRide,
  broadcastNewRide,
  broadcastRideTaken,
  broadcastRideRemoved,
  notifyDriver,
  clearDisconnectTimer,
  startNoDriverTimer,
  clearNoDriverTimer,
  closeOpenOffers,
  liveCapacity,
  maskPhones,
};
