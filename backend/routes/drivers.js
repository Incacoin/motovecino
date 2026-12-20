const express = require("express");
const db = require("../db");
const livePos = require("../livePos");
const { MOTO_OFFER_MAX_UP, TAXI_OFFER_MAX_UP } = require("../constants");
const { AVISO_LEGAL_VERSION, MAX_MATCH_DISTANCE_KM, MAX_MATCH_DISTANCE_KM_TAXI, DRIVER_STALE_SECONDS, SERVICE_FEE, TAXI_COMMISSION_RATE, TAXI_COMMISSION_CAP, TAXI_WAIT_RATE_PER_MIN, TAXI_PICKUP_GRACE_MIN, MONTHLY_FEE, TRIAL_END_DATE, DEPOSIT_SUGGESTED_RATE } = require("../constants");
const { normalizeAccount } = require("../bankAccount");
const { haversineKm } = require("../geo");
const { mapCode } = require("../mapCode");
const { isRateLimited, recordFailedAttempt, clearAttempts, clearAccount, RATE_LIMIT_MESSAGE, isSubmissionRateLimited, recordSubmission } = require("../pinRateLimit");
const MAX_APPLICATION_IMAGE_LENGTH = 900000;
const { agrupacionesDe, grupoValido, grupoOtroValido, faltaAgrupacion, POR_SU_CUENTA, nombreOtra, numeroValido } = require("../agrupaciones");
const { colorValido } = require("../colores");
const { DEFAULT_CITY_ID, getCityById, isWithinServiceRadius, resolveCity, sameComisaria, rideCityAt, sameCityForRide, openZoneAt, serviceFeeFor, semaforoFor } = require("../cities");
const { otpEnabled, sendOtp, verifyOtp } = require("../whatsappOtp");
const { rideFee } = require("../fees");
const { earningsSummary, LOCAL_DONE_DATE, LOCAL_TODAY, LOCAL_OFFSET } = require("../earnings");
const { photoUrls, cleanThumb } = require("../photos");
const { toStored } = require("../imageStore");
const { ensureInviteCode, findInviter, shortName } = require("../invites");
const { checkReferralReward, creditBalance, referralStatus } = require("../referrals");
const { checkRiderReferralReward, riderReferralStatus } = require("../riderReferrals");
const { driverRanking } = require("../ranking");

const router = express.Router();

// Fuente única de las cuotas para los 3 frontends (pasajero, chofer, admin)
// — evita que se desincronicen del valor real que se cobra.
router.get("/config", async (req, res) => {
  res.json({ serviceFee: SERVICE_FEE, monthlyFee: MONTHLY_FEE, taxiCommissionRate: TAXI_COMMISSION_RATE, taxiCommissionCap: TAXI_COMMISSION_CAP, taxiWaitRatePerMin: TAXI_WAIT_RATE_PER_MIN, taxiPickupGraceMin: TAXI_PICKUP_GRACE_MIN, depositSuggestedRate: DEPOSIT_SUGGESTED_RATE, motoOfferMaxUp: MOTO_OFFER_MAX_UP, taxiOfferMaxUp: TAXI_OFFER_MAX_UP });
});

// Choferes "disponibles" de verdad: con GPS reciente (no fantasmas de una
// sesión que se quedó abierta) y cerca de quien está mirando el mapa.
// Cada chofer y cada pasajero con el mapa abierto piden esto cada 4 s; ir a
// la base cada vez saturaba la base en la prueba de carga del 12-oct. La
// lista de quién está disponible se pide a lo mucho una vez cada
// AVAILABLE_CACHE_MS por tipo (la comparten todas las peticiones) y la
// posición sale del pizarrón (livePos), que siempre está al día.
const AVAILABLE_CACHE_MS = 3000;
const availableCache = new Map(); // type -> { at, rows: Promise }
function availableDriverRows(type) {
  const hit = availableCache.get(type);
  if (hit && Date.now() - hit.at < AVAILABLE_CACHE_MS) return hit.rows;
  const rows = db
    .prepare(
      `SELECT id, lat, lng, vehicle_type, city, zone FROM drivers
       WHERE status = 'disponible' AND lat IS NOT NULL AND lng IS NOT NULL AND deleted_at IS NULL AND suspended_at IS NULL
         AND vehicle_type = ?
         AND (cooldown_until IS NULL OR cooldown_until <= datetime('now'))
         AND last_seen >= datetime('now', '-${DRIVER_STALE_SECONDS} seconds')`
    )
    .all(type);
  availableCache.set(type, { at: Date.now(), rows });
  // Si la consulta falla, que la siguiente petición lo intente de nuevo.
  rows.catch(() => availableCache.delete(type));
  return rows;
}

// Lo que ve el mapa de los choferes libres es "de ambiente" (Uber/DiDi hacen
// igual): esta lista es pública (sin cuenta), así que con la posición exacta
// y el número de chofer cualquiera podía seguir a un chofer en vivo hasta
// donde se estaciona o a su casa (24-oct-2026). Ahora:
//   - la posición sale redondeada a una cuadrícula de ~100 m (una cuadra), y
//     desde el 20-nov también el filtro de distancia y de zona usa esa celda:
//     con la exacta, moviendo el punto de consulta hasta el borde donde el
//     taxi aparece o desaparece (radio 60 km), se podía triangular su posición
//     exacta. El viaje se sigue mandando con la exacta (eso no pasa por aquí);
//   - en vez del número de chofer va un código que cambia cada día (mapCode.js).
//     El chofer recibe el suyo por su conexión en vivo y se esconde solo; ya no
//     se acepta &me= (dejaba saber qué número era cada moto).

