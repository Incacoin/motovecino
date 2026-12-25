const crypto = require("node:crypto");
const express = require("express");
const db = require("../db");
const livePos = require("../livePos");
const realtime = require("../realtime");
const { grupoParaPasajero } = require("../agrupaciones");
const { colorParaPasajero } = require("../colores");
const { resolveCity, DEFAULT_CITY_ID, isWithinServiceRadius, getCityById, zoneAt, rideCityAt, sameCityForRide, cityMinOffer, motoReachesDest, serviceFeeFor } = require("../cities");
const { haversineKm } = require("../geo");

// Si el celular de quien pide está a más de esto del punto de encuentro, al
// chofer le sale "Pedido desde lejos" para que confirme por el chat antes de
// ir. No bloquea: pedir para la familia desde otro lado es un uso real.
const FAR_REQUEST_KM = 10;
const { isRateLimited, recordFailedAttempt, clearAttempts, RATE_LIMIT_MESSAGE } = require("../pinRateLimit");
const { photoUrls } = require("../photos");
const { ABANDONED_AFTER_MIN_TAXI, TAXI_OFFER_TTL_SEC, MOTO_OFFER_MAX_UP, TAXI_OFFER_MAX_UP } = require("../constants");
const { suggestTaxiFare } = require("../taxiFares");
const { driverEarnings, LOCAL_DONE_DATE, LOCAL_TODAY } = require("../earnings");
const { awardRide } = require("../puntos");
const { aplicarViajeSinCuota, usarViajeSinCuota } = require("../puntosPremios");
const { checkReferralReward } = require("../referrals");
const { checkRiderReferralForRide, checkRiderFriendForRide, claimCourtesy, payCourtesy, courtesyAmountFor, pendingCourtesiesForDriver, chooseCourtesy } = require("../riderReferrals");
const { cleanForOther } = require("./familyRides");
const { rejectIfBlocked, LATE_CANCEL_KM, LATE_CANCEL_GRACE_S, LATE_CANCEL_MIN_APPROACH_M } = require("../riderBlock");
const { rejectIfSuspended } = require("../driverSuspend");

function generateShareToken() {
  return crypto.randomBytes(16).toString("base64url");
}

// El chofer y el pasajero solo ven los últimos 4 dígitos del teléfono del
// otro ("••• 5145"): alcanza para confirmar que es la persona correcta, pero
// no para guardarse el número y arreglar el siguiente viaje por fuera de la
// app. El número completo solo se ve en el admin.
function maskPhoneTail(phone) {
  if (!phone) return phone;
  const digits = String(phone).replace(/\D/g, "");
  return "••• " + digits.slice(-4);
}

// El comprobante del anticipo es una foto (~100-300 KB) con datos bancarios
// del pasajero: nunca viaja pegado al viaje (lo ven el enlace "Compartir" y
// el contacto de emergencia) — solo el chofer de ese viaje lo pide aparte,
// con su PIN (ver /deposit/receipt/view).
function publicRide(ride) {
  if (!ride) return ride;
  // start_/end_lat-lng: dónde estaba la moto al empezar y al terminar (Monedas). Ubicación exacta: nunca sale.
  const { deposit_receipt, delivery_photo, start_lat, start_lng, end_lat, end_lng, puntos_revisado, ...rest } = ride;
  return { ...rest, rider_phone: maskPhoneTail(rest.rider_phone), deposit_has_receipt: !!deposit_receipt };
}

// Lo que ve el chofer de un viaje: sin la clave de entrega (se la tiene que
// dar el cliente) ni el token del viaje (con él se puede leer la clave).
function driverRide(ride) {
  if (!ride) return ride;
  const { delivery_code, share_token, ...rest } = publicRide(ride);
  return { ...rest, delivery_code_required: !!delivery_code };
}

// Clave de entrega: 4 números al azar (nunca 0000) y 5 intentos para el chofer.
const DELIVERY_CODE_MAX_ATTEMPTS = 5;
const MAX_DELIVERY_PHOTO_LENGTH = 900000;
function newDeliveryCode() {
  return String(crypto.randomInt(1, 10000)).padStart(4, "0");
}

// Lo que ve el pasajero del anticipo (y el chofer, para pintar su tarjeta).
function depositInfo(ride) {
  if (!ride || !ride.deposit_status) return null;
  return {
    amount: ride.deposit_amount,
    status: ride.deposit_status,
    bank: ride.deposit_bank,
    account: ride.deposit_account,
    holder: ride.deposit_holder,
  };
}

const MAX_RECEIPT_LENGTH = 900000;

const router = express.Router();

// Los ids son números: algo como /x/abc/... se contesta "no encontrado" (como
// antes con SQLite) en vez de un error de Postgres por el tipo de dato.
const numericParam = (req, res, next, value) => (/^\d{1,9}$/.test(value) ? next() : res.status(404).json({ error: "No encontrado" }));
router.param("id", numericParam);
router.param("offerId", numericParam);

// Verifica que el PIN de verdad sea de ese chofer antes de dejarlo tocar un
// viaje — antes estas acciones solo pedían driverId (un entero consecutivo
// fácil de adivinar) y cualquiera podía aceptar/completar/cancelar el viaje
// de otro chofer sin saber su PIN.
async function driverPinValid(driverId, pin) {
  return !!await db
    .prepare("SELECT id FROM drivers WHERE id = ? AND pin = ? AND deleted_at IS NULL")
    .get(driverId, pin);
}

// Revisa que el pedido cumpla las reglas del municipio (precio mínimo, zona,
// destino). Lo usan el viaje normal y el viaje agendado (routes/bookings.js),
// así los dos pasan por las mismas reglas. Regresa { error } o los datos ya
// limpios: { city, offerPrice, cleanServiceKind }.
// opts.keepMotoDest: no revisar hasta dónde llega el mototaxi (ver abajo).
function checkRideRequest(body, opts = {}) {
  const { pickup_lat, pickup_lng, dest_lat, dest_lng, passengers, children, ride_type, service_kind, offer_price } = body;
  // El extra voluntario (+$5 / +$10) se quitó el 5-oct-2026: quien quiera
  // pagar más usa "Propón tu precio". Una app vieja que lo mande se ignora.
  const VALID_SERVICE_KINDS = ["pasaje", "domicilio", "mandado"];
  const cleanServiceKind = VALID_SERVICE_KINDS.includes(service_kind) ? service_kind : "pasaje";

  // Taxi estilo inDrive: el pasajero propone su precio y hace falta destino
  // (sin destino no hay precio que sugerir ni que negociar). Clientes viejos
  // sin offer_price siguen con el flujo anterior (el chofer pone el precio).
  const isTaxiRequest = ride_type === "taxi";
  let offerPrice = null;
  if (isTaxiRequest && offer_price != null) {
    offerPrice = Math.round(Number(offer_price));
    if (!(offerPrice >= 10) || offerPrice > 20000) {
      return { error: "Revisa el precio que ofreces" };
    }
    if (dest_lat == null || dest_lng == null) {
      return { error: "Marca tu destino para pedir taxi" };
    }
  }

  // La ciudad del viaje es la de la recogida (no la de quien lo pide desde su
  // celular) — es lo que decide a qué admin/red le toca ese viaje.
  const pickupCity = resolveCity(pickup_lat, pickup_lng)?.id || DEFAULT_CITY_ID;

  // Fuera del radio real de servicio de esa ciudad (ej. alguien pidiendo
  // desde otro país) — antes esto caía en DEFAULT_CITY_ID sin más, dejando
  // pedir un viaje que ningún chofer real podría atender.
  if (!isWithinServiceRadius(pickupCity, pickup_lat, pickup_lng, ride_type === "taxi" ? "taxi" : "moto")) {
    return { error: "MotoVecino todavía no está disponible en tu zona." };
  }
  // Zonas de prueba (testOnly): el viaje es de la red de Tekax (ver
  // rideCityAt). Los demás lugares van a su propio cajón.
  const city = rideCityAt(pickup_lat, pickup_lng);

  // Progreso (por comisarías, ver cities.js): solo motocarro, y el viaje
  // empieza y termina en la misma comisaría. "Propón tu precio" es un viaje
  // de moto con offer_price (el chofer acepta o contraoferta, igual que el taxi).
  const cityCfg = getCityById(city);

  // Cupo del mototaxi (25-nov-2026, Ticul: máximo 3 adultos; 28-nov-2026: 3 niños). Un
  // viaje agendado antes de la regla (keepMotoDest) se respeta.
  if (ride_type !== "taxi" && !opts.keepMotoDest && cityCfg) {
    const adults = Number(passengers) || 1;
    const kids = Number(children) || 0;
    if ((cityCfg.maxAdults && adults > cityCfg.maxAdults) || (cityCfg.maxChildren != null && kids > cityCfg.maxChildren)) {
      const partes = [cityCfg.maxAdults ? `${cityCfg.maxAdults} adultos` : "", cityCfg.maxChildren != null ? `${cityCfg.maxChildren} niño${cityCfg.maxChildren === 1 ? "" : "s"}` : ""].filter(Boolean).join(" y ");
      return { error: `En ${cityCfg.label} el mototaxi lleva máximo ${partes}. Para más personas pide Taxi.` };
    }
  }

  // 17-nov-2026: el mototaxi deja solo dentro de su municipio (el mismo radio
  // en el que recoge, y que el destino no sea de otro municipio). Para Uxmal,
  // Akil desde Tekax, etc. es taxi. Las comisarías de Progreso tienen su
  // propia regla abajo. keepMotoDest: viaje agendado ANTES de esta regla
  // (al llegar su hora o al subirle el precio) — ya estaba aceptado, se respeta.
  if (ride_type !== "taxi" && !cityCfg?.zones && !opts.keepMotoDest &&
      dest_lat != null && dest_lng != null && !motoReachesDest(city, dest_lat, dest_lng)) {
    return { error: "El mototaxi no llega hasta allá. Para ese viaje pide Taxi." };
  }

  if (cityCfg?.zones) {
    if (ride_type === "taxi") return { error: "Aquí solo hay motocarro" };
    if (dest_lat == null || dest_lng == null) {
      return { error: "Marca a dónde vas" };
    }
    const zp = zoneAt(city, pickup_lat, pickup_lng);
    const zd = zoneAt(city, dest_lat, dest_lng);
    if (!zd || zd.id !== zp.id) {
      return { error: `El motocarro solo hace viajes dentro de ${zp.label}` };
    }
    // Zona solo con "Propón tu precio" (offerOnly): sin precio fijo. minOffer
    // es lo mínimo que GANA el chofer por persona; el pasajero paga eso + la
    // cuota de la app (8-oct-2026: la cuota no sale de lo del chofer).
    if (zp.offerOnly && offer_price == null) {
      return { error: "Aquí escribe tu precio con \"Propón tu precio\". Si no lo ves, cierra y vuelve a abrir la app." };
    }
    if (offer_price != null) {
      offerPrice = Math.round(Number(offer_price));
      const people = (Number(passengers) || 1) + (Number(children) || 0);
      const min = zp.minOffer ? zp.minOffer * people + (cityCfg.serviceFee || 0) : 0;
      if (offerPrice < min) {
        return { error: `El precio mínimo en ${zp.label} es $${min}` };
      }
      if (!(offerPrice >= 5) || offerPrice > 2000) {
        return { error: "Revisa el precio que ofreces" };
      }
    }
  } else if (ride_type !== "taxi" && cityCfg?.offerOnly && offer_price == null) {
    // Tekax, Ticul, Oxkutzcab y Akil (9-oct-2026): ya no hay Exprés de precio
    // fijo. Una app vieja guardada en el celular todavía lo puede mandar.
    return { error: "Ahora el mototaxi es con \"Propón tu precio\". Cierra y vuelve a abrir la app para verlo." };
  } else if (ride_type !== "taxi" && offer_price != null) {
    // "Propón tu precio" en mototaxi (Tekax y demás): necesita destino, igual
    // que el taxi, para que el chofer sepa qué está aceptando.
    if (dest_lat == null || dest_lng == null) {
      return { error: "Marca tu destino para proponer tu precio" };
    }
    offerPrice = Math.round(Number(offer_price));
    if (!(offerPrice >= 5) || offerPrice > 2000) {
      return { error: "Revisa el precio que ofreces" };
    }
    const tripKm = haversineKm(Number(pickup_lat), Number(pickup_lng), Number(dest_lat), Number(dest_lng));
    const min = cityMinOffer(cityCfg, Number(passengers) || 1, Number(children) || 0, tripKm, { noLong: !!opts.keepMotoDest });
    if (offerPrice < min) {
      return { error: `El precio mínimo es $${min}` };
    }
  }
  return { city, offerPrice, cleanServiceKind };
}

