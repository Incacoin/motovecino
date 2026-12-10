// Avisos push al chofer con la app cerrada o la pantalla apagada ("🛵 Nuevo
// viaje cerca de ti"). Web Push estándar con llaves VAPID, sin librerías y sin
// contenido en el mensaje: el aviso es genérico y el detalle del viaje lo ve
// al abrir la app (así no hay que cifrar nada ni viajan datos del pasajero).
//
// A quién se le avisa: choferes que se pusieron "Disponible" (wants_rides) y
// no se desconectaron a propósito — cerrar la app NO cuenta como
// desconectarse. Si se le olvida desconectarse, deja de sonar solo tras
// WANTS_RIDES_HOURS.
const crypto = require("node:crypto");
const db = require("./db");
const livePos = require("./livePos");
const { sameComisaria } = require("./cities");

const WANTS_RIDES_HOURS = 14;
// Radio desde la última ubicación conocida del chofer: más amplio que el de la
// app abierta porque, con la app cerrada, esa ubicación puede ser de hace rato.
const PUSH_RADIUS_KM = { moto: 8, taxi: 60 };
const CONTACT = "https://motovecinoapp.com";

// Tablas push_keys, driver_push_subs, rider_push_subs y columnas
// drivers.wants_rides(_at): ver schema.sql.

const b64url = (buf) => Buffer.from(buf).toString("base64url");

// Las llaves se crean una sola vez y se guardan en la base (entra en los
// respaldos): si cambiaran, todos los choferes tendrían que volver a activar
// sus avisos. Ya leídas, se quedan en memoria (nunca cambian).
let keysCache = null;
async function getKeys() {
  if (keysCache) return keysCache;
  let row = await db.prepare("SELECT public_key, private_pem FROM push_keys WHERE id = 1").get();
  if (!row) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const jwk = publicKey.export({ format: "jwk" });
    const raw = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
    row = { public_key: b64url(raw), private_pem: privateKey.export({ format: "pem", type: "pkcs8" }) };
    await db.prepare("INSERT OR IGNORE INTO push_keys (id, public_key, private_pem) VALUES (1, ?, ?)").run(row.public_key, row.private_pem);
    row = await db.prepare("SELECT public_key, private_pem FROM push_keys WHERE id = 1").get();
  }
  keysCache = row;
  return row;
}

async function vapidHeader(endpoint) {
  const { public_key, private_pem } = await getKeys();
  const header = b64url(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const payload = b64url(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: CONTACT }));
  const sig = crypto.sign("sha256", Buffer.from(`${header}.${payload}`), { key: private_pem, dsaEncoding: "ieee-p1363" });
  return `vapid t=${header}.${payload}.${b64url(sig)}, k=${public_key}`;
}

// Solo se aceptan servicios de push conocidos (Chrome/Android, Firefox,
// Safari/iPhone, Edge): el servidor nunca le hace peticiones a una URL
// cualquiera que mande el navegador.
const PUSH_HOSTS = [/\.googleapis\.com$/, /\.mozilla\.com$/, /\.push\.apple\.com$/, /\.notify\.windows\.com$/];
function isValidEndpoint(endpoint) {
  try {
    const u = new URL(endpoint);
    return u.protocol === "https:" && PUSH_HOSTS.some((re) => re.test(u.hostname));
  } catch { return false; }
}