// Cuadrícula de ~100 m (una cuadra). El 19-nov se probó cambiarla por un
// corrimiento al azar para que la moto se viera más natural, pero la revisión
// de seguridad mostró que promediando lecturas se llegaba a ~10 m de la casa
// del chofer en minutos, y que el pasajero que lo llevó podía calcular el
// corrimiento y seguirlo. Con la cuadrícula un chofer parado siempre sale en
// el mismo centro de celda: promediar no sirve. Lo "natural" lo pone la app:
// la moto se desliza de una cuadra a otra (vehiculos-mapa.js).
const MAP_GRID_DEG = 0.001; // ~111 m norte-sur, ~104 m este-oeste en Yucatán
// Histéresis: solo cambia de celda cuando ya entró ~28 m en la nueva. Sin
// esto, un chofer parado justo en la orilla brincaba de una cuadra a otra con
// el temblor del GPS.
const MAP_HYST_DEG = 0.00025;
const MAP_CELL_KEEP_MS = 60 * 60 * 1000;
const mapCells = new Map(); // driverId -> { lat, lng, at }
const snapToGrid = (v) => Number((Math.round(v / MAP_GRID_DEG) * MAP_GRID_DEG).toFixed(3));
function snapAxis(v, prev) {
  if (prev != null && Math.abs(v - prev) <= MAP_GRID_DEG / 2 + MAP_HYST_DEG) return prev;
  return snapToGrid(v);
}
function mapCell(driverId, lat, lng, now = Date.now()) {
  const prev = mapCells.get(driverId);
  const cell = { lat: snapAxis(lat, prev?.lat), lng: snapAxis(lng, prev?.lng), at: now };
  mapCells.set(driverId, cell);
  return { lat: cell.lat, lng: cell.lng };
}
setInterval(() => {
  const cut = Date.now() - MAP_CELL_KEEP_MS;
  for (const [id, c] of mapCells) if (c.at < cut) mapCells.delete(id);
}, MAP_CELL_KEEP_MS).unref();

router.get("/drivers/available", async (req, res) => {
  const type = req.query.type === "taxi" ? "taxi" : "moto";
  const refLat = Number(req.query.lat);
  const refLng = Number(req.query.lng);
  const hasRef = Number.isFinite(refLat) && Number.isFinite(refLng);
  // El centro de Tekax vive en un solo lugar (cities.js) — antes había un
  // segundo "centro" hardcodeado aquí (SERVICE_CENTER) que quedó mal
  // cargado (~19 km de distancia del real) y nadie lo notó porque solo
  // se usaba en los primeros segundos, antes de que el GPS resolviera.
  const ref = hasRef ? { lat: refLat, lng: refLng } : getCityById(DEFAULT_CITY_ID);

  // De aquí en adelante solo se usa la celda de ~100 m, nunca la posición
  // exacta (ni para filtrar): así lo que se puede deducir de las respuestas
  // nunca es más fino que una cuadra.
  const drivers = (await availableDriverRows(type)).map((d) => {
    const live = livePos.overlay({ ...d });
    return { id: d.id, city: d.city, zone: d.zone, vehicle_type: d.vehicle_type, ...mapCell(d.id, live.lat, live.lng) };
  });

  const maxDistance = type === "taxi" ? MAX_MATCH_DISTANCE_KM_TAXI : MAX_MATCH_DISTANCE_KM;
  // En Progreso solo se ven los motocarros de la misma comisaría.
  // Mototaxi: solo los de su municipio (los mismos a los que les llegaría el viaje).
  const refCity = hasRef ? resolveCity(refLat, refLng) : null;
  const rideCity = hasRef ? rideCityAt(refLat, refLng) : DEFAULT_CITY_ID;
  const nearby = drivers.filter(
    (d) => haversineKm(ref.lat, ref.lng, d.lat, d.lng) <= maxDistance &&
      sameCityForRide(type, rideCity, d.city) &&
      (!refCity || sameComisaria(refCity.id, ref.lat, ref.lng, d.lat, d.lng, d.zone))
  );
  res.json(nearby.map((d) => ({ id: mapCode(d.id), lat: d.lat, lng: d.lng, vehicle_type: d.vehicle_type })));
});

// Insignia de "top chofer": los 3 con más viajes en los últimos 30 días,
// pero solo entre los que además tienen buena calificación — así no gana
// solo por volumen alguien con mala fama. Requiere mínimo de viajes y de
// calificaciones recibidas para no premiar una racha de suerte con 1-2 viajes.
// Las cuentas de prueba (es_prueba, se marcan en el admin) no entran.
router.get("/drivers/ranking", async (req, res) => {
  const rows = await db
    .prepare(
      `SELECT d.id, d.name,
              COUNT(r.id) AS trips,
              SUM(CASE WHEN r.rating = 1 THEN 1 ELSE 0 END) AS thumbsUp,
              SUM(CASE WHEN r.rating IS NOT NULL THEN 1 ELSE 0 END) AS ratedCount
       FROM drivers d
       JOIN rides r ON r.driver_id = d.id AND r.status = 'completado' AND date(r.updated_at) >= date('now', '-30 days')
       WHERE d.deleted_at IS NULL AND d.es_prueba = 0
       GROUP BY d.id
       HAVING COUNT(r.id) >= 5
          AND SUM(CASE WHEN r.rating IS NOT NULL THEN 1 ELSE 0 END) >= 3
          AND SUM(CASE WHEN r.rating = 1 THEN 1 ELSE 0 END) * 1.0 / NULLIF(SUM(CASE WHEN r.rating IS NOT NULL THEN 1 ELSE 0 END), 0) >= 0.8
       ORDER BY COUNT(r.id) DESC,
                SUM(CASE WHEN r.rating = 1 THEN 1 ELSE 0 END) * 1.0 / NULLIF(SUM(CASE WHEN r.rating IS NOT NULL THEN 1 ELSE 0 END), 0) DESC,
                d.id
       LIMIT 3`
    )
    .all();

  res.json(
    rows.map((r, i) => ({
      id: r.id,
      name: r.name,
      rank: i + 1,
      trips: r.trips,
      ratingPct: Math.round((r.thumbsUp / r.ratedCount) * 100),
    }))
  );
});

