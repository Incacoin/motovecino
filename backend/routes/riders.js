const express = require("express");
const { inviterFromCode, friendStatus } = require("../riderReferrals");
const db = require("../db");
const { isRateLimited, recordFailedAttempt, clearAttempts, clearAccount, RATE_LIMIT_MESSAGE, isSubmissionRateLimited, recordSubmission } = require("../pinRateLimit");
const { photoUrls, cleanThumb } = require("../photos");
const { toStored } = require("../imageStore");
const { otpEnabled, sendOtp, verifyOtp, sendWelcome } = require("../whatsappOtp");
const { parseRiderPhone } = require("../phone");
const { rideCityAt, resolveCity } = require("../cities");
const { estadoAt } = require("../estados");

const router = express.Router();

// Los ids son números: algo como /x/abc/... se contesta "no encontrado" (como
// antes con SQLite) en vez de un error de Postgres por el tipo de dato.
const numericParam = (req, res, next, value) => (/^\d{1,9}$/.test(value) ? next() : res.status(404).json({ error: "No encontrado" }));
router.param("id", numericParam);

// 26-oct-2026: cuenta de prueba que Google Play usa para revisar la app (Play
// Console → Detalles de acceso: teléfono + PIN). El revisor no tiene ese
// celular, así que el código nunca le llega (y le caía al dueño). Solo este
// número sigue entrando con PIN y no se le manda código; los demás, código o
// huella. El límite de PINs equivocados por cuenta sigue igual.
const PLAY_REVIEW_PHONES = new Set(["9971553468"]);
const isPlayReviewPhone = (phone) => PLAY_REVIEW_PHONES.has(String(phone || "").replace(/\D/g, ""));

async function generateRiderPin() {
  let pin;
  do {
    pin = String(Math.floor(1000 + Math.random() * 9000));
  } while (await db.prepare("SELECT id FROM riders WHERE pin = ?").get(pin));
  return pin;
}