// Guarda el viaje ya revisado (checkRideRequest) y lo regresa tal como está en
// la base. bookingId = viene de un viaje agendado (routes/bookings.js).
async function insertRide(rider, body, checked, bookingId = null) {
  const { pickup_lat, pickup_lng, pickup_label, dest_lat, dest_lng, dest_label, passengers, children, ride_type, for_name, for_note, rider_lat, rider_lng } = body;
  const { city, offerPrice, cleanServiceKind } = checked;

  await db.prepare("UPDATE riders SET last_ride_at = datetime('now') WHERE id = ?").run(rider.id);

  // El registro de pasajero nunca pregunta ubicación, así que su `city` se
  // queda pegado al default para siempre si no lo actualizamos aquí — esto
  // lo mantiene sincronizado con dónde pidió viaje realmente la última vez,
  // que es lo que filtra el admin de cada pueblo (ver routes/admin.js).
  await db.prepare("UPDATE riders SET city = ?, city_located = 1, estado = NULL WHERE id = ?").run(city, rider.id);

  // "Pedir para otra persona" (solo pasaje, y solo si ya está prendido en ese
  // pueblo — si no, se ignora y el viaje sale normal para quien lo pide).
  const forOther = cleanServiceKind === "pasaje" ? await cleanForOther(city, for_name, for_note) : null;

  const result = await db
    .prepare(
      `INSERT INTO rides (rider_name, rider_phone, rider_id, pickup_lat, pickup_lng, pickup_label, dest_lat, dest_lng, dest_label, passengers, children, ride_type, city, service_kind, share_token, offer_price, extra, for_name, for_note, booking_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      rider.name,
      rider.phone,
      rider.id,
      pickup_lat,
      pickup_lng,
      pickup_label || null,
      dest_lat ?? null,
      dest_lng ?? null,
      dest_label || null,
      passengers || 1,
      children || 0,
      ride_type === "taxi" ? "taxi" : "moto",
      city,
      cleanServiceKind,
      generateShareToken(),
      offerPrice,
      0, // extra: ya no existe (ver checkRideRequest)
      forOther ? forOther.name : null,
      forOther ? forOther.note : null,
      bookingId
    );

  // Domicilio pedido desde la app: lleva clave de entrega (ver driverRide).
  if (cleanServiceKind === "domicilio") {
    await db.prepare("UPDATE rides SET delivery_code = ? WHERE id = ?").run(newDeliveryCode(), result.lastInsertRowid);
  }

  // Monedas: "1 viaje sin la cuota de $2" (puntosPremios.js). Solo pasaje en
  // mototaxi, y no en un viaje cortesía ("Invita a tu vecino", ese ya lo paga
  // MotoVecino). Tampoco en agendados (bookingId): el precio ya se acordó sin
  // el premio y el pasajero no ve el aviso. Se respeta aunque se apaguen las
  // monedas (las 100 ya se gastaron). Nunca debe tumbar el pedido.
  // Municipio en prueba sin costo (Tamulté): el chofer ya se queda con los $2,
  // así que el premio no aplica aquí (si no, el pasajero pagaría $2 menos y el
  // chofer ganaría $2 que nadie pagó).
  if (!bookingId && ride_type !== "taxi" && cleanServiceKind === "pasaje" && !(body && body.use_courtesy === true) && serviceFeeFor(city) > 0) {
    try { await aplicarViajeSinCuota(db, rider.id, result.lastInsertRowid); } catch (e) { console.error("[monedas] viaje sin cuota:", e.message); }
  }

  // Sin GPS del celular no se sabe: no se marca nada.
  const rLat = Number(rider_lat), rLng = Number(rider_lng);
  if (rider_lat != null && rider_lng != null && Number.isFinite(rLat) && Number.isFinite(rLng)) {
    const km = haversineKm(rLat, rLng, Number(pickup_lat), Number(pickup_lng));
    if (km >= FAR_REQUEST_KM) {
      await db.prepare("UPDATE rides SET requested_from_km = ? WHERE id = ?").run(Math.round(km), result.lastInsertRowid);
    }
  }

  return db.prepare("SELECT * FROM rides WHERE id = ?").get(result.lastInsertRowid);
}

router.post("/rides", async (req, res) => {
  const { rider_phone, rider_pin, pickup_lat, pickup_lng } = req.body;

  if (!rider_phone || !rider_pin || pickup_lat == null || pickup_lng == null) {
    return res.status(400).json({ error: "Faltan datos del viaje" });
  }

  // El nombre y el teléfono del viaje salen de la cuenta ya autenticada, no
  // de lo que mande el navegador — así nadie puede pedir un viaje "como si
  // fuera" el teléfono de alguien más sin saber su PIN.
  if (isRateLimited(req.ip, req.body)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  const rider = await db
    .prepare("SELECT id, name, phone FROM riders WHERE phone = ? AND pin = ?")
    .get(rider_phone, rider_pin);
  if (!rider) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(401).json({ error: "Teléfono o PIN incorrectos" });
  }
  clearAttempts(req.ip);
  // Pasajero bloqueado o pausado por no salir (ver riderBlock.js).
  if (await rejectIfBlocked(rider, res)) return;

  const checked = checkRideRequest(req.body);
  if (checked.error) return res.status(400).json({ error: checked.error });

  const ride = await insertRide(rider, req.body, checked);

  // "Invita a tu vecino": viaje cortesía, solo en mototaxi de pasaje. Si ya no
  // tiene cortesía libre, el viaje sale normal (sin cortesía).
  if (req.body.use_courtesy === true && ride.ride_type === "moto" && ride.service_kind === "pasaje" && ride.offer_price != null) {
    try {
      if (await claimCourtesy(db, rider.id, ride.id)) {
        Object.assign(ride, await db.prepare("SELECT courtesy_max FROM rides WHERE id = ?").get(ride.id));
      }
    } catch (e) { console.error("[cortesia]", e.message); }
  }

  // Viajes completados anteriores de este mismo teléfono y su foto — para
  // mostrarle al pasajero su propio contador/insignia, y (pegado al objeto
  // `ride`) para que el chofer también lo vea en la solicitud entrante y,
  // más abajo en /accept, en el viaje activo.
  const riderInfo = await riderInfoFor(rider_phone);
  Object.assign(ride, riderInfo);

  await realtime.broadcastNewRide(ride);
  realtime.startNoDriverTimer(ride.id, ride.ride_type, ride.offer_price != null);
  res.status(201).json({ ...ride, riderTripCount: riderInfo.riderTripCount });
});

// Si un pasajero o chofer se quedó a medias (app cerrada, celular apagado,
// etc.) el viaje se queda "vivo" — esta revisión perezosa lo cierra en
// cuanto alguien consulta ese viaje específico, como respaldo rápido del
// barrido real que corre solo cada 30s en realtime.js (sweepStaleRides),
// que es el que de verdad garantiza que se cierre aunque nadie lo consulte.
const { ABANDONED_AFTER_MIN } = realtime;

// El id es consecutivo (1, 2, 3...) y fácil de barrer — sin el token nadie
// puede leer, ni siquiera de rebote, la ubicación/teléfono/chat de un viaje
// ajeno. Se responde 404 igual que "no existe" (nunca "token incorrecto")
// para no darle a quien está probando una pista de que el id sí es válido.
router.get("/rides/:id", async (req, res) => {
  let ride = await db.prepare("SELECT * FROM rides WHERE id = ?").get(Number(req.params.id));
  if (!ride || !req.query.t || ride.share_token !== req.query.t) {
    return res.status(404).json({ error: "Viaje no encontrado" });
  }

  if (!["completado", "cancelado"].includes(ride.status)) {
    // Se mide desde el último avance real (updated_at), igual que el barrido
    // de realtime.js — medirlo desde created_at cancelaba un taxi foráneo
    // que seguía avanzando bien, nada más porque se pidió hace más de 1 hora.
    const limitMin = ride.ride_type === "taxi" ? ABANDONED_AFTER_MIN_TAXI : ABANDONED_AFTER_MIN;
    const { mins } = await db
      .prepare(
        "SELECT (julianday('now') - julianday(updated_at)) * 24 * 60 AS mins FROM rides WHERE id = ?"
      )
      .get(ride.id);
    // Solo si sigue sin terminar EN ESTE INSTANTE (el chofer pudo
    // completarlo mientras tanto).
    const abandoned = mins > limitMin && (await db.prepare(
      "UPDATE rides SET status = 'cancelado', updated_at = datetime('now'), cancelled_by = ?, cancel_reason = ? WHERE id = ? AND status NOT IN ('completado', 'cancelado')"
    ).run("system", `Abandonado automáticamente tras ${limitMin} min sin avanzar`, ride.id)).changes > 0;
    if (abandoned) {
      if (ride.driver_id) {
        await db.prepare("UPDATE drivers SET status = 'disponible' WHERE id = ?").run(ride.driver_id);
        realtime.notifyDriver(ride.driver_id, "ride_cancelled", { rideId: ride.id });
      }
      realtime.clearDisconnectTimer(ride.id);
      realtime.clearNoDriverTimer(ride.id);
      ride = await db.prepare("SELECT * FROM rides WHERE id = ?").get(ride.id);
    }
  }

  if (ride.driver_id) {
    ride.driver = await driverForRide(ride.driver_id);
  }
  if (ride.status === "buscando" && ride.offer_price != null) {
    ride.offers = await openOffersForRide(ride.id);
  }
  Object.assign(ride, await riderInfoFor(ride.rider_phone));
  res.json(publicRide(ride));
});

// Cuántos viajes completados lleva este teléfono y su foto de perfil — antes
// solo se calculaba el conteo para el pasajero (ver POST /rides), ahora
// también para que el chofer vea con quién está tratando antes/durante el
// viaje (solicitud entrante y viaje activo).
async function riderInfoFor(phone) {
  if (!phone) return { riderTripCount: null, riderPhoto: null };
  const { trips } = await db
    .prepare("SELECT COUNT(*) AS trips FROM rides WHERE rider_phone = ? AND status = 'completado'")
    .get(phone);
  const riderRow = await db.prepare("SELECT id, photo FROM riders WHERE phone = ?").get(phone);
  // Solo la miniatura: el chofer la ve como avatar chico junto al nombre.
  return { riderTripCount: trips, riderPhoto: riderRow ? photoUrls("r", riderRow.id, riderRow.photo).photo : null };
}

// Datos del chofer que ve el pasajero. La foto va como URLs (miniatura +
// grande para el visor) en vez de base64 pegado en cada mensaje.
async function driverForRide(driverId) {
  const driver = await db
    .prepare("SELECT id, name, phone, vehicle, vehicle_color, grupo, numero_unidad, lat, lng, photo, es_fundador FROM drivers WHERE id = ?")
    .get(driverId);
  if (!driver) return driver;
  livePos.overlay(driver);
  return { ...driver, ...colorParaPasajero(driver.vehicle_color), grupo: grupoParaPasajero(driver.grupo), phone: maskPhoneTail(driver.phone), ...photoUrls("d", driver.id, driver.photo) };
}

// El viaje que el chofer ya tiene en curso (aceptado / llegué / en curso). La
// app del chofer arranca siempre en blanco: si se cierra (a mano, o porque
// Android la mata por falta de memoria) y se vuelve a abrir, sin esto el viaje
// seguía vivo en el servidor y para el pasajero, pero el chofer ya no lo veía
// ni podía terminarlo. Devuelve el mismo objeto que /accept, o null.
router.post("/rides/active", async (req, res) => {
  const { driverId, pin } = req.body;
  if (!driverId || !pin) return res.status(400).json({ error: "Falta driverId o PIN" });
  if (isRateLimited(req.ip, req.body)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  if (!await driverPinValid(driverId, pin)) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(401).json({ error: "PIN incorrecto" });
  }
  clearAttempts(req.ip);

  const ride = await db
    .prepare(
      "SELECT * FROM rides WHERE driver_id = ? AND status IN ('aceptado', 'llegue', 'en_curso') ORDER BY id DESC LIMIT 1"
    )
    .get(driverId);
  if (!ride) return res.json(null);

  Object.assign(ride, await riderInfoFor(ride.rider_phone));
  res.json(driverRide(ride));
});

router.post("/rides/:id/accept", async (req, res) => {
  const rideId = Number(req.params.id);
  const { driverId, pin, agreedPrice, depositAmount } = req.body;
  if (!driverId || !pin) return res.status(400).json({ error: "Falta driverId o PIN" });
  if (isRateLimited(req.ip, req.body)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  if (!await driverPinValid(driverId, pin)) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(401).json({ error: "PIN incorrecto" });
  }
  clearAttempts(req.ip);
  // Suspendido desde el panel: no acepta ni propone (driverSuspend.js).
  if (await rejectIfSuspended(driverId, res)) return;

  // Sin esto, un doble tap en "aceptar" sobre dos solicitudes distintas (muy
  // fácil con señal lenta) dejaba al chofer "asignado" a dos viajes a la
  // vez: su pantalla solo puede mostrar uno, así que el otro pasajero se
  // quedaba esperando a un chofer que nunca se iba a enterar.
  const alreadyActive = await db
    .prepare(
      "SELECT id FROM rides WHERE driver_id = ? AND status IN ('aceptado', 'llegue', 'en_curso')"
    )
    .get(driverId);
  if (alreadyActive) {
    return res.status(409).json({ error: "Ya tienes otro viaje activo" });
  }

  // El taxi captura el precio acordado AQUÍ, al aceptar — no hasta que llega
  // a recoger. Así el pasajero ve el precio desde que el chofer se
  // compromete, en vez de quedarse esperando a un chofer específico sin
  // saber si el precio le va a convenir. El precio se negocia con las ofertas
  // (ya no hay chat antes de aceptar).
  const pendingRide = await db.prepare("SELECT ride_type, offer_price, city, pickup_lat, pickup_lng FROM rides WHERE id = ?").get(rideId);
  const isTaxi = pendingRide?.ride_type === "taxi";
  // "Propón tu precio" en motocarro (Progreso): aceptar = aceptar el precio
  // del pasajero; otro precio va por contraoferta, igual que el taxi.
  const isMotoOffer = pendingRide?.ride_type === "moto" && pendingRide.offer_price != null;
  if (isMotoOffer && agreedPrice != null && Number(agreedPrice) !== pendingRide.offer_price) {
    return res.status(400).json({ error: "Para cobrar otro precio, manda una contraoferta" });
  }
  if (pendingRide && !(await driverInRideZone(driverId, pendingRide))) {
    return res.status(409).json({ error: "Este viaje es de otra zona" });
  }
  if (isTaxi && !(Number(agreedPrice) > 0)) {
    return res.status(400).json({ error: "Captura el precio que acordaste con el pasajero" });
  }
  // Taxi con oferta del pasajero: "Aceptar" es aceptar SU precio. Un precio
  // distinto es una contraoferta (POST /rides/:id/offer) que el pasajero
  // tiene que aprobar antes de que el chofer salga.
  if (isTaxi && pendingRide.offer_price != null && Number(agreedPrice) !== pendingRide.offer_price) {
    return res.status(400).json({ error: "Para cobrar otro precio, manda una contraoferta" });
  }

  // Anticipo (solo taxi): el chofer pide que le depositen una parte ANTES de
  // salir — pensado para viajes foráneos (comisarías a ~50 km), donde ir en
  // vacío y que el pasajero no aparezca le cuesta la gasolina de ida y
  // vuelta. El dinero va directo a la cuenta del chofer, la app solo le
  // enseña al pasajero a dónde depositar y le deja subir el comprobante.
  const deposit = isTaxi ? Math.round(Number(depositAmount) || 0) : 0;
  let bank = null;
  if (deposit > 0) {
    if (deposit > Number(agreedPrice)) {
      return res.status(400).json({ error: "El anticipo no puede ser mayor que el precio acordado" });
    }
    bank = await db
      .prepare("SELECT deposit_bank, deposit_account, deposit_holder FROM drivers WHERE id = ?")
      .get(driverId);
    if (!bank?.deposit_account) {
      return res.status(400).json({ error: "Primero registra tu cuenta en Mi perfil → Cuenta para anticipos" });
    }
  }

  let result;
  try {
    result = await db
      .prepare(
        `UPDATE rides SET driver_id = ?, status = 'aceptado', agreed_price = ?,
                deposit_amount = ?, deposit_status = ?, deposit_bank = ?, deposit_account = ?, deposit_holder = ?,
                updated_at = datetime('now')
         WHERE id = ? AND status = 'buscando'`
      )
      .run(
        driverId,
        isTaxi ? Number(agreedPrice) : isMotoOffer ? pendingRide.offer_price : null,
        deposit > 0 ? deposit : null,
        deposit > 0 ? "pendiente" : null,
        bank?.deposit_bank ?? null,
        bank?.deposit_account ?? null,
        bank?.deposit_holder ?? null,
        rideId
      );
  } catch (err) {
    // El doble tap llegó al mismo tiempo que otro "aceptar" de este chofer:
    // el índice de un solo viaje activo por chofer (schema.sql) lo frena.
    if (db.isUniqueViolation(err)) return res.status(409).json({ error: "Ya tienes otro viaje activo" });
    throw err;
  }

  if (result.changes === 0) {
    return res.status(409).json({ error: "El viaje ya fue tomado" });
  }
  await saveAcceptDist(rideId, driverId);

  await db.prepare("UPDATE drivers SET status = 'en_viaje' WHERE id = ?").run(
    driverId
  );
  realtime.clearNoDriverTimer(rideId);
  await realtime.closeOpenOffers(rideId, "cerrada");
  await closeDriverOtherOffers(driverId);

  const ride = await db.prepare("SELECT * FROM rides WHERE id = ?").get(rideId);
  Object.assign(ride, await riderInfoFor(ride.rider_phone));
  const driver = await driverForRide(driverId);

  realtime.notifyRide(rideId, "ride_accepted", { ...driver, agreedPrice: ride.agreed_price, deposit: depositInfo(ride) });
  realtime.broadcastRideTaken(rideId, driverId);
  res.json(driverRide(ride));
});

// --- Taxi con ofertas (estilo inDrive) ---

// Precio sugerido para el taxi: punto de partida que ve el pasajero.
router.get("/taxi/suggest", async (req, res) => {
  const [plat, plng, dlat, dlng] = ["plat", "plng", "dlat", "dlng"].map((k) => Number(req.query[k]));
  if (![plat, plng, dlat, dlng].every(Number.isFinite)) {
    return res.status(400).json({ error: "Faltan coordenadas" });
  }
  res.json(suggestTaxiFare(plat, plng, dlat, dlng));
});

// Motivos que el chofer puede elegir al pedir más (ver OFFER_REASONS en chofer.html y pasajero.html).
const OFFER_REASONS = ["lluvia", "lejos", "noche", "camino", "otro"];

const OFFER_SELECT = "SELECT o.id, o.price, o.deposit_amount, o.reason, o.created_at, d.id AS driver_id, d.name, d.vehicle, d.vehicle_color, d.numero_unidad, d.photo, d.es_fundador FROM ride_offers o JOIN drivers d ON d.id = o.driver_id";

// Lo que ve el pasajero de cada contraoferta: quién ofrece y cuánto. El
// teléfono del chofer no: ese solo se entrega cuando el pasajero acepta.
async function openOffersForRide(rideId) {
  return (await db
    .prepare(
      OFFER_SELECT +
        " WHERE o.ride_id = ? AND o.status = 'pendiente' AND (julianday('now') - julianday(o.created_at)) * 86400 <= ? ORDER BY o.price ASC, o.id ASC"
    )
    .all(rideId, TAXI_OFFER_TTL_SEC))
    .map(offerForRider);
}

function offerForRider(o) {
  const ageSec = (Date.now() - Date.parse(o.created_at.replace(" ", "T") + "Z")) / 1000;
  return {
    id: o.id,
    price: o.price,
    depositAmount: o.deposit_amount || null,
    reason: o.reason || null,
    expiresInSec: Math.max(0, Math.round(TAXI_OFFER_TTL_SEC - ageSec)),
    driver: { id: o.driver_id, name: o.name, vehicle: o.vehicle, ...colorParaPasajero(o.vehicle_color), numero_unidad: o.numero_unidad, es_fundador: o.es_fundador, ...photoUrls("d", o.driver_id, o.photo) },
  };
}

// Al tomar un viaje, sus contraofertas en OTROS viajes dejan de valer (ya no
// está libre); cada pasajero la ve desaparecer de su lista.
async function closeDriverOtherOffers(driverId) {
  const open = await db.prepare("SELECT id, ride_id FROM ride_offers WHERE driver_id = ? AND status = 'pendiente'").all(driverId);
  for (const o of open) {
    await db.prepare("UPDATE ride_offers SET status = 'cerrada', responded_at = datetime('now') WHERE id = ?").run(o.id);
    realtime.notifyRide(o.ride_id, "offer_removed", { offerId: o.id });
  }
}

// Mototaxi: solo viajes de su propio municipio (ver sameCityForRide).
// Ciudad por comisarías (Progreso): además el chofer tiene que estar en la
// misma comisaría que la recogida (su última ubicación).
async function driverInRideZone(driverId, ride) {
  const d = livePos.overlay(await db.prepare("SELECT lat, lng, city, zone FROM drivers WHERE id = ?").get(driverId), driverId);
  if (d && !sameCityForRide(ride.ride_type, ride.city, d.city)) return false;
  const cfg = getCityById(ride.city);
  if (!cfg?.zones) return true;
  const zRide = zoneAt(ride.city, ride.pickup_lat, ride.pickup_lng);
  // Comisaría fija del motocarro (su alta); sin ella, donde está parado.
  const zDriver = d ? (d.zone ? { id: d.zone } : zoneAt(ride.city, d.lat, d.lng)) : null;
  return !!(zRide && zDriver && zRide.id === zDriver.id);
}

// Valida el anticipo que pide el chofer (mismas reglas que /accept).
async function validateDeposit(driverId, price, depositAmount) {
  const deposit = Math.round(Number(depositAmount) || 0);
  if (deposit <= 0) return { deposit: 0, bank: null };
  if (deposit > price) return { error: "El anticipo no puede ser mayor que el precio" };
  const bank = await db
    .prepare("SELECT deposit_bank, deposit_account, deposit_holder FROM drivers WHERE id = ?")
    .get(driverId);
  if (!bank?.deposit_account) return { error: "Primero registra tu cuenta en Mi perfil → Cuenta para anticipos" };
  return { deposit, bank };
}

// El chofer manda una contraoferta (un precio distinto al que ofreció el
// pasajero). No toma el viaje: el pasajero tiene que aceptarla. Taxi o
// mototaxi con "Propón tu precio" (en Progreso, solo choferes de esa misma
// comisaría).
router.post("/rides/:id/offer", async (req, res) => {
  const rideId = Number(req.params.id);
  const { driverId, pin, price, depositAmount } = req.body || {};
  // Por qué pide más (el pasajero lo ve en la tarjeta). Una app vieja no lo manda: queda sin motivo.
  const reason = OFFER_REASONS.includes(req.body?.reason) ? req.body.reason : null;
  if (!driverId || !pin) return res.status(400).json({ error: "Falta driverId o PIN" });
  if (isRateLimited(req.ip, req.body)) return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  if (!await driverPinValid(driverId, pin)) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(401).json({ error: "PIN incorrecto" });
  }
  clearAttempts(req.ip);
  // Suspendido desde el panel: no acepta ni propone (driverSuspend.js).
  if (await rejectIfSuspended(driverId, res)) return;

  const ride = await db.prepare("SELECT id, status, ride_type, offer_price, city, pickup_lat, pickup_lng FROM rides WHERE id = ?").get(rideId);
  if (!ride || ride.status !== "buscando") return res.status(409).json({ error: "El viaje ya no está disponible" });
  if (ride.offer_price == null) {
    return res.status(400).json({ error: "Este viaje no acepta contraofertas" });
  }
  const isMoto = ride.ride_type === "moto";
  const driverRow = await db.prepare("SELECT vehicle_type FROM drivers WHERE id = ?").get(driverId);
  if (driverRow?.vehicle_type !== ride.ride_type) {
    return res.status(403).json({ error: isMoto ? "Solo choferes de motocarro" : "Solo choferes de taxi" });
  }
  if (!(await driverInRideZone(driverId, ride))) return res.status(409).json({ error: "Este viaje es de otra zona" });
  const active = await db
    .prepare("SELECT id FROM rides WHERE driver_id = ? AND status IN ('aceptado', 'llegue', 'en_curso')")
    .get(driverId);
  if (active) return res.status(409).json({ error: "Ya tienes otro viaje activo" });

  // Contraoferta: más que la oferta del pasajero y máximo $40 más en mototaxi
  // ($100 en taxi, que hace viajes foráneos de cientos de pesos).
  const offerPrice = Math.round(Number(price));
  const maxUp = isMoto ? MOTO_OFFER_MAX_UP : TAXI_OFFER_MAX_UP;
  if (!(offerPrice > ride.offer_price) || offerPrice > ride.offer_price + maxUp) {
    return res.status(400).json({ error: `Tu precio debe ser más que $${ride.offer_price} y máximo $${ride.offer_price + maxUp}` });
  }
  // El anticipo es solo del taxi foráneo.
  const dep = isMoto ? { deposit: 0 } : await validateDeposit(driverId, offerPrice, depositAmount);
  if (dep.error) return res.status(400).json({ error: dep.error });

  // Una sola oferta viva por chofer en cada viaje: la nueva reemplaza la anterior.
  const previous = await db
    .prepare("SELECT id FROM ride_offers WHERE ride_id = ? AND driver_id = ? AND status = 'pendiente'")
    .all(rideId, driverId);
  for (const p of previous) {
    await db.prepare("UPDATE ride_offers SET status = 'reemplazada', responded_at = datetime('now') WHERE id = ?").run(p.id);
    realtime.notifyRide(rideId, "offer_removed", { offerId: p.id });
  }
  const result = await db
    .prepare("INSERT INTO ride_offers (ride_id, driver_id, price, deposit_amount, reason) VALUES (?, ?, ?, ?, ?)")
    .run(rideId, driverId, offerPrice, dep.deposit || null, reason);
  const row = await db.prepare(OFFER_SELECT + " WHERE o.id = ?").get(result.lastInsertRowid);
  realtime.notifyRide(rideId, "offer_new", offerForRider(row));
  res.status(201).json({ offerId: row.id, price: row.price, expiresInSec: TAXI_OFFER_TTL_SEC });
});

// El pasajero acepta una contraoferta: el viaje queda asignado a ese chofer
// con ese precio, igual que si el chofer hubiera aceptado.
router.post("/rides/:id/offers/:offerId/accept", async (req, res) => {
  const rideId = Number(req.params.id);
  const ride = await riderOwnsRide(req, res, rideId);
  if (!ride) return;
  if (ride.status !== "buscando") return res.status(409).json({ error: "Este viaje ya no está buscando taxi" });

  const offer = await db
    .prepare(
      "SELECT * FROM ride_offers WHERE id = ? AND ride_id = ? AND status = 'pendiente' AND (julianday('now') - julianday(created_at)) * 86400 <= ?"
    )
    .get(Number(req.params.offerId), rideId, TAXI_OFFER_TTL_SEC);
  if (!offer) return res.status(409).json({ error: "Esa oferta ya no está disponible" });

  // Suspendido después de mandar la oferta (driverSuspend.js): ya no vale.
  const susp = await db.prepare("SELECT suspended_at FROM drivers WHERE id = ?").get(offer.driver_id);
  if (susp?.suspended_at) {
    await db.prepare("UPDATE ride_offers SET status = 'cerrada', responded_at = datetime('now') WHERE id = ?").run(offer.id);
    realtime.notifyRide(rideId, "offer_removed", { offerId: offer.id });
    return res.status(409).json({ error: "Ese chofer ya no está disponible" });
  }

  const busy = await db
    .prepare("SELECT id FROM rides WHERE driver_id = ? AND status IN ('aceptado', 'llegue', 'en_curso')")
    .get(offer.driver_id);
  if (busy) {
    await db.prepare("UPDATE ride_offers SET status = 'cerrada', responded_at = datetime('now') WHERE id = ?").run(offer.id);
    realtime.notifyRide(rideId, "offer_removed", { offerId: offer.id });
    return res.status(409).json({ error: "Ese chofer ya tomó otro viaje" });
  }

  // Si mientras tanto el chofer quitó su cuenta, el viaje sigue sin anticipo.
  const dep = await validateDeposit(offer.driver_id, offer.price, offer.deposit_amount);
  const deposit = dep.error ? 0 : dep.deposit;
  const bank = dep.error ? null : dep.bank;

  let result;
  try {
    result = await db
      .prepare(
        `UPDATE rides SET driver_id = ?, status = 'aceptado', agreed_price = ?,
                deposit_amount = ?, deposit_status = ?, deposit_bank = ?, deposit_account = ?, deposit_holder = ?,
                updated_at = datetime('now')
         WHERE id = ? AND status = 'buscando'`
      )
      .run(
        offer.driver_id, offer.price,
        deposit > 0 ? deposit : null, deposit > 0 ? "pendiente" : null,
        bank?.deposit_bank ?? null, bank?.deposit_account ?? null, bank?.deposit_holder ?? null,
        rideId
      );
  } catch (err) {
    // El chofer tomó otro viaje en este mismo instante (índice de un solo
    // viaje activo por chofer, schema.sql).
    if (!db.isUniqueViolation(err)) throw err;
    await db.prepare("UPDATE ride_offers SET status = 'cerrada', responded_at = datetime('now') WHERE id = ? AND status = 'pendiente'").run(offer.id);
    realtime.notifyRide(rideId, "offer_removed", { offerId: offer.id });
    return res.status(409).json({ error: "Ese chofer ya tomó otro viaje" });
  }
  if (result.changes === 0) return res.status(409).json({ error: "Este viaje ya no está buscando taxi" });
  await saveAcceptDist(rideId, offer.driver_id);

  await db.prepare("UPDATE ride_offers SET status = 'aceptada', responded_at = datetime('now') WHERE id = ?").run(offer.id);
  await db.prepare("UPDATE drivers SET status = 'en_viaje' WHERE id = ?").run(offer.driver_id);
  realtime.clearNoDriverTimer(rideId);
  await realtime.closeOpenOffers(rideId, "rechazada", offer.id);
  await closeDriverOtherOffers(offer.driver_id);

  const updated = await db.prepare("SELECT * FROM rides WHERE id = ?").get(rideId);
  Object.assign(updated, await riderInfoFor(updated.rider_phone));
  const driver = await driverForRide(offer.driver_id);
  // Al chofer: su oferta ganó, con el viaje completo (igual que la respuesta de /accept).
  realtime.notifyDriver(offer.driver_id, "offer_accepted", { rideId, offerId: offer.id, ride: driverRide(updated) });
  realtime.notifyRide(rideId, "ride_accepted", { ...driver, agreedPrice: updated.agreed_price, deposit: depositInfo(updated) });
  realtime.broadcastRideTaken(rideId, offer.driver_id);
  res.json({ ok: true, driver, agreedPrice: updated.agreed_price, deposit: depositInfo(updated) });
});

// El pasajero dice "No, gracias" a una contraoferta. El viaje sigue buscando.
router.post("/rides/:id/offers/:offerId/reject", async (req, res) => {
  const rideId = Number(req.params.id);
  const ride = await riderOwnsRide(req, res, rideId);
  if (!ride) return;
  const offer = await db
    .prepare("SELECT id, driver_id FROM ride_offers WHERE id = ? AND ride_id = ? AND status = 'pendiente'")
    .get(Number(req.params.offerId), rideId);
  if (!offer) return res.json({ ok: true }); // ya se había vencido o cerrado
  await db.prepare("UPDATE ride_offers SET status = 'rechazada', responded_at = datetime('now') WHERE id = ?").run(offer.id);
  realtime.notifyDriver(offer.driver_id, "offer_closed", { rideId, offerId: offer.id, reason: "rechazada" });
  res.json({ ok: true });
});

// --- Anticipo del taxi foráneo ---

// Carga el viaje y confirma que quien llama es el pasajero de ESE viaje.
async function riderOwnsRide(req, res, rideId) {
  const { riderPhone, riderPin } = req.body || {};
  if (isRateLimited(req.ip, req.body)) {
    res.status(429).json({ error: RATE_LIMIT_MESSAGE });
    return null;
  }
  const ride = await db.prepare("SELECT * FROM rides WHERE id = ?").get(rideId);
  if (!ride) {
    res.status(404).json({ error: "Viaje no encontrado" });
    return null;
  }
  const riderMatch = riderPhone && riderPin
    ? await db.prepare("SELECT id FROM riders WHERE phone = ? AND pin = ?").get(riderPhone, riderPin)
    : null;
  if (!riderMatch || ride.rider_phone !== riderPhone) {
    recordFailedAttempt(req.ip, req.body);
    res.status(401).json({ error: "Teléfono o PIN incorrectos" });
    return null;
  }
  clearAttempts(req.ip);
  return ride;
}

// Igual, pero para el chofer asignado a ese viaje.
async function driverOwnsRide(req, res, rideId) {
  const { driverId, pin } = req.body || {};
  if (isRateLimited(req.ip, req.body)) {
    res.status(429).json({ error: RATE_LIMIT_MESSAGE });
    return null;
  }
  if (!driverId || !pin || !await driverPinValid(driverId, pin)) {
    recordFailedAttempt(req.ip, req.body);
    res.status(401).json({ error: "PIN incorrecto" });
    return null;
  }
  clearAttempts(req.ip);
  const ride = await db.prepare("SELECT * FROM rides WHERE id = ?").get(rideId);
  if (!ride || ride.driver_id !== Number(driverId)) {
    res.status(404).json({ error: "Viaje no encontrado" });
    return null;
  }
  return ride;
}

const ACTIVE_STATUSES = ["aceptado", "llegue", "en_curso"];

// El pasajero sube la foto del comprobante. Se puede volver a subir si el
// chofer dijo que no le llegó ('rechazado') o si se equivocó de foto antes
// de que el chofer lo revise ('enviado').
router.post("/rides/:id/deposit/receipt", async (req, res) => {
  const rideId = Number(req.params.id);
  const ride = await riderOwnsRide(req, res, rideId);
  if (!ride) return;
  if (!ACTIVE_STATUSES.includes(ride.status) || !["pendiente", "enviado", "rechazado"].includes(ride.deposit_status)) {
    return res.status(409).json({ error: "Este viaje ya no está esperando anticipo" });
  }
  const { image } = req.body;
  if (typeof image !== "string" || !/^data:image\/(jpeg|png|webp);base64,/.test(image)) {
    return res.status(400).json({ error: "Sube una foto del comprobante" });
  }
  if (image.length > MAX_RECEIPT_LENGTH) {
    return res.status(413).json({ error: "La foto pesa demasiado, intenta con otra" });
  }

  await db.prepare(
    "UPDATE rides SET deposit_receipt = ?, deposit_receipt_at = datetime('now'), deposit_status = 'enviado', updated_at = datetime('now') WHERE id = ?"
  ).run(image, rideId);
  realtime.notifyDriver(ride.driver_id, "deposit_receipt", { rideId });
  res.json({ ok: true, status: "enviado" });
});

// El chofer ve el comprobante (solo él, con su PIN).
router.post("/rides/:id/deposit/receipt/view", async (req, res) => {
  const ride = await driverOwnsRide(req, res, Number(req.params.id));
  if (!ride) return;
  if (!ride.deposit_receipt) return res.status(404).json({ error: "El pasajero todavía no sube el comprobante" });
  res.json({ image: ride.deposit_receipt, uploadedAt: ride.deposit_receipt_at });
});

// El chofer decide sobre el anticipo:
//   confirm → ya lo vio en SU banco (no basta la foto: puede estar editada)
//   reject  → no le ha llegado; el pasajero puede volver a subir comprobante
//   waive   → quita el anticipo (ej. el pasajero no tiene cómo depositar y
//             el chofer decide ir de todos modos, cobrando todo al llegar)
const DEPOSIT_ACTIONS = {
  confirm: { from: ["pendiente", "enviado", "rechazado"], to: "confirmado" },
  reject: { from: ["enviado"], to: "rechazado" },
  waive: { from: ["pendiente", "enviado", "rechazado"], to: null },
};

router.post("/rides/:id/deposit/:action", async (req, res) => {
  const action = DEPOSIT_ACTIONS[req.params.action];
  if (!action) return res.status(404).json({ error: "Acción no válida" });
  const rideId = Number(req.params.id);
  const ride = await driverOwnsRide(req, res, rideId);
  if (!ride) return;
  if (!ACTIVE_STATUSES.includes(ride.status) || !action.from.includes(ride.deposit_status)) {
    return res.status(409).json({ error: "El anticipo de este viaje ya no se puede cambiar" });
  }

  if (action.to === "confirmado") {
    await db.prepare(
      "UPDATE rides SET deposit_status = 'confirmado', deposit_confirmed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?"
    ).run(rideId);
  } else if (action.to === "rechazado") {
    await db.prepare("UPDATE rides SET deposit_status = 'rechazado', updated_at = datetime('now') WHERE id = ?").run(rideId);
  } else {
    // Sin anticipo: se borra todo rastro (incluida la foto), como si nunca se
    // hubiera pedido — no hay nada que el registro deba conservar.
    await db.prepare(
      `UPDATE rides SET deposit_status = NULL, deposit_amount = NULL, deposit_bank = NULL, deposit_account = NULL,
              deposit_holder = NULL, deposit_receipt = NULL, deposit_receipt_at = NULL, updated_at = datetime('now')
       WHERE id = ?`
    ).run(rideId);
  }

  const updated = await db.prepare("SELECT * FROM rides WHERE id = ?").get(rideId);
  realtime.notifyRide(rideId, "deposit_update", { deposit: depositInfo(updated) });
  res.json({ ok: true, deposit: depositInfo(updated) });
});

router.post("/rides/:id/arrived", async (req, res) => {
  const rideId = Number(req.params.id);
  const { driverId, pin } = req.body;
  if (!driverId || !pin) return res.status(400).json({ error: "Falta driverId o PIN" });
  if (isRateLimited(req.ip, req.body)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  if (!await driverPinValid(driverId, pin)) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(401).json({ error: "PIN incorrecto" });
  }
  clearAttempts(req.ip);

  const arrivedAt = Date.now();
  const result = await db
    .prepare(
      "UPDATE rides SET status = 'llegue', arrived_at_ms = ?, updated_at = datetime('now') WHERE id = ? AND driver_id = ? AND status = 'aceptado'"
    )
    .run(arrivedAt, rideId, driverId);

  if (result.changes === 0) {
    return res.status(409).json({ error: "No se pudo actualizar el viaje" });
  }

  realtime.notifyRide(rideId, "status_change", { status: "llegue", arrivedAt });
  res.json({ ok: true, arrivedAt });
});

router.post("/rides/:id/start", async (req, res) => {
  const rideId = Number(req.params.id);
  const { driverId, pin } = req.body;
  if (!driverId || !pin) return res.status(400).json({ error: "Falta driverId o PIN" });
  if (isRateLimited(req.ip, req.body)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  if (!await driverPinValid(driverId, pin)) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(401).json({ error: "PIN incorrecto" });
  }
  clearAttempts(req.ip);

  // El precio del taxi ya se capturó al aceptar (ver /accept) — aquí solo
  // se cambia el estado, sin tocar agreed_price.
  const startedAt = Date.now();
  const result = await db
    .prepare(
      "UPDATE rides SET status = 'en_curso', started_at_ms = ?, updated_at = datetime('now') WHERE id = ? AND driver_id = ? AND status = 'llegue'"
    )
    .run(startedAt, rideId, driverId);

  if (result.changes === 0) {
    return res.status(409).json({ error: "No se pudo actualizar el viaje" });
  }

  // Monedas: dónde estaba la moto al empezar (para medir los 300 m). Nunca tumba el viaje.
  try {
    const p = livePos.fresh(Number(driverId));
    if (p && Number.isFinite(p.lat) && Number.isFinite(p.lng)) {
      await db.prepare("UPDATE rides SET start_lat = ?, start_lng = ? WHERE id = ?").run(p.lat, p.lng, rideId);
    }
  } catch (e) { console.error("[puntos] inicio", e.message); }

  realtime.notifyRide(rideId, "status_change", { status: "en_curso", startedAt });
  res.json({ ok: true, startedAt });
});

// Espera manual del taxi (paradas en el camino). El chofer manda su estado
// (tiempo acumulado y, si está corriendo, desde hace cuánto) y aquí se pasa
// al reloj del servidor, para que el pasajero vea lo mismo aunque los
// relojes de los dos celulares no estén iguales.
router.post("/rides/:id/wait", async (req, res) => {
  const rideId = Number(req.params.id);
  const { driverId, pin, totalMs, runningForMs } = req.body;
  if (!driverId || !pin) return res.status(400).json({ error: "Falta driverId o PIN" });
  if (isRateLimited(req.ip, req.body)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  if (!await driverPinValid(driverId, pin)) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(401).json({ error: "PIN incorrecto" });
  }
  clearAttempts(req.ip);

  const SIX_HOURS = 6 * 60 * 60 * 1000;
  const total = Number(totalMs);
  const runningFor = runningForMs == null ? null : Number(runningForMs);
  if (!Number.isFinite(total) || total < 0 || total > SIX_HOURS ||
      (runningFor !== null && (!Number.isFinite(runningFor) || runningFor < 0 || runningFor > SIX_HOURS))) {
    return res.status(400).json({ error: "Tiempo de espera inválido" });
  }
  const since = runningFor === null ? null : Date.now() - runningFor;
  const result = await db
    .prepare(
      "UPDATE rides SET stop_wait_total_ms = ?, stop_wait_since_ms = ? WHERE id = ? AND driver_id = ? AND ride_type = 'taxi' AND status = 'en_curso'"
    )
    .run(Math.round(total), since, rideId, driverId);
  if (result.changes === 0) {
    return res.status(409).json({ error: "No se pudo actualizar la espera" });
  }

  realtime.notifyRide(rideId, "wait_update", { totalMs: Math.round(total), runningSince: since });
  res.json({ ok: true });
});

// "Invita a tu vecino": viajes cortesía del chofer que todavía no elige cómo
// cobrar, y su elección (saldo a favor al instante o efectivo en la oficina).
async function courtesyDriverAuth(req, res) {
  const { driverId, pin } = req.body || {};
  if (!driverId || !pin) { res.status(400).json({ error: "Falta driverId o PIN" }); return false; }
  if (isRateLimited(req.ip, req.body)) { res.status(429).json({ error: RATE_LIMIT_MESSAGE }); return false; }
  if (!await driverPinValid(driverId, pin)) {
    recordFailedAttempt(req.ip, req.body);
    res.status(401).json({ error: "PIN incorrecto" });
    return false;
  }
  clearAttempts(req.ip);
  return true;
}

router.post("/courtesy/pending", async (req, res) => {
  if (!await courtesyDriverAuth(req, res)) return;
  res.json({ rides: await pendingCourtesiesForDriver(db, Number(req.body.driverId)) });
});

router.post("/courtesy/:rideId/choose", async (req, res) => {
  if (!await courtesyDriverAuth(req, res)) return;
  const r = await chooseCourtesy(db, Number(req.body.driverId), Number(req.params.rideId), req.body.how);
  if (r.error) return res.status(409).json(r);
  res.json(r);
});

router.post("/rides/:id/complete", async (req, res) => {
  const rideId = Number(req.params.id);
  const { driverId, pin, agreedPrice, deliveryCode, deliveryPhoto } = req.body;
  if (!driverId || !pin) return res.status(400).json({ error: "Falta driverId o PIN" });
  if (isRateLimited(req.ip, req.body)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  if (!await driverPinValid(driverId, pin)) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(401).json({ error: "PIN incorrecto" });
  }
  clearAttempts(req.ip);

  const ride = await db.prepare("SELECT * FROM rides WHERE id = ?").get(rideId);
  // El precio del taxi ya se capturó al aceptar (ver /accept) — aquí solo se
  // vuelve a pedir si por alguna razón no quedó guardado entonces (viajes
  // viejos, o un reintento). Si el chofer manda uno nuevo aquí, se respeta
  // (algo pudo cambiar de verdad a medio viaje), pero ya no es obligatorio
  // volver a escribirlo si no cambió nada.
  // Domicilio con clave: sin la clave correcta (o la foto de la entrega) no
  // se puede terminar. 5 intentos; después, solo con foto.
  let deliveryConfirmed = null;
  if (ride && ride.delivery_code && ride.driver_id === Number(driverId) && ride.status === "en_curso") {
    const typed = String(deliveryCode ?? "").replace(/\D/g, "");
    if (typed) {
      if (ride.delivery_code_attempts >= DELIVERY_CODE_MAX_ATTEMPTS) {
        return res.status(423).json({ error: "Ya se intentó la clave 5 veces. Entrega con foto.", deliveryLocked: true, attemptsLeft: 0 });
      }
      if (typed !== ride.delivery_code) {
        const attempts = ride.delivery_code_attempts + 1;
        await db.prepare("UPDATE rides SET delivery_code_attempts = ? WHERE id = ?").run(attempts, rideId);
        const attemptsLeft = Math.max(0, DELIVERY_CODE_MAX_ATTEMPTS - attempts);
        return res.status(400).json({
          error: attemptsLeft ? "La clave no coincide. Pídesela otra vez al cliente." : "La clave no coincide. Ya no quedan intentos: entrega con foto.",
          wrongCode: true, attemptsLeft, deliveryLocked: attemptsLeft === 0,
        });
      }
      deliveryConfirmed = "clave";
    } else if (deliveryPhoto) {
      if (typeof deliveryPhoto !== "string" || !/^data:image\/(jpeg|png|webp);base64,/.test(deliveryPhoto) || deliveryPhoto.length > MAX_DELIVERY_PHOTO_LENGTH) {
        return res.status(400).json({ error: "La foto no es válida, tómala otra vez" });
      }
      deliveryConfirmed = "sin_clave";
    } else {
      return res.status(400).json({ error: "Pide la clave de entrega al cliente", needsDeliveryCode: true });
    }
  }

  const finalPrice = Number(agreedPrice) > 0 ? Number(agreedPrice) : ride?.agreed_price;
  if (ride?.ride_type === "taxi" && !(finalPrice > 0)) {
    return res.status(400).json({ error: "Falta el precio acordado con el pasajero" });
  }

  // Lo que le queda al chofer, para "Mis ganancias" (ver earnings.js).
  const earnings = ride
    ? driverEarnings({ ...ride, agreed_price: ride.ride_type === "taxi" ? finalPrice : ride.agreed_price })
    : null;

  // "Invita a tu vecino": lo que MotoVecino le debe al chofer se anota en el
  // MISMO UPDATE que cierra el viaje (si fuera aparte y fallara, la deuda se
  // perdería con el viaje ya cerrado).
  const courtesyAmount = courtesyAmountFor(ride && { ...ride, agreed_price: ride.ride_type === "taxi" ? finalPrice : ride.agreed_price });
  const result = await db
    .prepare(
      "UPDATE rides SET status = 'completado', agreed_price = ?, driver_earnings = ?, courtesy_amount = COALESCE(courtesy_amount, ?), completed_at = datetime('now'), updated_at = datetime('now'), puntos_revisado = 0 WHERE id = ? AND driver_id = ? AND status = 'en_curso'"
    )
    // Moto: se conserva el precio acordado por oferta (Propón tu precio); sin oferta queda en NULL como siempre.
    .run(ride?.ride_type === "taxi" ? finalPrice : (ride?.agreed_price ?? null), earnings, courtesyAmount, rideId, driverId);

  if (result.changes === 0) {
    return res.status(409).json({ error: "No se pudo actualizar el viaje" });
  }

  if (deliveryConfirmed) {
    await db.prepare("UPDATE rides SET delivery_confirmed = ?, delivery_photo = ? WHERE id = ?")
      .run(deliveryConfirmed, deliveryConfirmed === "sin_clave" ? deliveryPhoto : null, rideId);
  }

  await db.prepare("UPDATE drivers SET status = 'disponible' WHERE id = ?").run(
    driverId
  );

  // Premio de "Invita a otro chofer": ¿con este viaje ya llegó a la meta?
  // Nunca debe tumbar el cierre del viaje, pase lo que pase.
  try { await checkReferralReward(db, driverId); } catch (e) { console.error("[referral]", e.message); }
  // "Invita pasajeros": si este pasajero vino invitado, ¿su chofer ya juntó otros 5?
  try {
    const rp = await db.prepare("SELECT rider_phone FROM rides WHERE id = ?").get(rideId);
    await checkRiderReferralForRide(db, rp && rp.rider_phone);
  } catch (e) { console.error("[invita-pasajeros]", e.message); }
  // "Invita a tu vecino": (respaldo, ya va en el UPDATE de arriba) y ¿el
  // pasajero que invitó a este ya juntó otros 5?
  try { await payCourtesy(db, rideId); } catch (e) { console.error("[cortesia]", e.message); }
  try {
    const rp2 = await db.prepare("SELECT rider_phone FROM rides WHERE id = ?").get(rideId);
    await checkRiderFriendForRide(db, rp2 && rp2.rider_phone);
  } catch (e) { console.error("[invita-vecino]", e.message); }

  // "1 viaje sin la cuota de $2": el premio queda usado (si no, el viaje paga cuota normal).
  if (ride && ride.sin_cuota) {
    try { await usarViajeSinCuota(db, rideId); } catch (e) { console.error("[monedas] usar viaje sin cuota:", e.message); }
  }

  // Monedas MotoVecino (puntos.js): pasajero y chofer ganan por el viaje.
  // Igual que el premio de arriba: nunca debe tumbar el cierre del viaje.
  let coins = { rider: 0, driver: 0 };
  try {
    // Dónde terminó la moto (solo si la ubicación es reciente). "Falta dar
    // monedas" ya quedó marcado al cerrar el viaje: si esto falla, el repaso lo reintenta.
    const p = livePos.fresh(Number(driverId));
    const ok = p && Number.isFinite(p.lat) && Number.isFinite(p.lng);
    await db.prepare("UPDATE rides SET end_lat = ?, end_lng = ? WHERE id = ?").run(ok ? p.lat : null, ok ? p.lng : null, rideId);
    coins = await awardRide(db, rideId);
  } catch (e) { console.error("[puntos]", e.message); }

  // todayEarned: para la cajita "hoy" arriba del mapa en chofer.html.
  const { count: todayCount, earned: todayEarned } = await db
    .prepare(
      `SELECT COUNT(*) as count, COALESCE(SUM(driver_earnings), 0) as earned FROM rides WHERE driver_id = ? AND status = 'completado' AND ${LOCAL_DONE_DATE} = ${LOCAL_TODAY}`
    )
    .get(driverId);

  const { count: lifetimeTrips } = await db
    .prepare(
      "SELECT COUNT(*) as count FROM rides WHERE driver_id = ? AND status = 'completado'"
    )
    .get(driverId);

  realtime.notifyRide(rideId, "status_change", { status: "completado", deliveryConfirmed, coinsEarned: coins.rider });
  res.json({ ok: true, todayCount, todayEarned, lifetimeTrips, coinsEarned: coins.driver });
});

// Cancelar con el chofer cerca (19-dic-2026). Choferes hacían el camino y el
// pasajero cancelaba cuando ya casi llegaban. Lo decide el servidor con la
// ubicación en vivo del chofer (no lo que diga el navegador). Es falta si:
//  - ya marcó «Llegué» y su GPS (si lo hay) lo pone a LATE_CANCEL_KM o menos, o
//  - está a LATE_CANCEL_KM o menos, pasó LATE_CANCEL_GRACE_S desde que aceptó
//    y se acercó al menos LATE_CANCEL_MIN_APPROACH_M desde donde aceptó.
// Solo pasaje: en un envío el punto de encuentro es el negocio.
// Regresa { m, status } o null. La usan /cancel y /cancel-check (aviso previo).
async function lateCancelCheck(ride) {
  if (!ride.driver_id || (ride.service_kind || "pasaje") !== "pasaje" || !["aceptado", "llegue"].includes(ride.status)) return null;
  const p = livePos.fresh(ride.driver_id);
  const km = p ? haversineKm(p.lat, p.lng, Number(ride.pickup_lat), Number(ride.pickup_lng)) : null;
  if (ride.status === "llegue") {
    // «Llegué» tocado antes de tiempo (GPS lejos) no cuenta.
    if (km != null && km > LATE_CANCEL_KM) return null;
    return { m: km != null ? Math.round(km * 1000) : 0, status: "llegue" };
  }
  if (km == null || km > LATE_CANCEL_KM) return null;
  const m = Math.round(km * 1000);
  if (ride.accept_dist_m == null || ride.accept_dist_m - m < LATE_CANCEL_MIN_APPROACH_M) return null;
  // Recién aceptado no cuenta: arrepentirse en el primer minuto es normal.
  const age = await db.prepare(
    "SELECT CASE WHEN updated_at <= datetime('now', ?) THEN 1 ELSE 0 END AS viejo FROM rides WHERE id = ?"
  ).get(`-${LATE_CANCEL_GRACE_S} seconds`, ride.id);
  if (Number(age?.viejo) !== 1) return null;
  return { m, status: "aceptado" };
}

// Al aceptar: a cuántos metros del punto estaba el chofer (para saber después
// si de verdad se acercó). Nunca debe tumbar el aceptar.
async function saveAcceptDist(rideId, driverId) {
  try {
    const r = await db.prepare("SELECT pickup_lat, pickup_lng FROM rides WHERE id = ?").get(rideId);
    const p = livePos.fresh(driverId) || livePos.overlay(await db.prepare("SELECT lat, lng FROM drivers WHERE id = ?").get(driverId), driverId);
    if (!r || !p || p.lat == null || p.lng == null) return;
    const m = Math.round(haversineKm(Number(p.lat), Number(p.lng), Number(r.pickup_lat), Number(r.pickup_lng)) * 1000);
    await db.prepare("UPDATE rides SET accept_dist_m = ? WHERE id = ?").run(m, rideId);
  } catch (e) { console.error("[cancela-cerca] distancia al aceptar:", e.message); }
}

// Antes de cancelar, la app del pasajero pregunta si contaría como falta, así
// el aviso dice exactamente lo que va a pasar (aunque su mapa esté atrasado).
router.post("/rides/:id/cancel-check", async (req, res) => {
  const rideId = Number(req.params.id);
  const { riderPhone, riderPin } = req.body || {};
  if (isRateLimited(req.ip, req.body)) return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  const ride = await db.prepare("SELECT * FROM rides WHERE id = ?").get(rideId);
  if (!ride) return res.status(404).json({ error: "Viaje no encontrado" });
  const riderMatch = riderPhone ? await db.prepare("SELECT id FROM riders WHERE phone = ? AND pin = ?").get(riderPhone, riderPin) : null;
  if (!riderMatch || ride.rider_phone !== riderPhone) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(401).json({ error: "Teléfono o PIN incorrectos" });
  }
  clearAttempts(req.ip);
  const late = await lateCancelCheck(ride);
  res.json({ lateCancel: !!late, meters: late ? late.m : null, arrived: late?.status === "llegue" });
});

// Enfriamiento tras cancelación del chofer: si ya se había comprometido con un
// pasajero (driver_id asignado) y él mismo cancela, no vuelve a recibir
// solicitudes nuevas por unos minutos — le quita lo "gratis" a cancelar para
// irse con alguien que lo paró en la calle. Cancelaciones del pasajero no cuentan.
const DRIVER_CANCEL_COOLDOWN_MIN = 5;

router.post("/rides/:id/cancel", async (req, res) => {
  const rideId = Number(req.params.id);
  const { driverId, pin, riderPhone, riderPin, reason } = req.body || {};
  const ride = await db.prepare("SELECT * FROM rides WHERE id = ?").get(rideId);
  if (!ride) return res.status(404).json({ error: "Viaje no encontrado" });

  if (isRateLimited(req.ip, req.body)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }

  // Quién cancela lo decide el servidor verificando la credencial que mandó
  // (PIN de chofer o PIN de pasajero) — antes se confiaba en el campo
  // "cancelledBy" que mandaba el propio navegador, así que cualquiera podía
  // hacerse pasar por el chofer de un viaje ajeno nada más mandando
  // cancelledBy: "driver" y el rideId.
  let cancelledBy;
  if (driverId) {
    if (!await driverPinValid(driverId, pin) || ride.driver_id !== Number(driverId)) {
      recordFailedAttempt(req.ip, req.body);
      return res.status(401).json({ error: "PIN incorrecto" });
    }
    cancelledBy = "driver";
  } else if (riderPhone) {
    const riderMatch = await db.prepare("SELECT id FROM riders WHERE phone = ? AND pin = ?").get(riderPhone, riderPin);
    if (!riderMatch || ride.rider_phone !== riderPhone) {
      recordFailedAttempt(req.ip, req.body);
      return res.status(401).json({ error: "Teléfono o PIN incorrectos" });
    }
    cancelledBy = "rider";
  } else {
    return res.status(400).json({ error: "Faltan credenciales" });
  }
  clearAttempts(req.ip);

  // Cancelar con el chofer cerca: cuenta como falta (ver lateCancelCheck).
  const late = cancelledBy === "rider" ? await lateCancelCheck(ride) : null;
  let lateCancelM = late ? late.m : null;
  const lateStatus = late ? late.status : null;
  const finalReason = lateCancelM != null
    ? (lateStatus === "llegue" ? "Pasajero canceló con el chofer ya en el punto" : `Pasajero canceló con el chofer a ${lateCancelM} m`)
    : (reason || null);

  // Sin el filtro de status aquí, un cancel que llega tarde (el pasajero le
  // da "cancelar" justo cuando el chofer ya le dio "completar") volteaba un
  // viaje ya terminado — con cobro y calificación ya hechos — de vuelta a
  // "cancelado", dejando esos datos de dinero inconsistentes.
  // Con falta, solo si el viaje sigue en el estado que se midió (si mientras
  // tanto el chofer inició el viaje, no se marca falta con datos viejos).
  let result = { changes: 0 };
  if (lateCancelM != null) {
    result = await db
      .prepare(
        "UPDATE rides SET status = 'cancelado', updated_at = datetime('now'), driver_disconnected_at = NULL, cancelled_by = ?, cancel_reason = ?, late_cancel_m = ? WHERE id = ? AND status = ?"
      )
      .run(cancelledBy, finalReason, lateCancelM, rideId, lateStatus);
    if (result.changes === 0) lateCancelM = null;
  }
  if (lateCancelM == null) {
    result = await db
      .prepare(
        "UPDATE rides SET status = 'cancelado', updated_at = datetime('now'), driver_disconnected_at = NULL, cancelled_by = ?, cancel_reason = ? WHERE id = ? AND status NOT IN ('completado', 'cancelado')"
      )
      .run(cancelledBy || null, reason || null, rideId);
  }
  if (result.changes === 0) {
    return res.status(409).json({ error: "Este viaje ya terminó y no se puede cancelar" });
  }
  if (lateCancelM != null && ride.rider_id) {
    // El contador del panel («Pasajeros que no llegaron») también lo suma.
    await db.prepare("UPDATE riders SET no_show_count = no_show_count + 1 WHERE id = ?").run(ride.rider_id);
  }
  realtime.clearDisconnectTimer(rideId);
  realtime.clearNoDriverTimer(rideId);
  await realtime.closeOpenOffers(rideId, "cerrada");

  let cooldownUntil = null;
  if (ride.driver_id) {
    if (cancelledBy === "driver") {
      cooldownUntil = (await db
        .prepare(`SELECT datetime('now', '+${DRIVER_CANCEL_COOLDOWN_MIN} minutes') AS cu`)
        .get()).cu;
      await db.prepare(
        "UPDATE drivers SET status = 'disponible', cancel_count = cancel_count + 1, cooldown_until = ? WHERE id = ?"
      ).run(cooldownUntil, ride.driver_id);
      // Motivo exacto del botón "El pasajero no llegó" en chofer.html — cuenta
      // contra el pasajero, no contra el chofer. Sin rider_id (viajes viejos)
      // no hay a quién cargárselo.
      if (reason === "El pasajero no llegó" && ride.rider_id) {
        await db.prepare("UPDATE riders SET no_show_count = no_show_count + 1 WHERE id = ?").run(
          ride.rider_id
        );
      }
    } else {
      await db.prepare("UPDATE drivers SET status = 'disponible' WHERE id = ?").run(
        ride.driver_id
      );
    }
    realtime.notifyDriver(ride.driver_id, "ride_cancelled", { rideId, lateCancel: lateCancelM != null });
  } else {
    realtime.broadcastRideRemoved(rideId);
  }

  realtime.notifyRide(rideId, "status_change", { status: "cancelado" });
  res.json({ ok: true, cooldownUntil, lateCancel: lateCancelM != null });
});

router.post("/rides/:id/rate", async (req, res) => {
  const rideId = Number(req.params.id);
  const { rating, riderPhone, riderPin } = req.body;
  if (rating !== 0 && rating !== 1) {
    return res.status(400).json({ error: "Calificación inválida" });
  }
  if (isRateLimited(req.ip, req.body)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }

  // Solo el pasajero de ESE viaje puede calificarlo — antes bastaba con
  // adivinar el rideId para poder calificar (o mal-calificar) el viaje de
  // cualquier otro chofer.
  const ride = await db.prepare("SELECT rider_phone FROM rides WHERE id = ?").get(rideId);
  if (!ride) return res.status(404).json({ error: "Viaje no encontrado" });
  const riderMatch = await db.prepare("SELECT id FROM riders WHERE phone = ? AND pin = ?").get(riderPhone, riderPin);
  if (!riderMatch || ride.rider_phone !== riderPhone) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(401).json({ error: "Teléfono o PIN incorrectos" });
  }
  clearAttempts(req.ip);

  const result = await db
    .prepare(
      "UPDATE rides SET rating = ? WHERE id = ? AND status = 'completado' AND rating IS NULL"
    )
    .run(rating, rideId);

  if (result.changes === 0) {
    return res.status(409).json({ error: "Este viaje ya fue calificado o no se puede calificar" });
  }

  res.json({ ok: true });
});

// Avisos al celular del pasajero para ESTE viaje (ver push.js). Se autentica
// con el token del viaje, igual que el WebSocket y GET /rides/:id.
const push = require("../push");
router.post("/rides/:id/push", async (req, res) => {
  const { t, endpoint, p256dh, auth } = req.body || {};
  const ride = await db.prepare("SELECT id, status, share_token FROM rides WHERE id = ?").get(Number(req.params.id));
  if (!ride || !t || ride.share_token !== t) return res.status(404).json({ error: "Viaje no encontrado" });
  if (!push.isValidEndpoint(endpoint) || !push.isValidRiderKeys(p256dh, auth)) {
    return res.status(400).json({ error: "Suscripción no válida" });
  }
  if (["completado", "cancelado"].includes(ride.status)) return res.json({ ok: false });
  // Pasajero + unos cuantos familiares; más que eso no es uso normal.
  const { n } = await db.prepare("SELECT COUNT(*) AS n FROM rider_push_subs WHERE ride_id = ? AND endpoint != ?").get(ride.id, endpoint);
  if (n >= 5) return res.json({ ok: false });
  await push.saveRiderSubscription(ride.id, endpoint, p256dh, auth);
  res.json({ ok: true });
});

module.exports = router;
module.exports.checkRideRequest = checkRideRequest;
module.exports.insertRide = insertRide;
module.exports.riderInfoFor = riderInfoFor;
module.exports.driverForRide = driverForRide;
module.exports.driverInRideZone = driverInRideZone;
module.exports.driverPinValid = driverPinValid;
module.exports.closeDriverOtherOffers = closeDriverOtherOffers;