router.post("/drivers/login", async (req, res) => {
  if (isRateLimited(req.ip, req.body)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  // 23-oct-2026: con el código por WhatsApp funcionando, ya no se entra con
  // PIN (4 dígitos) — la app tampoco enseña ese botón. Solo sirve si el
  // servidor no manda códigos (OTP_MODE off), para que nadie se quede fuera.
  if (otpEnabled()) {
    return res.status(403).json({ error: "Ahora se entra con el código por WhatsApp o con tu huella. Cierra la app y vuelve a abrirla." });
  }
  // Antes se entraba solo con el PIN (4 dígitos, 10,000 combinaciones) sin
  // decir de quién es — a quien adivinara CUALQUIER PIN válido le servía,
  // no hacía falta apuntarle a un chofer en particular. Pedir también el
  // teléfono (igual que ya hace el login de pasajero) obliga a saber a
  // quién se le apunta, no solo un número de 4 dígitos cualquiera.
  const { phone, pin } = req.body;
  if (!phone || !pin) {
    return res.status(400).json({ error: "Falta teléfono o PIN" });
  }
  const driver = await db
    .prepare(
      "SELECT id, name, phone, vehicle, vehicle_type, status, cooldown_until, deposit_account FROM drivers WHERE phone = ? AND pin = ? AND deleted_at IS NULL"
    )
    .get(phone, pin);

  if (!driver) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(404).json({ error: "Teléfono o PIN incorrectos" });
  }
  clearAttempts(req.ip);
  res.json(await driverLoginPayload(driver));
});