async function sendOne(sub) {
  try {
    const res = await fetch(sub.endpoint, {
      method: "POST",
      headers: { Authorization: await vapidHeader(sub.endpoint), TTL: "120", Urgency: "high", "Content-Length": "0" },
    });
    if (res.status === 404 || res.status === 410) {
      await db.prepare("DELETE FROM driver_push_subs WHERE id = ?").run(sub.id); // el chofer quitó el permiso o desinstaló
    } else if (res.ok) {
      await db.prepare("UPDATE driver_push_subs SET last_ok_at = datetime('now') WHERE id = ?").run(sub.id);
    } else {
      console.warn("[push] respuesta", res.status, "chofer", sub.driver_id);
    }
  } catch (e) {
    console.warn("[push] error", e.message);
  }
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371, rad = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * rad) / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lng2 - lng1) * rad) / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Se llama al crear un viaje (realtime.broadcastNewRide). A los choferes con
// la app abierta y visible no les sale doble: el service worker no muestra el
// aviso si la app del chofer está en pantalla.
async function notifyNewRide(ride) {
  const type = ride.ride_type === "taxi" ? "taxi" : "moto";
  // Mototaxi: solo choferes de su municipio. Taxi: de toda la región
  // (foráneo), así que no se filtra por ciudad (ver sameCityForRide).
  const cityFilter = type === "taxi" ? "" : "AND d.city = ?";
  const drivers = await db
    .prepare(
      `SELECT d.id, d.lat, d.lng, d.zone FROM drivers d
       WHERE d.wants_rides = 1 AND d.wants_rides_at >= datetime('now', ?)
         AND d.vehicle_type = ? ${cityFilter} AND d.deleted_at IS NULL AND d.suspended_at IS NULL
         AND (d.cooldown_until IS NULL OR d.cooldown_until <= datetime('now'))
         AND NOT EXISTS (SELECT 1 FROM rides r WHERE r.driver_id = d.id AND r.status IN ('aceptado', 'llegue', 'en_curso'))
         AND EXISTS (SELECT 1 FROM driver_push_subs s WHERE s.driver_id = d.id)`
    )
    .all(`-${WANTS_RIDES_HOURS} hours`, type, ...(type === "taxi" ? [] : [ride.city || "tekax"]));
  const subsFor = db.prepare("SELECT id, driver_id, endpoint FROM driver_push_subs WHERE driver_id = ?");
  for (const d of drivers) {
    livePos.overlay(d);
    if (d.lat != null && d.lng != null && haversineKm(ride.pickup_lat, ride.pickup_lng, d.lat, d.lng) > PUSH_RADIUS_KM[type]) continue;
    if (!sameComisaria(ride.city, ride.pickup_lat, ride.pickup_lng, d.lat, d.lng, d.zone) && (d.zone || (d.lat != null && d.lng != null))) continue;
    for (const sub of await subsFor.all(d.id)) sendOne(sub);
  }
}

// El chofer se puso "Disponible" (quiere trabajar) o "Desconectado" a propósito.
async function setWantsRides(driverId, wants) {
  await db.prepare("UPDATE drivers SET wants_rides = ?, wants_rides_at = datetime('now') WHERE id = ?").run(wants ? 1 : 0, driverId);
}

// p256dh/auth (27-nov-2026): opcionales. Con ellas se le puede mandar un aviso
// con texto (chat de viajes agendados, notifyDriverText). Sin ellas (celular
// viejo o llaves raras) se guarda igual y solo recibe "Nuevo viaje cerca".
// Si el celular cambió de dueño (otro chofer), las llaves viejas no se quedan.
async function saveSubscription(driverId, endpoint, p256dh, auth) {
  const keys = isValidRiderKeys(p256dh, auth);
  await db.prepare(
    `INSERT INTO driver_push_subs (driver_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET driver_id = excluded.driver_id,
       p256dh = CASE WHEN excluded.p256dh IS NOT NULL OR driver_push_subs.driver_id != excluded.driver_id THEN excluded.p256dh ELSE driver_push_subs.p256dh END,
       auth = CASE WHEN excluded.auth IS NOT NULL OR driver_push_subs.driver_id != excluded.driver_id THEN excluded.auth ELSE driver_push_subs.auth END`
  ).run(driverId, endpoint, keys ? p256dh : null, keys ? auth : null);
}

// Aviso CON texto al chofer (cifrado igual que el del pasajero). Solo a los
// celulares que ya mandaron sus llaves. kind "chofer": el service worker no
// lo confunde con "Nuevo viaje cerca".
async function notifyDriverText(driverId, message) {
  const subs = await db
    .prepare("SELECT id, driver_id, endpoint, p256dh, auth FROM driver_push_subs WHERE driver_id = ? AND p256dh IS NOT NULL AND auth IS NOT NULL")
    .all(driverId);
  await Promise.allSettled(subs.map(async (sub) => {
    try {
      const res = await fetch(sub.endpoint, {
        method: "POST",
        headers: {
          Authorization: await vapidHeader(sub.endpoint),
          TTL: "3600",
          Urgency: "high",
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
        },
        body: encryptPayload(sub.p256dh, sub.auth, JSON.stringify({ kind: "chofer", ...message })),
      });
      if (res.status === 404 || res.status === 410) await db.prepare("DELETE FROM driver_push_subs WHERE id = ?").run(sub.id);
      else if (!res.ok) console.warn("[push] respuesta", res.status, "chofer", sub.driver_id);
    } catch (e) {
      console.warn("[push] error", e.message);
    }
  }));
}
async function removeSubscription(driverId, endpoint) {
  await db.prepare("DELETE FROM driver_push_subs WHERE driver_id = ? AND endpoint = ?").run(driverId, endpoint);
}