// Primer paso del registro: manda el código de verificación por WhatsApp.
// Si el teléfono ya tiene cuenta y el frontend manda login:true, el mismo
// código sirve para volver a entrar sin PIN (responde login:true; se revisa
// en /riders/login-code). Sin login:true (página vieja en caché) o con
// OTP_MODE en "off" responde 409 y el frontend pide el PIN como antes.
// Con OTP_MODE en "off" y teléfono nuevo responde required:false y el
// frontend registra directo.
router.post("/riders/otp/send", async (req, res) => {
  const parsed = parseRiderPhone(req.body.phone);
  if (!parsed) {
    return res.status(400).json({ error: "Revisa tu teléfono (le faltan o sobran números)" });
  }
  const { phone } = parsed;
  const existing = await db.prepare("SELECT pin FROM riders WHERE phone = ?").get(phone);
  const login = !!(existing && existing.pin);
  if (login && (req.body.login !== true || !otpEnabled() || isPlayReviewPhone(phone))) {
    return res.status(409).json({ error: "Ese teléfono ya tiene cuenta" });
  }
  if (!otpEnabled()) {
    return res.json({ required: false });
  }
  if (isSubmissionRateLimited(req.ip)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  const result = await sendOtp(phone, parsed.e164, req.body.channel === "call", req.body.deviceId, req.ip);
  if (!result.ok) {
    return res.status(result.status).json({ error: result.error, retryIn: result.retryIn });
  }
  recordSubmission(req.ip);
  res.json({ required: true, login, channel: result.channel, ...(result.devCode ? { devCode: result.devCode } : {}) });
});

// Volver a entrar con el código que llegó por WhatsApp, sin PIN (la mayoría
// no lo apunta). El código solo le llega al dueño del número, así que vale lo
// mismo que el PIN; regresa la cuenta igual que /riders/login, PIN incluido,
// para que el celular lo guarde y lo siga usando por dentro.
router.post("/riders/login-code", async (req, res) => {
  if (isRateLimited(req.ip)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  if (!otpEnabled()) {
    return res.status(400).json({ error: "Entra con tu PIN" });
  }
  const parsed = parseRiderPhone(req.body.phone);
  if (!parsed) {
    return res.status(400).json({ error: "Revisa tu teléfono (le faltan o sobran números)" });
  }
  const rider = await db
    .prepare(
      "SELECT id, name, phone, pin, photo, home_lat, home_lng, home_label, emergency_contact_name, emergency_contact_phone FROM riders WHERE phone = ?"
    )
    .get(parsed.phone);
  if (!rider || !rider.pin) {
    return res.status(404).json({ error: "Ese teléfono no tiene cuenta" });
  }
  const check = await verifyOtp(parsed.phone, req.body.code, parsed.e164);
  if (!check.ok) {
    recordFailedAttempt(req.ip);
    return res.status(check.status).json({ error: check.error });
  }
  clearAttempts(req.ip);
  clearAccount({ phone: rider.phone });
  res.json({ ...rider, ...photoUrls("r", rider.id, rider.photo) });
});

// Da de alta un teléfono nuevo (le genera PIN) o, si ese teléfono ya tiene
// cuenta, lo rechaza con 409 — el frontend entonces le pide su PIN en vez de
// dejarlo re-registrarse con un nombre distinto. Así deja de ser "cualquiera
// escribe cualquier teléfono": una vez que un número tiene PIN, hace falta
// para volver a usarlo.
router.post("/riders/register", async (req, res) => {
  // A diferencia de las demás rutas de este archivo, esta es pública (nadie
  // ha probado PIN todavía) — sin este límite, un script podía crear cuentas
  // sin parar. Mismo contador que ya usa /chofer-solicitudes.
  if (isSubmissionRateLimited(req.ip)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  const { name } = req.body;
  const parsed = parseRiderPhone(req.body.phone);
  const phone = parsed && parsed.phone;
  if (typeof name !== "string" || !name.trim() || !parsed) {
    return res.status(400).json({ error: "Falta nombre o teléfono válido" });
  }

  const existing = await db.prepare("SELECT id, pin FROM riders WHERE phone = ?").get(phone);

  if (existing && existing.pin) {
    return res.status(409).json({ error: "Ese teléfono ya tiene cuenta" });
  }

  if (otpEnabled()) {
    // El envío del código ya contó para el límite por IP (ver /riders/otp/send).
    const check = await verifyOtp(phone, req.body.code, parsed.e164);
    if (!check.ok) return res.status(check.status).json({ error: check.error });
  } else {
    recordSubmission(req.ip);
  }

  const pin = await generateRiderPin();
  // Cajón de la cuenta nueva: el municipio donde está el celular al
  // registrarse (sin GPS, Tekax como siempre). Al pedir su primer viaje se
  // vuelve a acomodar según la recogida (ver rides.js).
  const lat = Number(req.body.lat);
  const lng = Number(req.body.lng);
  const hasGps = Number.isFinite(lat) && Number.isFinite(lng) && req.body.lat != null && req.body.lng != null;
  const city = hasGps ? rideCityAt(lat, lng) : "tekax";
  // Ya quedó en su municipio de verdad (no en Tekax por no tener ubicación):
  // /riders/locate ya no la mueve. Ver más abajo.
  const located = hasGps && isRealCity(lat, lng) ? 1 : 0;
  // Fuera de los municipios abiertos: se anota solo el estado, para el cuadro
  // «Fuera de zona» del admin.
  const estado = hasGps && !located ? estadoOf(lat, lng) : null;

  if (existing) {
    // Rider de antes de que existiera el PIN (dato viejo) — se lo asignamos
    // ahora, de una vez, en vez de dejarlo sin dueño para siempre.
    // Sin ubicación real no se toca su municipio (no regresarla a Tekax).
    if (located) await db.prepare("UPDATE riders SET name = ?, pin = ?, city = ?, city_located = 1, estado = NULL WHERE id = ?").run(name, pin, city, existing.id);
    else await db.prepare("UPDATE riders SET name = ?, pin = ? WHERE id = ?").run(name, pin, existing.id);
    sendWelcome(parsed.e164, name);
    return res.status(200).json({ id: existing.id, name, phone, pin, isNewPin: true });
  }

  // "Invita pasajeros": solo cuentas NUEVAS quedan ligadas al chofer que
  // invitó (código del QR o escrito a mano). Un código que no sirve se ignora
  // sin estorbar el registro.
  // 25-nov-2026: el código también puede ser de un PASAJERO ("Invita a tu vecino").
  // 27-nov-2026: o de un PROMOTOR (código de 5 letras, ver promoters.js).
  let inviterId = null, riderInviter = null, promoterId = null;
  try {
    const inv = await inviterFromCode(db, req.body.ref, phone);
    if (inv && inv.driverId) inviterId = inv.driverId;
    if (inv && inv.riderId) riderInviter = inv.riderId;
    if (inv && inv.promoterId) promoterId = inv.promoterId;
  } catch (e) { console.error("[invita-pasajeros]", e.message); }
  const result = await db
    .prepare("INSERT INTO riders (phone, name, pin, city, city_located, estado, referred_by_driver_id, referred_by_rider_id, referred_by_promoter_id, referred_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))")
    .run(phone, name, pin, city, located, estado, inviterId, riderInviter, promoterId, (inviterId || riderInviter || promoterId) ? new Date().toISOString().slice(0, 19).replace("T", " ") : null);
  // Sin await: el WhatsApp de bienvenida no hace esperar a la persona.
  sendWelcome(parsed.e164, name);
  res.status(201).json({ id: result.lastInsertRowid, name, phone, pin, isNewPin: true });
});

router.post("/riders/:id/update-name", async (req, res) => {
  if (isRateLimited(req.ip, req.body)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  const { phone, pin, name } = req.body;
  if (!name || !name.trim()) {
    return res.status(400).json({ error: "Falta nombre" });
  }
  const rider = await db
    .prepare("SELECT id FROM riders WHERE id = ? AND phone = ? AND pin = ?")
    .get(req.params.id, phone, pin);
  if (!rider) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(404).json({ error: "No autorizado" });
  }
  clearAttempts(req.ip);
  const trimmed = name.trim();
  await db.prepare("UPDATE riders SET name = ? WHERE id = ?").run(trimmed, rider.id);
  res.json({ id: rider.id, name: trimmed, phone, pin });
});

// "Invita a tu vecino": ¿este código de vecino sirve hoy? Solo responde ok
// (no dice de quién es). Fuera de la promoción ya no liga a nadie → 404.
// 27-nov-2026: también revisa códigos de promotor (5 letras).
// Con límite propio: que nadie pruebe códigos al azar para sacar los buenos.
// Contador aparte del de registros: equivocarse al escribir el código no debe
// quitarle a nadie la posibilidad de registrarse.
const badInviteCodes = new Map(); // ip → { count, resetAt }
const BAD_INVITE_MAX = 30, BAD_INVITE_WINDOW_MS = 60 * 60 * 1000;
router.get("/riders/invite/:code", async (req, res) => {
  const now = Date.now();
  let e = badInviteCodes.get(req.ip);
  if (e && now > e.resetAt) { badInviteCodes.delete(req.ip); e = null; }
  if (e && e.count >= BAD_INVITE_MAX) return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  const inv = await inviterFromCode(db, req.params.code, "");
  if (!inv || (!inv.riderId && !inv.promoterId)) {
    if (!e) { e = { count: 0, resetAt: now + BAD_INVITE_WINDOW_MS }; badInviteCodes.set(req.ip, e); }
    e.count++;
    if (badInviteCodes.size > 5000) badInviteCodes.clear(); // que no crezca sin fin
    return res.status(404).json({ error: "Invitación no encontrada" });
  }
  res.json({ ok: true });
});

// "Invita a tu vecino" (25-nov-2026): código, QR y avance del pasajero.
router.post("/riders/:id/invite-status", async (req, res) => {
  if (isRateLimited(req.ip, req.body)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  const { phone, pin } = req.body;
  const rider = await db
    .prepare("SELECT id, phone FROM riders WHERE id = ? AND phone = ? AND pin = ?")
    .get(req.params.id, phone, pin);
  if (!rider) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(404).json({ error: "No autorizado" });
  }
  clearAttempts(req.ip);
  res.json(await friendStatus(db, rider));
});

router.post("/riders/:id/change-pin", async (req, res) => {
  if (isRateLimited(req.ip, req.body)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  const { phone, pin } = req.body;
  const rider = await db
    .prepare("SELECT id FROM riders WHERE id = ? AND phone = ? AND pin = ?")
    .get(req.params.id, phone, pin);
  if (!rider) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(404).json({ error: "No autorizado" });
  }
  clearAttempts(req.ip);
  const newPin = await generateRiderPin();
  await db.prepare("UPDATE riders SET pin = ? WHERE id = ?").run(newPin, rider.id);
  // Cambiar el PIN también desconecta Google: si alguien más lo había
  // conectado con el PIN viejo, ya no entra (ver routes/google.js).
  await db.prepare("DELETE FROM user_google WHERE kind = 'rider' AND user_id = ?").run(rider.id);
  res.json({ id: rider.id, pin: newPin });
});

router.post("/riders/login", async (req, res) => {
  if (isRateLimited(req.ip, req.body)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  // 23-oct-2026: con el código por WhatsApp funcionando, ya no se entra con
  // PIN (4 dígitos) — la app tampoco enseña ese botón. Solo sirve si el
  // servidor no manda códigos (OTP_MODE off), para que nadie se quede fuera.
  const { phone, pin } = req.body || {};
  if (otpEnabled() && !isPlayReviewPhone(phone)) {
    return res.status(403).json({ error: "Ahora se entra con el código por WhatsApp o con tu huella. Cierra la app y vuelve a abrirla." });
  }
  if (!phone || !pin) {
    return res.status(400).json({ error: "Falta teléfono o PIN" });
  }
  const rider = await db
    .prepare(
      "SELECT id, name, phone, pin, photo, home_lat, home_lng, home_label, emergency_contact_name, emergency_contact_phone FROM riders WHERE phone = ? AND pin = ?"
    )
    .get(phone, pin);

  if (!rider) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(404).json({ error: "Teléfono o PIN incorrectos" });
  }
  clearAttempts(req.ip);
  res.json({ ...rider, ...photoUrls("r", rider.id, rider.photo) });
});

// ¿El punto cae en un municipio de verdad (no fuera de todo, ni zona de prueba)?
function isRealCity(lat, lng) {
  const c = resolveCity(lat, lng);
  return !!(c && !c.testOnly);
}

// Estado donde está el celular; 'otro' = otro país.
const estadoOf = (lat, lng) => (estadoAt(lat, lng) || { id: "otro" }).id;

// Acomodar el municipio UNA sola vez (9-nov-2026). Quien se registró sin
// ubicación quedó en Tekax; la primera vez que la app consigue dónde está su
// celular, se pasa a ese municipio. Solo si todavía no ha pedido ningún viaje
// (con viajes, su municipio ya lo pone el último viaje, ver rides.js) y solo
// una vez (city_located): luego no se mueve aunque ande en otro municipio.
router.post("/riders/locate", async (req, res) => {
  if (isRateLimited(req.ip, req.body)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  const { phone, pin } = req.body || {};
  const lat = Number(req.body && req.body.lat);
  const lng = Number(req.body && req.body.lng);
  if (!phone || !pin) return res.status(400).json({ error: "Falta teléfono o PIN" });
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return res.status(400).json({ error: "Falta ubicación" });
  const rider = await db.prepare("SELECT id, city, city_located, estado FROM riders WHERE phone = ? AND pin = ?").get(phone, pin);
  if (!rider) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(404).json({ error: "No autorizado" });
  }
  clearAttempts(req.ip);
  if (Number(rider.city_located)) return res.json({ ok: true, moved: false, done: true });
  // Fuera de los municipios (o en zona de prueba): no se gasta su única vez.
  if (!isRealCity(lat, lng)) {
    const estado = estadoOf(lat, lng);
    if (estado !== rider.estado) {
      // Con viajes ya tiene municipio: su estado no se guarda.
      await db.prepare("UPDATE riders SET estado = ? WHERE id = ? AND NOT EXISTS (SELECT 1 FROM rides WHERE rides.rider_id = riders.id)").run(estado, rider.id);
    }
    return res.json({ ok: true, moved: false, done: false });
  }
  const city = rideCityAt(lat, lng);
  const r = await db
    .prepare(
      `UPDATE riders SET city = ?, city_located = 1, estado = NULL
       WHERE id = ? AND city_located = 0 AND NOT EXISTS (SELECT 1 FROM rides WHERE rides.rider_id = riders.id)`
    )
    .run(city, rider.id);
  if (!r.changes) {
    // Ya tiene viajes: solo se marca para no volver a preguntar.
    await db.prepare("UPDATE riders SET city_located = 1, estado = NULL WHERE id = ?").run(rider.id);
    return res.json({ ok: true, moved: false, done: true });
  }
  res.json({ ok: true, moved: city !== rider.city, city, done: true });
});

// La app de Google Play avisa que la abrieron (una vez por apertura, ver
// isPlayApp() en pasajero.html). Con teléfono + PIN, igual que el login.
router.post("/riders/app-open", async (req, res) => {
  if (isRateLimited(req.ip, req.body)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  const { phone, pin } = req.body || {};
  if (!phone || !pin) return res.status(400).json({ error: "Falta teléfono o PIN" });
  const r = await db
    .prepare(
      `UPDATE riders SET play_first_open = COALESCE(play_first_open, datetime('now')),
              play_last_open = datetime('now'), play_opens = play_opens + 1
       WHERE phone = ? AND pin = ?`
    )
    .run(phone, pin);
  if (!r.changes) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(404).json({ error: "No autorizado" });
  }
  clearAttempts(req.ip);
  res.json({ ok: true });
});

// La foto es lo único que el pasajero puede cambiar de su propio perfil, igual
// que con el chofer (ver routes/drivers.js) — mismo límite de tamaño y mismo
// formato esperado (data URL ya recortada/comprimida por el navegador).
router.post("/riders/:id/photo", async (req, res) => {
  if (isRateLimited(req.ip, req.body)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  const { phone, pin, photo, thumb } = req.body;
  const rider = await db
    .prepare("SELECT id FROM riders WHERE id = ? AND phone = ? AND pin = ?")
    .get(req.params.id, phone, pin);
  if (!rider) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(404).json({ error: "No autorizado" });
  }
  clearAttempts(req.ip);
  if (typeof photo !== "string" || !/^data:image\/(jpeg|png|webp);base64,/.test(photo)) {
    return res.status(400).json({ error: "Foto inválida" });
  }
  if (photo.length > 900000) {
    return res.status(413).json({ error: "La foto pesa demasiado, intenta con otra" });
  }

  await db.prepare("UPDATE riders SET photo = ?, photo_thumb = ? WHERE id = ?").run(toStored(photo), toStored(cleanThumb(thumb)), rider.id);
  res.json({ ok: true });
});

// "Casa" del pasajero: un solo lugar guardado para no escribir la dirección
// de cero en cada mandado/viaje repetido. clear:true la borra; si no, exige
// lat/lng numéricos (el label es opcional, ej. "casa azul, portón negro").
router.post("/riders/:id/home", async (req, res) => {
  if (isRateLimited(req.ip, req.body)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  const { phone, pin, lat, lng, label, clear } = req.body;
  const rider = await db
    .prepare("SELECT id FROM riders WHERE id = ? AND phone = ? AND pin = ?")
    .get(req.params.id, phone, pin);
  if (!rider) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(404).json({ error: "No autorizado" });
  }
  clearAttempts(req.ip);

  if (clear) {
    await db.prepare(
      "UPDATE riders SET home_lat = NULL, home_lng = NULL, home_label = NULL WHERE id = ?"
    ).run(rider.id);
    return res.json({ ok: true });
  }

  if (typeof lat !== "number" || typeof lng !== "number") {
    return res.status(400).json({ error: "Faltan coordenadas" });
  }
  const cleanLabel = typeof label === "string" ? label.trim().slice(0, 200) : null;
  await db.prepare(
    "UPDATE riders SET home_lat = ?, home_lng = ?, home_label = ? WHERE id = ?"
  ).run(lat, lng, cleanLabel || null, rider.id);
  res.json({ ok: true, lat, lng, label: cleanLabel || null });
});

// Contacto de emergencia: un solo número guardado para el botón "Avisar" del
// viaje activo. clear:true lo borra; si no, exige un teléfono con al menos
// 8 dígitos (el nombre es opcional, solo para personalizar el mensaje).
router.post("/riders/:id/emergency-contact", async (req, res) => {
  if (isRateLimited(req.ip, req.body)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  const { phone, pin, name, contactPhone, clear } = req.body;
  const rider = await db
    .prepare("SELECT id FROM riders WHERE id = ? AND phone = ? AND pin = ?")
    .get(req.params.id, phone, pin);
  if (!rider) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(404).json({ error: "No autorizado" });
  }
  clearAttempts(req.ip);

  if (clear) {
    await db.prepare(
      "UPDATE riders SET emergency_contact_name = NULL, emergency_contact_phone = NULL WHERE id = ?"
    ).run(rider.id);
    return res.json({ ok: true });
  }

  const digits = typeof contactPhone === "string" ? contactPhone.replace(/\D/g, "") : "";
  if (digits.length < 8 || digits.length > 15) {
    return res.status(400).json({ error: "Escribe un teléfono válido" });
  }
  const cleanName = typeof name === "string" ? name.trim().slice(0, 100) : null;
  await db.prepare(
    "UPDATE riders SET emergency_contact_name = ?, emergency_contact_phone = ? WHERE id = ?"
  ).run(cleanName || null, digits, rider.id);
  res.json({ ok: true, name: cleanName || null, contactPhone: digits });
});

module.exports = router;
module.exports.generateRiderPin = generateRiderPin;