// Entrar sin PIN: paso 1, código por WhatsApp al teléfono del chofer (mismo
// sistema que el registro). Solo si ese teléfono es chofer.
router.post("/drivers/login-code/send", async (req, res) => {
  const phone = String(req.body.phone || "").replace(/\D/g, "");
  if (phone.length !== 10) {
    return res.status(400).json({ error: "Escribe tu teléfono (10 dígitos)" });
  }
  if (!otpEnabled()) {
    return res.status(400).json({ error: "Por ahora entra con tu PIN" });
  }
  if (!(await db.prepare("SELECT id FROM drivers WHERE phone = ? AND deleted_at IS NULL").get(phone))) {
    return res.status(404).json({ error: "Ese teléfono no es chofer de MotoVecino" });
  }
  if (isSubmissionRateLimited(req.ip)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  const result = await sendOtp(phone, "+52" + phone, req.body.channel === "call", req.body.deviceId, req.ip);
  if (!result.ok) {
    return res.status(result.status).json({ error: result.error, retryIn: result.retryIn });
  }
  recordSubmission(req.ip);
  res.json({ ok: true, channel: result.channel, ...(result.devCode ? { devCode: result.devCode } : {}) });
});

// Paso 2: con el código correcto entra igual que con /drivers/login, y se le
// regresa su PIN para que el celular lo siga usando por dentro.
router.post("/drivers/login-code", async (req, res) => {
  if (isRateLimited(req.ip)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  if (!otpEnabled()) {
    return res.status(400).json({ error: "Por ahora entra con tu PIN" });
  }
  const phone = String(req.body.phone || "").replace(/\D/g, "");
  const driver = phone.length === 10 && await db
    .prepare(
      "SELECT id, name, phone, pin, vehicle, vehicle_type, status, cooldown_until, deposit_account FROM drivers WHERE phone = ? AND deleted_at IS NULL"
    )
    .get(phone);
  if (!driver) {
    return res.status(404).json({ error: "Ese teléfono no es chofer de MotoVecino" });
  }
  const check = await verifyOtp(phone, req.body.code, "+52" + phone);
  if (!check.ok) {
    recordFailedAttempt(req.ip);
    return res.status(check.status).json({ error: check.error });
  }
  clearAttempts(req.ip);
  clearAccount({ phone: driver.phone, driverId: driver.id });
  res.json(await driverLoginPayload(driver));
});

async function driverLoginPayload(driver) {
  const { count: todayCount } = await db
    .prepare(
      `SELECT COUNT(*) as count FROM rides WHERE driver_id = ? AND status = 'completado' AND ${LOCAL_DONE_DATE} = ${LOCAL_TODAY}`
    )
    .get(driver.id);

  const { count: lifetimeTrips } = await db
    .prepare(
      "SELECT COUNT(*) as count FROM rides WHERE driver_id = ? AND status = 'completado'"
    )
    .get(driver.id);

  // El número de cuenta completo no hace falta en el login (se guarda en el
  // celular) — basta saber si ya tiene una para ofrecerle pedir anticipo.
  const { deposit_account, ...driverOut } = driver;
  return { ...driverOut, hasDepositAccount: !!deposit_account, todayCount, lifetimeTrips };
}

// La app de Google Play avisa que la abrieron (una vez por apertura, ver
// isPlayApp() en chofer.html). Con teléfono + PIN, igual que el login.
router.post("/drivers/app-open", async (req, res) => {
  if (isRateLimited(req.ip, req.body)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  const { phone, pin } = req.body || {};
  if (!phone || !pin) return res.status(400).json({ error: "Falta teléfono o PIN" });
  const r = await db
    .prepare(
      `UPDATE drivers SET play_first_open = COALESCE(play_first_open, datetime('now')),
              play_last_open = datetime('now'), play_opens = play_opens + 1
       WHERE phone = ? AND pin = ? AND deleted_at IS NULL`
    )
    .run(phone, pin);
  if (!r.changes) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(404).json({ error: "No autorizado" });
  }
  clearAttempts(req.ip);
  res.json({ ok: true });
});

// Pantalla "Mi perfil" del chofer. Se autentica igual que el login: con su
// propio teléfono + PIN — nunca con un id que mande el cliente, para que
// nadie pueda pedir el perfil (ni el estado de cuenta) de otro chofer.
router.post("/drivers/profile", async (req, res) => {
  if (isRateLimited(req.ip, req.body)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  const { phone, pin } = req.body;
  if (!phone || !pin) {
    return res.status(400).json({ error: "Falta teléfono o PIN" });
  }
  const driver = await db
    .prepare(
      `SELECT id, name, phone, vehicle, vehicle_type, vehicle_color, grupo, grupo_otro, grupo_por_confirmar, numero_unidad, photo, tipo, pin, created_at,
              paid_until, cancel_count, es_fundador, deposit_bank, deposit_account, deposit_holder, deposit_changed_at, city, es_prueba
       FROM drivers WHERE phone = ? AND pin = ? AND deleted_at IS NULL`
    )
    .get(phone, pin);

  if (!driver) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(404).json({ error: "Teléfono o PIN incorrectos" });
  }
  clearAttempts(req.ip);

  const stats = await db
    .prepare(
      `SELECT COUNT(*) AS lifetimeTrips,
              SUM(CASE WHEN ${LOCAL_DONE_DATE} >= date('now', '${LOCAL_OFFSET}', 'start of month') THEN 1 ELSE 0 END) AS tripsMonth,
              SUM(CASE WHEN rating = 1 THEN 1 ELSE 0 END) AS thumbsUp,
              SUM(CASE WHEN rating IS NOT NULL THEN 1 ELSE 0 END) AS ratedCount
       FROM rides WHERE driver_id = ? AND status = 'completado'`
    )
    .get(driver.id);

  const lastPayment = await db
    .prepare(
      "SELECT amount, paid_at, credit_applied FROM driver_payments WHERE driver_id = ? ORDER BY paid_at DESC LIMIT 1"
    )
    .get(driver.id);

  // Viajes completados que todavía no se le han cobrado la cuota de
  // servicio (fija en moto, comisión % con tope en taxi). En un pueblo sin
  // cuota por viaje (SERVICE_FEE = 0) esta sección ni existe, y su tabla
  // `rides` puede no tener la columna `fee_settled_at`.
  const pendingFeeRows = SERVICE_FEE
    ? await db
        .prepare(
          "SELECT ride_type, agreed_price, sin_cuota, city, created_at FROM rides WHERE driver_id = ? AND status = 'completado' AND fee_settled_at IS NULL"
        )
        .all(driver.id)
    : [];
  const pendingRides = pendingFeeRows.length;
  const pendingRidesAmount = pendingFeeRows.reduce((sum, r) => sum + rideFee(r), 0);
  // Saldo a favor por invitaciones: se resta de lo que entrega de cuota.
  try { await checkReferralReward(db, driver.id); } catch (e) { console.error("[referral]", e.message); }
  try { await checkRiderReferralReward(db, driver.id); } catch (e) { console.error("[invita-pasajeros]", e.message); }
  const credit = await creditBalance(db, driver.id);

  // Anticipos que el propio chofer confirmó haber recibido en su cuenta —
  // se van sumando para que lleve la cuenta sin anotarlo aparte.
  const depositTotals = await db
    .prepare(
      `SELECT COUNT(*) AS count,
              COALESCE(SUM(deposit_amount), 0) AS total,
              COALESCE(SUM(CASE WHEN date(deposit_confirmed_at) >= date('now', 'start of month') THEN deposit_amount ELSE 0 END), 0) AS totalMonth,
              COALESCE(SUM(CASE WHEN date(deposit_confirmed_at) >= date('now', '-6 days') THEN deposit_amount ELSE 0 END), 0) AS totalWeek
       FROM rides WHERE driver_id = ? AND deposit_status = 'confirmado'`
    )
    .get(driver.id);
  const recentDeposits = await db
    .prepare(
      `SELECT id, deposit_amount AS amount, deposit_confirmed_at AS confirmedAt, rider_name AS riderName, pickup_label AS pickupLabel
       FROM rides WHERE driver_id = ? AND deposit_status = 'confirmado'
       ORDER BY deposit_confirmed_at DESC LIMIT 10`
    )
    .all(driver.id);

  // "Invita a otro chofer": su código y cómo le va con sus invitados —
  // "activo" = ya completó al menos un viaje de la app.
  const inviteCode = await ensureInviteCode(db, driver.id);
  const invited = await db
    .prepare(
      `SELECT COUNT(*) AS registered,
              SUM(CASE WHEN EXISTS (SELECT 1 FROM rides r WHERE r.driver_id = d.id AND r.status = 'completado') THEN 1 ELSE 0 END) AS active
       FROM drivers d WHERE d.referred_by_driver_id = ? AND d.deleted_at IS NULL`
    )
    .get(driver.id);
  const invitedPending = (await db
    .prepare("SELECT COUNT(*) AS n FROM driver_applications WHERE referred_by_driver_id = ? AND status = 'pendiente'")
    .get(driver.id)).n;

  res.json({
    id: driver.id,
    name: driver.name,
    phone: driver.phone,
    vehicle: driver.vehicle,
    vehicleType: driver.vehicle_type,
    vehicleColor: driver.vehicle_color,
    grupo: driver.grupo,
    grupoOtro: driver.grupo === POR_SU_CUENTA ? driver.grupo_otro || null : null,
    grupoPorConfirmar: driver.grupo_por_confirmar || null,
    // Cómo se llama en su municipio la opción «Otra» (Ticul: «MotoVecino Ticul Choferes»).
    nombreOtra: nombreOtra(driver.city),
    // Ventanita «¿De qué agrupación eres?» (24-nov-2026): sale mientras falte.
    faltaAgrupacion: faltaAgrupacion(driver.city, driver.grupo, driver.grupo_otro, driver.grupo_por_confirmar),
    agrupaciones: faltaAgrupacion(driver.city, driver.grupo, driver.grupo_otro, driver.grupo_por_confirmar)
      ? agrupacionesDe(driver.city).map((a) => ({ nombre: a.nombre, lider: a.lider }))
      : undefined,
    numeroUnidad: driver.numero_unidad,
    ...photoUrls("d", driver.id, driver.photo),
    pin: driver.pin,
    createdAt: driver.created_at,
    cancelCount: driver.cancel_count,
    esFundador: !!driver.es_fundador,
    lifetimeTrips: stats.lifetimeTrips || 0,
    tripsMonth: stats.tripsMonth || 0,
    ratedCount: stats.ratedCount || 0,
    ratingPct: stats.ratedCount ? Math.round((stats.thumbsUp / stats.ratedCount) * 100) : null,
    paidUntil: driver.paid_until,
    lastPayment: lastPayment || null,
    monthlyFee: MONTHLY_FEE,
    trialEndDate: TRIAL_END_DATE,
    pendingRides,
    pendingRidesAmount,
    creditBalance: credit,
    pendingNet: Math.max(0, Math.round((pendingRidesAmount - credit) * 100) / 100),
    // Cuota de SU municipio hoy ($0 en prueba sin costo, ver cities.js).
    serviceFee: serviceFeeFor(driver.city),
    semaforo: semaforoFor(driver.city),
    bankAccount: driver.deposit_account
      ? { bank: driver.deposit_bank, account: driver.deposit_account, holder: driver.deposit_holder }
      : null,
    bankChangedAt: driver.deposit_changed_at || null,
    deposits: { ...depositTotals, recent: recentDeposits },
    earnings: await earningsSummary(db, driver.id),
    invite: {
      code: inviteCode,
      cityLabel: getCityById(driver.city)?.label || null,
      registered: invited.registered || 0,
      active: invited.active || 0,
      pending: invitedPending || 0,
      ...(await referralStatus(db, driver, shortName)),
      // Si falla, solo se esconde la tarjeta del QR; el perfil sigue.
      riders: await riderReferralStatus(db, driver).catch((e) => { console.error("[invita-pasajeros]", e.message); return null; }),
    },
    // Ranking de choferes (27-nov-2026): su lugar en el de esta semana. Si
    // falla, solo no se ve el ranking.
    ranking: await driverRanking(db, driver).catch((e) => { console.error("[ranking]", e.message); return null; }),
  });
});

// Público (lo abre quien recibió el link de invitación): solo dice si el código
// sirve. Desde 23-nov-2026 NO regresa el nombre de quien invita (discreto: a un
// líder lo pueden meter en problemas con otras agrupaciones). El admin sí lo ve.
router.get("/drivers/invite/:code", async (req, res) => {
  const inviter = await findInviter(db, req.params.code);
  if (!inviter) return res.status(404).json({ error: "Invitación no encontrada" });
  res.json({ ok: true });
});

// Cuenta para recibir anticipos (CLABE o tarjeta). La captura el propio
// chofer — a diferencia de nombre/placa, esto no lo avala nadie: es SU
// dinero y SU cuenta. Mandar account vacío la borra (deja de pedir anticipos).
router.post("/drivers/bank-account", async (req, res) => {
  if (isRateLimited(req.ip, req.body)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  const { phone, pin, bank, account, holder } = req.body;
  if (!phone || !pin) {
    return res.status(400).json({ error: "Falta teléfono o PIN" });
  }
  const driver = await db
    .prepare("SELECT id, name, city, deposit_bank, deposit_account FROM drivers WHERE phone = ? AND pin = ? AND deleted_at IS NULL")
    .get(phone, pin);
  if (!driver) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(404).json({ error: "Teléfono o PIN incorrectos" });
  }
  clearAttempts(req.ip);

  if (!String(account ?? "").trim()) {
    await db.prepare("UPDATE drivers SET deposit_bank = NULL, deposit_account = NULL, deposit_holder = NULL WHERE id = ?").run(driver.id);
    const changedAt = await bankChanged(driver, null, null, req.ip);
    return res.json({ ok: true, bankAccount: null, changedAt });
  }

  const normalized = normalizeAccount(account);
  if (normalized.error) return res.status(400).json({ error: normalized.error });
  const cleanBank = String(bank ?? "").trim().slice(0, 40);
  const cleanHolder = String(holder ?? "").trim().slice(0, 80);
  if (!cleanBank) return res.status(400).json({ error: "Escribe el nombre de tu banco" });
  if (!cleanHolder) return res.status(400).json({ error: "Escribe el nombre del titular de la cuenta" });

  await db.prepare("UPDATE drivers SET deposit_bank = ?, deposit_account = ?, deposit_holder = ? WHERE id = ?").run(
    cleanBank, normalized.account, cleanHolder, driver.id
  );
  const changedAt = await bankChanged(driver, cleanBank, normalized.account, req.ip);
  res.json({ ok: true, bankAccount: { bank: cleanBank, account: normalized.account, holder: cleanHolder }, changedAt });
});

// 23-oct-2026: a esta cuenta le depositan los pasajeros, así que si cambia
// (o se quita) queda en el registro del admin de su zona y la app del
// chofer se lo avisa la próxima vez que la abra en OTRO celular — si alguien
// le adivinó el PIN y puso su propia cuenta, se nota rápido. Solo los
// últimos 4 dígitos van al registro. Regresa la fecha del cambio (o la
// anterior si en realidad no cambió nada).
async function bankChanged(driver, newBank, newAccount, ip) {
  const tail = (a) => (a ? "••" + String(a).slice(-4) : "sin cuenta");
  if ((driver.deposit_account || null) === (newAccount || null) && (driver.deposit_bank || null) === (newBank || null)) {
    const row = await db.prepare("SELECT deposit_changed_at FROM drivers WHERE id = ?").get(driver.id);
    return row ? row.deposit_changed_at : null;
  }
  await db.prepare("UPDATE drivers SET deposit_changed_at = datetime('now') WHERE id = ?").run(driver.id);
  const detail = `${driver.name}: ${driver.deposit_bank || ""} ${tail(driver.deposit_account)} → ${newBank || ""} ${tail(newAccount)}`.replace(/\s+/g, " ").trim();
  await db.prepare("INSERT INTO admin_audit (role, zone, action, target_id, detail, ip, ok) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run("chofer", driver.city || null, "cuenta_bancaria_chofer", driver.id, detail.slice(0, 400), ip || null, 1);
  const row = await db.prepare("SELECT deposit_changed_at FROM drivers WHERE id = ?").get(driver.id);
  return row ? row.deposit_changed_at : null;
}

// Ventanita «¿De qué agrupación eres?» (24-nov-2026). Para los choferes que se
// registraron antes de que se preguntara (o con «Otra» sin decir cuál). Solo
// sirve MIENTRAS le falte: ya contestada, la agrupación solo se cambia desde el
// admin (la avala su líder, ver /drivers/photo). Queda en el registro del admin.
router.post("/drivers/agrupacion", async (req, res) => {
  if (isRateLimited(req.ip, req.body)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  const { phone, pin, grupo, grupoOtro } = req.body;
  if (!phone || !pin) {
    return res.status(400).json({ error: "Falta teléfono o PIN" });
  }
  const driver = await db
    .prepare("SELECT id, name, city, grupo, grupo_otro, grupo_por_confirmar FROM drivers WHERE phone = ? AND pin = ? AND deleted_at IS NULL")
    .get(phone, pin);
  if (!driver) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(404).json({ error: "Teléfono o PIN incorrectos" });
  }
  clearAttempts(req.ip);
  const yaGuardada = { error: "Tu agrupación ya está guardada. Si hay que cambiarla, escríbenos a Ayuda." };
  if (!faltaAgrupacion(driver.city, driver.grupo, driver.grupo_otro, driver.grupo_por_confirmar)) {
    return res.status(409).json(yaGuardada);
  }
  const g = grupoValido(driver.city, grupo);
  if (!g) return res.status(400).json({ error: `Elige tu agrupación (o «${nombreOtra(driver.city)}»)` });
  // «¿De qué agrupación vienes?» es opcional (26-nov-2026); si lo escribe, que sirva.
  const otro = g === POR_SU_CUENTA ? grupoOtroValido(grupoOtro) : null;
  if (g === POR_SU_CUENTA && !otro && typeof grupoOtro === "string" && grupoOtro.trim()) {
    return res.status(400).json({ error: "Escribe el nombre completo de tu agrupación, o déjalo vacío" });
  }

  // Jaguar / Alcones: no entra directo al padrón de su líder; queda «por
  // confirmar» hasta que el admin lo confirme (así nadie se mete a una
  // agrupación que no es la suya). Lo que tenía antes no se toca: si el admin
  // dice «No es de ahí», se queda como estaba. «Otra: X» se guarda tal cual.
  const porConfirmar = g !== POR_SU_CUENTA;
  // Solo guarda si nada cambió desde que lo leímos (doble toque o dos
  // celulares a la vez: el segundo recibe 409 y no se anota dos veces).
  const r = porConfirmar
    ? await db.prepare(
        "UPDATE drivers SET grupo_por_confirmar = ? WHERE id = ? AND COALESCE(grupo, '') = ? AND COALESCE(grupo_otro, '') = ? AND COALESCE(grupo_por_confirmar, '') = ?"
      ).run(g, driver.id, driver.grupo || "", driver.grupo_otro || "", driver.grupo_por_confirmar || "")
    : await db.prepare(
        "UPDATE drivers SET grupo = ?, grupo_otro = ?, grupo_por_confirmar = NULL WHERE id = ? AND COALESCE(grupo, '') = ? AND COALESCE(grupo_otro, '') = ? AND COALESCE(grupo_por_confirmar, '') = ?"
      ).run(g, otro, driver.id, driver.grupo || "", driver.grupo_otro || "", driver.grupo_por_confirmar || "");
  if (!r.changes) return res.status(409).json(yaGuardada);
  const antes = driver.grupo ? `${driver.grupo}${driver.grupo_otro ? ` (${driver.grupo_otro})` : ""}` : "sin agrupación";
  const ahora = porConfirmar ? `${g} (por confirmar)` : `${nombreOtra(driver.city)}${otro ? ` (viene de ${otro})` : ""}`;
  await db.prepare("INSERT INTO admin_audit (role, zone, action, target_id, detail, ip, ok) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run("chofer", driver.city || null, "agrupacion_chofer", driver.id, `${driver.name}: ${antes} → ${ahora}`.slice(0, 400), req.ip || null, 1);
  res.json(porConfirmar ? { ok: true, grupoPorConfirmar: g } : { ok: true, grupo: g, grupoOtro: otro });
});

// La foto es lo único que el chofer puede cambiar de su propio perfil.
// Nombre, placa, agrupación y tipo de vehículo los avaló su líder y solo se
// tocan desde el admin — si el chofer pudiera cambiarlos, el aval no valdría.
router.post("/drivers/photo", async (req, res) => {
  if (isRateLimited(req.ip, req.body)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  const { phone, pin, photo, thumb } = req.body;
  if (!phone || !pin) {
    return res.status(400).json({ error: "Falta teléfono o PIN" });
  }
  const driver = await db
    .prepare("SELECT id FROM drivers WHERE phone = ? AND pin = ? AND deleted_at IS NULL")
    .get(phone, pin);

  if (!driver) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(404).json({ error: "Teléfono o PIN incorrectos" });
  }
  clearAttempts(req.ip);
  if (typeof photo !== "string" || !/^data:image\/(jpeg|png|webp);base64,/.test(photo)) {
    return res.status(400).json({ error: "Foto inválida" });
  }
  if (photo.length > 900000) {
    return res.status(413).json({ error: "La foto pesa demasiado, intenta con otra" });
  }

  // Si el cliente (una versión vieja en caché) no manda miniatura, se limpia la
  // anterior: si no, quedaría la miniatura de la foto vieja junto a la nueva.
  await db.prepare("UPDATE drivers SET photo = ?, photo_thumb = ? WHERE id = ?").run(toStored(photo), toStored(cleanThumb(thumb)), driver.id);
  res.json({ ok: true });
});

// Primer paso de "Quiero ser chofer": código por WhatsApp al teléfono que
// escribió (mismo sistema que el registro de pasajero). Así una broma con el
// número de otra persona nunca llega al admin. Con OTP_MODE en "off" responde
// required:false y la solicitud se manda directo, como antes.
router.post("/chofer-solicitudes/otp/send", async (req, res) => {
  const phone = String(req.body.phone || "").replace(/\D/g, "");
  if (phone.length !== 10) {
    return res.status(400).json({ error: "El teléfono debe tener 10 dígitos" });
  }
  if (await db.prepare("SELECT id FROM drivers WHERE phone = ? AND deleted_at IS NULL").get(phone)) {
    return res.status(409).json({ error: "Ese teléfono ya es chofer de MotoVecino. Entra a la app del chofer con tu número." });
  }
  if (await db.prepare("SELECT id FROM driver_applications WHERE phone = ? AND status = 'pendiente'").get(phone)) {
    return res.status(409).json({ error: "Ya recibimos tu solicitud con ese teléfono. Te escribimos pronto por WhatsApp." });
  }
  if (!otpEnabled()) return res.json({ required: false });
  if (isSubmissionRateLimited(req.ip)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  const result = await sendOtp(phone, "+52" + phone, false, req.body.deviceId, req.ip);
  if (!result.ok) {
    return res.status(result.status).json({ error: result.error, retryIn: result.retryIn });
  }
  res.json({ required: true, channel: result.channel, ...(result.devCode ? { devCode: result.devCode } : {}) });
});

router.post("/chofer-solicitudes", async (req, res) => {
  if (isSubmissionRateLimited(req.ip)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  const {
    name, phone, photo, photoPlaca, ineFrente, ineReverso, acceptedLegal, signature, vehicleType, vehicleColor, grupo, grupoOtro, numeroUnidad, viaLiderLink, formalIntent, city,
    emergencyContactName, emergencyContactPhone, referredBy, inviteCode, lat, lng,
  } = req.body;
  for (const img of [photo, photoPlaca, signature, ineFrente, ineReverso]) {
    if (typeof img === "string" && img.length > MAX_APPLICATION_IMAGE_LENGTH) {
      return res.status(413).json({ error: "Una de las fotos pesa demasiado, intenta con otra" });
    }
  }
  // Este formulario es público (sin PIN) — sin este chequeo, cualquiera
  // podía mandar cualquier texto en `photo`/`photoPlaca` (no solo una
  // imagen) y quedaba guardado tal cual en driver_applications.
  for (const img of [photo, photoPlaca, ineFrente, ineReverso]) {
    if (img && (typeof img !== "string" || !/^data:image\/(jpeg|png|webp);base64,/.test(img))) {
      return res.status(400).json({ error: "Una de las fotos no es válida, intenta con otra" });
    }
  }
  const cityId = getCityById(city) ? city : DEFAULT_CITY_ID;
  // Ticul ya vive en este backend (su cajón en el admin) y desde 13-oct-2026
  // recibe solicitudes como Oxkutzcab y Akil.
  // Lugares sin registro todavía (signupClosed, zonas de prueba): la app
  // no enseña el formulario ahí, pero es público y la ciudad la manda él.
  const cityCfg = getCityById(cityId);
  if (cityCfg?.testOnly || cityCfg?.signupClosed) {
    return res.status(400).json({ error: `${getCityById(cityId)?.label || "Ese lugar"} todavía no está disponible en este formulario` });
  }
  // Si el navegador sí entregó GPS (aunque haya caído en el selector manual
  // de ciudad, ej. porque el GPS no resolvió a ninguna ciudad conocida), lo
  // validamos contra el radio real — evita altas "de Tekax" desde fuera de
  // Tekax. Sin GPS (permiso negado) no bloqueamos: no queremos perder un
  // chofer real solo porque no dio permiso de ubicación.
  // A propósito NO se usa el radio ampliado de taxi aquí (ver rides.js) — el
  // viaje foráneo sí puede pedirse desde Peto/Xul, pero darse de alta como
  // chofer sigue exigiendo estar físicamente en Tekax, para cualquier
  // vehículo. Es una decisión de control de quién se vuelve chofer, no un
  // descuido.
  if (!isWithinServiceRadius(cityId, lat, lng)) {
    return res.status(400).json({ error: "MotoVecino todavía no está disponible en tu zona." });
  }
  if (!name || !phone || !photo) {
    return res.status(400).json({ error: "Falta nombre, teléfono o foto" });
  }
  if (!emergencyContactName || !emergencyContactPhone) {
    return res.status(400).json({ error: "Falta el contacto de emergencia" });
  }
  if (!acceptedLegal) {
    return res.status(400).json({ error: "Debes aceptar el aviso legal para continuar" });
  }
  // La firma en pantalla es la evidencia de que el chofer aceptó el Contrato
  // de Prestación de Servicios, no solo el aviso legal (checkbox) — el
  // contador la pidió como respaldo adicional, distinto del aviso legal.
  if (typeof signature !== "string" || !/^data:image\/png;base64,/.test(signature)) {
    return res.status(400).json({ error: "Falta tu firma" });
  }

  // Ya no hay gremios ni líderes que avalen a nadie — todo chofer que aplica
  // entra por su cuenta, así que la segunda foto (chofer con su moto, para
  // verificación interna del admin) se exige siempre, sin importar tipo.
  // Municipio con agrupaciones (Ticul): elegir una, o "Otra agrupación",
  // es obligatorio — es lo que arma el padrón de cada líder.
  // Si no viene el campo (formulario abierto antes de esta versión) se acepta
  // y queda "Sin elegir"/sin color, para no tirarle lo que ya llenó; el
  // formulario nuevo siempre lo manda. Lo que sí venga tiene que ser válido.
  let grupoLimpio = typeof grupo === "string" ? grupo.trim().slice(0, 60) : "";
  if (agrupacionesDe(cityId).length && grupo !== undefined) {
    grupoLimpio = grupoValido(cityId, grupo);
    if (!grupoLimpio) return res.status(400).json({ error: `Elige tu agrupación (o «${nombreOtra(cityId)}»)` });
  }
  // «Otra» → «¿De qué agrupación vienes?»: opcional desde el 26-nov-2026; si lo
  // escribe, que tenga al menos 2 letras.
  const grupoOtroLimpio = grupoLimpio === POR_SU_CUENTA ? grupoOtroValido(grupoOtro) : null;
  if (grupoLimpio === POR_SU_CUENTA && typeof grupoOtro === "string" && grupoOtro.trim() && !grupoOtroLimpio) {
    return res.status(400).json({ error: "Escribe el nombre completo de tu agrupación, o déjalo vacío" });
  }
  const color = vehicleColor === undefined ? null : colorValido(vehicleColor);
  if (vehicleColor !== undefined && !color) return res.status(400).json({ error: "Elige el color de tu vehículo" });
  // Número del mototaxi: obligatorio donde hay agrupaciones (Ticul), opcional
  // en los demás. Igual que la agrupación, un formulario viejo que no lo manda
  // se acepta sin número.
  // Taxi: opcional (el número de agrupación es de los mototaxis).
  const palabra = vehicleType === "taxi" ? "taxi" : "mototaxi";
  const vacio = numeroUnidad === undefined || numeroUnidad === null || String(numeroUnidad).trim() === "";
  const numero = vacio ? null : numeroValido(numeroUnidad);
  if (!vacio && !numero) return res.status(400).json({ error: `El número de tu ${palabra} debe ser solo números, del 1 al 9999` });
  if (agrupacionesDe(cityId).length && vehicleType !== "taxi" && numeroUnidad !== undefined && !numero) {
    return res.status(400).json({ error: `Escribe el número de tu ${palabra}` });
  }
  const tipo = formalIntent ? "formal" : "informal";

  if (!photoPlaca) {
    return res.status(400).json({ error: "Falta la foto de ti con tu moto" });
  }
  // INE (19-dic-2026): ya llegan choferes de municipios donde no los conocemos
  // en persona. Se guarda aparte (tabla ine_fotos, sin respaldo) y se borra sola.
  if (!ineFrente || !ineReverso) {
    return res.status(400).json({ error: "Falta la foto de tu INE (de frente y de atrás)" });
  }

  // Vino con el link de invitación de un chofer: se guarda quién fue. Nadie
  // puede invitarse a sí mismo (mismo teléfono).
  const inviter = await findInviter(db, inviteCode);
  // Se guarda SOLO la versión con números: antes se guardaba el texto tal
  // cual llegaba y alguien podía colar HTML después de sus 10 dígitos (el
  // código por WhatsApp se revisa con los números limpios), que luego se
  // pintaba en el admin.
  const cleanPhone = String(phone).replace(/\D/g, "");
  if (cleanPhone.length !== 10) return res.status(400).json({ error: "El teléfono debe tener 10 dígitos" });
  const cleanEmergencyPhone = String(emergencyContactPhone).replace(/\D/g, "");
  if (cleanEmergencyPhone.length !== 10) return res.status(400).json({ error: "El teléfono del contacto de emergencia debe tener 10 dígitos" });
  const inviterId = inviter && inviter.phone !== cleanPhone ? inviter.id : null;

  if (await db.prepare("SELECT id FROM driver_applications WHERE phone = ? AND status = 'pendiente'").get(cleanPhone)) {
    return res.status(409).json({ error: "Ya recibimos tu solicitud con ese teléfono. Te escribimos pronto por WhatsApp." });
  }
  // El código va al final, después de revisar todo lo demás: si faltaba algo,
  // el código no se gasta y puede corregir sin pedir otro.
  let phoneVerified = 0;
  if (otpEnabled()) {
    const check = await verifyOtp(cleanPhone, req.body.code, "+52" + cleanPhone);
    if (!check.ok) return res.status(check.status).json({ error: check.error });
    phoneVerified = 1;
  }

  // Solicitud + INE juntas: si la INE no se guarda, tampoco la solicitud
  // (si no, se quedaba «pendiente» sin INE y no podía volver a intentar).
  await db.tx(async () => {
  const inserted = await db.prepare(
    "INSERT INTO driver_applications (name, phone, photo, photo_placa, accepted_legal_at, accepted_legal_version, vehicle_type, vehicle_color, grupo, grupo_otro, numero_unidad, tipo, signature, city, emergency_contact_name, emergency_contact_phone, referred_by, referred_by_driver_id, phone_verified, zone) VALUES (?, ?, ?, ?, datetime('now'), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run(
    // Comisarías (Progreso): solo motocarro, y queda en la comisaría donde se registró.
    name, cleanPhone, toStored(photo), toStored(photoPlaca), AVISO_LEGAL_VERSION, vehicleType === "taxi" && !cityCfg?.zones ? "taxi" : "moto", color, grupoLimpio || null, grupoOtroLimpio, numero, tipo, toStored(signature), cityId,
    emergencyContactName.trim().slice(0, 80), cleanEmergencyPhone,
    typeof referredBy === "string" ? referredBy.trim().slice(0, 80) || null : null,
    inviterId,
    phoneVerified,
    cityCfg?.zones ? openZoneAt(cityId, lat, lng)?.id || null : null
  );
  // Tal cual (data URL), sin toStored: así no cae en data/img ni en el respaldo.
  await db.prepare("INSERT INTO ine_fotos (application_id, city, frente, reverso) VALUES (?, ?, ?, ?)")
    .run(inserted.lastInsertRowid, cityId, ineFrente, ineReverso);
  });
  recordSubmission(req.ip);
  res.status(201).json({ ok: true });
});

// ---- Avisos push de viajes nuevos (ver push.js) ----
const push = require("../push");

router.get("/push/public-key", async (req, res) => {
  res.json({ publicKey: (await push.getKeys()).public_key });
});

// Igual que "Mi perfil": se autentica con su teléfono + PIN, nunca con un id.
async function driverFromPhonePin(req, res) {
  if (isRateLimited(req.ip, req.body)) {
    res.status(429).json({ error: RATE_LIMIT_MESSAGE });
    return null;
  }
  const { phone, pin } = req.body;
  const driver = phone && pin
    ? await db.prepare("SELECT id FROM drivers WHERE phone = ? AND pin = ? AND deleted_at IS NULL").get(phone, pin)
    : null;
  if (!driver) {
    recordFailedAttempt(req.ip, req.body);
    res.status(404).json({ error: "Teléfono o PIN incorrectos" });
    return null;
  }
  clearAttempts(req.ip);
  return driver;
}

router.post("/drivers/push/subscribe", async (req, res) => {
  const driver = await driverFromPhonePin(req, res);
  if (!driver) return;
  const endpoint = req.body.endpoint;
  if (!push.isValidEndpoint(endpoint)) return res.status(400).json({ error: "Suscripción no válida" });
  await push.saveSubscription(driver.id, endpoint, req.body.p256dh, req.body.auth);
  res.json({ ok: true });
});

router.post("/drivers/push/unsubscribe", async (req, res) => {
  const driver = await driverFromPhonePin(req, res);
  if (!driver) return;
  if (typeof req.body.endpoint === "string") await push.removeSubscription(driver.id, req.body.endpoint);
  res.json({ ok: true });
});

module.exports = router;
module.exports.driverLoginPayload = driverLoginPayload;