// ---- Avisos al pasajero ("✅ Pedro aceptó tu viaje", "📍 Ya llegó por ti") ----
// A diferencia del chofer, estos SÍ llevan texto (nombre del chofer, el
// mensaje del chat), así que van cifrados de punta a punta (RFC 8291,
// aes128gcm): el servicio de push de Google/Apple no puede leerlos. La
// suscripción se guarda por VIAJE y se da de alta con el token del viaje, así
// sirve igual para quien pide para sí mismo y, más adelante, para la familia
// que pide por otra persona. Al terminar el viaje se borra.

function hkdfExpand(prk, info, length) {
  return crypto.createHmac("sha256", prk).update(Buffer.concat([info, Buffer.from([1])])).digest().subarray(0, length);
}

function encryptPayload(p256dhB64, authB64, text) {
  const uaPublic = Buffer.from(p256dhB64, "base64url");
  const authSecret = Buffer.from(authB64, "base64url");
  const ecdh = crypto.createECDH("prime256v1");
  const asPublic = ecdh.generateKeys();
  const shared = ecdh.computeSecret(uaPublic);
  const prkKey = crypto.createHmac("sha256", authSecret).update(shared).digest();
  const ikm = hkdfExpand(prkKey, Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]), 32);
  const salt = crypto.randomBytes(16);
  const prk = crypto.createHmac("sha256", salt).update(ikm).digest();
  const cek = hkdfExpand(prk, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdfExpand(prk, Buffer.from("Content-Encoding: nonce\0"), 12);
  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  // 0x02 = último (y único) bloque del mensaje.
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(text), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

function isValidRiderKeys(p256dh, auth) {
  try {
    const pub = Buffer.from(String(p256dh), "base64url");
    const sec = Buffer.from(String(auth), "base64url");
    return pub.length === 65 && pub[0] === 4 && sec.length === 16;
  } catch { return false; }
}

async function sendToRider(sub, message) {
  try {
    const res = await fetch(sub.endpoint, {
      method: "POST",
      headers: {
        Authorization: await vapidHeader(sub.endpoint),
        TTL: "600",
        Urgency: "high",
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
      },
      body: encryptPayload(sub.p256dh, sub.auth, JSON.stringify({ kind: "rider", ...message })),
    });
    if (res.status === 404 || res.status === 410) {
      await db.prepare("DELETE FROM rider_push_subs WHERE id = ?").run(sub.id);
    } else if (!res.ok) {
      console.warn("[push] respuesta", res.status, "viaje", sub.ride_id);
    }
  } catch (e) {
    console.warn("[push] error", e.message);
  }
}

const firstName = (name) => String(name || "").trim().split(/\s+/)[0] || "Tu chofer";

// Qué aviso le toca al pasajero por cada evento del viaje (los mismos que ya
// recibe su app abierta por WebSocket). null = ese evento no avisa.
async function riderMessage(ride, type, payload) {
  const tag = `viaje-${ride.id}`;
  // El nombre del chofer se busca solo si el aviso lo usa.
  let driverFirstName = null;
  if (ride.driver_id && ["status_change", "chat", "driver_nudge"].includes(type)) {
    const d = await db.prepare("SELECT name FROM drivers WHERE id = ?").get(ride.driver_id);
    driverFirstName = d && d.name;
  }
  const driverName = () => firstName(driverFirstName);
  // Viaje pedido para otra persona (ver familyRides.js): el aviso habla de ella.
  const para = ride.for_name;
  if (type === "ride_accepted") {
    const vehiculo = ride.ride_type === "taxi" ? "El taxi" : "El mototaxi";
    return para
      ? { tag, title: `✅ ${firstName(payload.name)} va por ${para}`, body: `${vehiculo} ya va en camino por ${para}.` }
      : { tag, title: `✅ ${firstName(payload.name)} aceptó tu viaje`, body: `${vehiculo.replace("El", "Tu")} ya va en camino por ti.` };
  }
  if (type === "offer_new") {
    return { tag: `oferta-${ride.id}`, title: "🚕 Te llegó una oferta de taxi", body: `$${payload.price} · Tócala para verla antes de que se venza.` };
  }
  if (type === "status_change" && payload.status === "llegue") {
    return para
      ? { tag, title: `📍 El chofer ya llegó por ${para}`, body: `${driverName()} está esperando a ${para}.` }
      : { tag, title: "📍 Tu chofer ya llegó por ti", body: `${driverName()} te está esperando.` };
  }
  // «Avisar otra vez» del chofer (10-dic): ya llegó y el pasajero no sale.
  if (type === "driver_nudge") {
    return para
      ? { tag, title: `🔔 El chofer sigue esperando a ${para}`, body: `${driverName()} ya está afuera.` }
      : { tag, title: "🔔 Tu chofer te está esperando afuera", body: `${driverName()} ya llegó por ti. Sal cuando estés listo.` };
  }
  // "Ya llegó": solo cuando se pidió para otra persona (quien viaja no necesita
  // que le avisen que llegó). Es el aviso que deja dormir tranquila a la familia.
  // De noche (8pm-6am, hora de Yucatán) se agrega "Ya puedes descansar"; siempre
  // se dan las gracias.
  if (type === "status_change" && payload.status === "completado" && para) {
    const hora = new Date(Date.now() - 6 * 3600 * 1000).getUTCHours();
    const deNoche = hora >= 20 || hora < 6;
    return {
      tag,
      title: `✅ ${para} ya llegó`,
      body: `${driverName()} terminó el viaje.${deNoche ? " Ya puedes descansar." : ""} Gracias por confiar en MotoVecino.`,
    };
  }
  // Viaje propio: al terminar se le invita a calificar (al abrir la app le sale
  // "¿Tuviste buen servicio?", ver restoreActiveRide en pasajero.html).
  if (type === "status_change" && payload.status === "completado") {
    const chofer = driverName();
    return { tag, title: "✅ Llegaste a tu destino", body: `¿Qué tal te fue con ${chofer}? Toca para calificarlo. Gracias por confiar en MotoVecino.` };
  }
  if (type === "status_change" && payload.status === "cancelado" && ride.cancelled_by !== "rider") {
    return { tag, title: "Tu viaje se canceló", body: "Puedes pedir otro desde la app." };
  }
  if (type === "no_drivers_available") {
    return { tag, title: "😕 No encontramos chofer esta vez", body: "Intenta de nuevo en unos minutos." };
  }
  if (type === "chat" && payload.text) {
    return { tag: `chat-${ride.id}`, title: `💬 ${driverName()}`, body: String(payload.text).slice(0, 140) };
  }
  return null;
}

const RIDER_PUSH_TYPES = new Set(["ride_accepted", "offer_new", "status_change", "no_drivers_available", "chat", "driver_nudge"]);
const RIDE_OVER = new Set(["completado", "cancelado"]);

// Se llama desde realtime.notifyRide con cada evento del viaje. La ubicación
// del chofer (cada pocos segundos) se descarta aquí mismo, sin tocar la base.
// onScreen = celulares que tienen la app del pasajero en pantalla ahorita.
async function notifyRider(rideId, type, payload, onScreen) {
  if (!RIDER_PUSH_TYPES.has(type)) return;
  const subs = await db.prepare("SELECT id, ride_id, endpoint, p256dh, auth FROM rider_push_subs WHERE ride_id = ?").all(rideId);
  if (!subs.length) return;
  const ride = await db.prepare("SELECT id, ride_type, status, driver_id, cancelled_by, for_name FROM rides WHERE id = ?").get(rideId);
  if (!ride) return;
  const message = await riderMessage(ride, type, payload || {});
  const sends = message ? subs.filter((s) => !(onScreen && onScreen.has(s.endpoint))).map((s) => sendToRider(s, message)) : [];
  // El viaje terminó: ya no hay nada más que avisar.
  if (RIDE_OVER.has(ride.status) && (type === "status_change" || type === "no_drivers_available")) {
    Promise.allSettled(sends)
      .then(() => db.prepare("DELETE FROM rider_push_subs WHERE ride_id = ?").run(rideId))
      .catch((e) => console.warn("[push] no se pudieron borrar las suscripciones del viaje:", e.message));
  }
}

async function saveRiderSubscription(rideId, endpoint, p256dh, auth) {
  await db.prepare(
    `INSERT INTO rider_push_subs (ride_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?)
     ON CONFLICT(ride_id, endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth`
  ).run(rideId, endpoint, p256dh, auth);
}

// ---- Avisos al negocio ("Nuevo pedido", "Te escribió un cliente") (20-oct) ----
// Con la pantalla apagada la página no puede sonar (el navegador la duerme),
// así que el aviso llega por push, cifrado igual que el del pasajero (trae el
// nombre del cliente y lo que pidió). La suscripción es por celular: un
// celular avisa a un solo negocio (el último que la activó ahí).
async function sendToBusiness(sub, message) {
  try {
    const res = await fetch(sub.endpoint, {
      method: "POST",
      headers: {
        Authorization: await vapidHeader(sub.endpoint),
        TTL: "1800",
        Urgency: "high",
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
      },
      body: encryptPayload(sub.p256dh, sub.auth, JSON.stringify({ kind: "negocio", ...message })),
    });
    if (res.status === 404 || res.status === 410) {
      await db.prepare("DELETE FROM business_push_subs WHERE id = ?").run(sub.id);
    } else if (!res.ok) {
      console.warn("[push] respuesta", res.status, "negocio", sub.business_id);
    }
  } catch (e) {
    console.warn("[push] error", e.message);
  }
}
async function notifyBusiness(businessId, message) {
  const subs = await db.prepare("SELECT id, business_id, endpoint, p256dh, auth FROM business_push_subs WHERE business_id = ?").all(businessId);
  await Promise.allSettled(subs.map((s) => sendToBusiness(s, message)));
}
async function saveBusinessSubscription(businessId, endpoint, p256dh, auth) {
  await db.prepare(
    `INSERT INTO business_push_subs (business_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET business_id = excluded.business_id, p256dh = excluded.p256dh, auth = excluded.auth`
  ).run(businessId, endpoint, p256dh, auth);
}
async function removeBusinessSubscription(businessId, endpoint) {
  await db.prepare("DELETE FROM business_push_subs WHERE business_id = ? AND endpoint = ?").run(businessId, endpoint);
}

// ---- Avisos de Ayuda (26-oct) ----
// Al pasajero/chofer: "💬 MotoVecino te contestó" cuando el equipo responde.
// Al dueño (user_type 'admin', user_id 0): "💬 Te escribieron en Ayuda".
// Cifrados igual que los del pasajero (llevan el texto del mensaje).
async function sendToSupport(sub, message) {
  try {
    const res = await fetch(sub.endpoint, {
      method: "POST",
      headers: {
        Authorization: await vapidHeader(sub.endpoint),
        TTL: "86400",
        Urgency: "normal",
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
      },
      body: encryptPayload(sub.p256dh, sub.auth, JSON.stringify(message)),
    });
    if (res.status === 404 || res.status === 410) {
      await db.prepare("DELETE FROM support_push_subs WHERE id = ?").run(sub.id);
    } else if (!res.ok) {
      console.warn("[push] respuesta", res.status, "ayuda", sub.user_type, sub.user_id);
    }
  } catch (e) {
    console.warn("[push] error", e.message);
  }
}
// message: { kind: "ayuda" | "admin", title, body, tag, url }
async function notifySupport(userType, userId, message) {
  const subs = await db.prepare("SELECT id, user_type, user_id, endpoint, p256dh, auth FROM support_push_subs WHERE user_type = ? AND user_id = ?")
    .all(userType, userId);
  await Promise.allSettled(subs.map((s) => sendToSupport(s, message)));
}
// Máximo 5 celulares por persona: se queda con los más nuevos.
async function saveSupportSubscription(userType, userId, endpoint, p256dh, auth) {
  await db.prepare(
    `INSERT INTO support_push_subs (user_type, user_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (user_type, user_id, endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth`
  ).run(userType, userId, endpoint, p256dh, auth);
  await db.prepare(
    `DELETE FROM support_push_subs WHERE user_type = ? AND user_id = ? AND id NOT IN
       (SELECT id FROM support_push_subs WHERE user_type = ? AND user_id = ? ORDER BY id DESC LIMIT 5)`
  ).run(userType, userId, userType, userId);
}

module.exports = {
  getKeys, notifyNewRide, setWantsRides, saveSubscription, removeSubscription, isValidEndpoint, notifyDriverText,
  notifyRider, saveRiderSubscription, isValidRiderKeys, encryptPayload, sendToRider, sendOne,
  notifyBusiness, saveBusinessSubscription, removeBusinessSubscription,
  notifySupport, saveSupportSubscription,
};
