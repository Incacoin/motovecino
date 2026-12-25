const crypto = require("node:crypto");
const express = require("express");
const db = require("../db");
const { AVISO_LEGAL_VERSION, SERVICE_FEE, TAXI_COMMISSION_RATE, TAXI_COMMISSION_CAP, LAUNCH_DATE, TRIAL_END_DATE, DRIVER_STALE_SECONDS } = require("../constants");
const { recomputeFounders } = require("../founders");
const { isRateLimited, recordFailedAttempt, clearAttempts, RATE_LIMIT_MESSAGE } = require("../pinRateLimit");
const { DEFAULT_CITY_ID, getCityById, ADMIN_ZONES, zoneAt, zoneById, PROGRESO_ZONES, serviceFeeFor, feeFreeSqlCond } = require("../cities");
const { estadoById } = require("../estados");
const { META: META_MUNICIPIO, activo: municipioActivo } = require("../municipios");
// Viajes de municipios en prueba sin costo (cities.js feeFreeUntil): cuota $0.
const FEE_FREE_COND = feeFreeSqlCond();
const { AGRUPACIONES, POR_SU_CUENTA, NOMBRE_OTRA, agrupacionesDe, grupoValido, grupoOtroValido, numeroValido } = require("../agrupaciones");
// «¿Cuál agrupación?» escrito pero que no sirve (una letra): se avisa en vez de
// borrarlo sin decir nada. Vacío sí se acepta (es opcional desde el 26-nov-2026; la app ya no lo pregunta).
const CUAL_CORTO = "Escribe el nombre completo de su agrupación (al menos 2 letras)";
const cualMalEscrito = (v) => typeof v === "string" && v.trim() !== "" && !grupoOtroValido(v);
// Otro chofer del mismo municipio, agrupación y tipo de vehículo con ese
// número (error de dedo o dos con el mismo número): no se bloquea, solo se
// avisa al admin. «Otra agrupación» y sin agrupación no se comparan: ahí hay
// choferes de agrupaciones distintas que pueden tener el mismo número.
async function numeroRepetido(cityId, grupo, vehicleType, numero, exceptId) {
  if (!numero || !grupo || grupo === POR_SU_CUENTA) return null;
  const otro = await db
    .prepare("SELECT name FROM drivers WHERE city = ? AND numero_unidad = ? AND grupo = ? AND COALESCE(vehicle_type, 'moto') = ? AND id != ? AND deleted_at IS NULL")
    .get(cityId, numero, grupo, vehicleType === "taxi" ? "taxi" : "moto", exceptId || 0);
  return otro ? otro.name : null;
}
// "" o nada = sin número; si viene, tiene que ser válido (undefined = inválido).
function adminNumero(valor) {
  if (valor === undefined || valor === null || String(valor).trim() === "") return null;
  return numeroValido(valor) || undefined;
}
const { COLORES_VEHICULO, colorValido } = require("../colores");

// Agrupación que manda el admin para un chofer: en municipio con lista solo
// vale una de la lista, "Por su cuenta" (= «Otra agrupación») o vacío (= sin elegir); en los demás
// sigue el texto libre de antes. undefined = no es válida.
function adminGrupo(cityId, grupo) {
  const texto = typeof grupo === "string" ? grupo.trim() : "";
  if (!texto) return null;
  if (!agrupacionesDe(cityId).length) return texto.slice(0, 60);
  return grupoValido(cityId, texto) || undefined;
}
const { otpDailyStatus } = require("../whatsappOtp");
const { rideFee } = require("../fees");
const { generateRiderPin } = require("./riders");
const { ensureInviteCode } = require("../invites");
const { creditBalance } = require("../referrals");
const { QUALIFYING_RIDE_SQL, settleCourtesy } = require("../riderReferrals");
const ranking = require("../ranking");
const promoters = require("../promoters");
const { AUTO_LIMIT, AUTO_DAYS, AUTO_MIN_DRIVERS, faultSql } = require("../riderBlock");
const { SUSPEND_REASONS, suspendPayload } = require("../driverSuspend");
const { toStored, inflateRow, isRef, toDataUrl } = require("../imageStore");
const {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse,
} = require("@simplewebauthn/server");

// El admin siempre recibió las fotos completas (data URL); ahora viven en
// data/img/ y se arman al responder.
const DRIVER_IMG_COLS = ["photo", "photo_placa", "signature"];

const router = express.Router();

// Los ids son números: algo como /x/abc/... se contesta "no encontrado" (como
// antes con SQLite) en vez de un error de Postgres por el tipo de dato.
const numericParam = (req, res, next, value) => (/^\d{1,9}$/.test(value) ? next() : res.status(404).json({ error: "No encontrado" }));
router.param("id", numericParam);

// Un PIN de admin por ciudad — cada quien solo entra a la suya. Es la misma
// separación que ya existía al tener Tekax y Ticul como apps y bases de datos
// totalmente aparte; ahora que comparten base de datos, esto es lo que
// mantiene esa frontera. ADMIN_PIN (sin sufijo) queda como alias de Tekax
// para no invalidar el PIN que ya se venía usando.
const ADMIN_PINS = {
  tekax: process.env.ADMIN_PIN_TEKAX || process.env.ADMIN_PIN,
  ticul: process.env.ADMIN_PIN_TICUL,
  // Daniel (socio operador de Progreso): solo ve sus 4 comisarías.
  progreso: process.env.ADMIN_PIN_PROGRESO,
};

// ---- Sesiones (6-oct-2026) ----
// Se entra una vez con el PIN y el servidor da un pase (token) que viaja en
// la cabecera Authorization; el PIN ya no va en cada clic. El pase se cierra
// solo tras SESSION_IDLE_MS sin usarse, y como máximo dura SESSION_MAX_MS.
// En la base solo queda el sha256 del pase.
const SESSION_IDLE_MS = 12 * 60 * 60 * 1000;
const SESSION_MAX_MS = 7 * 24 * 60 * 60 * 1000;
const hashToken = (t) => crypto.createHash("sha256").update(t).digest("hex");

async function sessionFromReq(req) {
  const m = /^Bearer\s+([A-Za-z0-9_-]{30,100})$/.exec(req.get("authorization") || "");
  if (!m) return null;
  const s = await db.prepare("SELECT * FROM admin_sessions WHERE token_hash = ? AND revoked_at IS NULL").get(hashToken(m[1]));
  const now = Date.now();
  if (!s || now - s.last_seen_ms > SESSION_IDLE_MS || now > s.expires_ms) return null;
  // Que un rol cuyo PIN ya no existe (ej. se quitó el de Daniel) no siga entrando.
  if (!ADMIN_PINS[s.role]) return null;
  if (now - s.last_seen_ms > 60 * 1000) {
    await db.prepare("UPDATE admin_sessions SET last_seen_ms = ? WHERE id = ?").run(now, s.id);
  }
  return s;
}

async function createSession(role, req) {
  const token = crypto.randomBytes(32).toString("base64url");
  const now = Date.now();
  await db.prepare(
    "INSERT INTO admin_sessions (token_hash, role, created_ms, last_seen_ms, expires_ms, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).run(hashToken(token), role, now, now, now + SESSION_MAX_MS, req.ip || null, String(req.get("user-agent") || "").slice(0, 200));
  return token;
}

// ---- Registro de movimientos ----
// Lo que solo consulta no se anota (listas, resumen, reportes...).
const READ_ONLY_ACTION = /\/(list|stats|status|reports|payments|activity|pending-fees|session|audit|register-options)(\/|$)|^\/admin\/family-rides$|^\/admin\/support\/:id$/;
// Campos que nunca se guardan en el detalle (PINs, fotos, firmas).
const SECRET_FIELDS = new Set(["adminPin", "adminZone", "photo", "photoPlaca", "signature", "image", "logo", "cover", "pin"]);

async function audit({ role, zone, action, targetId, detail, ip, ok = 1 }) {
  await db.prepare(
    "INSERT INTO admin_audit (role, zone, action, target_id, detail, ip, ok) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).run(role || null, zone || null, action, targetId ?? null, detail || null, ip || null, ok ? 1 : 0);
}

function auditDetail(body) {
  const out = {};
  for (const [k, v] of Object.entries(body || {})) {
    if (SECRET_FIELDS.has(k) || v == null || typeof v === "object") continue;
    out[k] = String(v).slice(0, 80);
  }
  const txt = JSON.stringify(out);
  return txt === "{}" ? null : txt.slice(0, 400);
}

// Daniel (PIN de Progreso), 7-oct-2026: opera su zona — choferes (alta,
// editar, PIN, cobros), solicitudes, viajes y alertas para consultar,
// negocios y anuncios (crear, editar, pausar). NO: borrar choferes ni
// pasajeros, marcar cuentas de prueba, borrar anuncios, ver pasajeros,
// prender/apagar comida, anuncios o "pedir para otra persona", borrar
// viajes, ni Movimientos. Todo lo que hace queda en Movimientos del dueño.
const PROGRESO_ALLOWED = new RegExp("^/admin/(" + [
  "login", "logout", "logout-all", "stats",
  "drivers", "drivers/list", "photos/list",
  "drivers/[0-9]+/(paid-until|register-payment|pending-fees|register-trip-fees|payments|activity|reset-pin|vouch|update)",
  "chofer-solicitudes/list", "chofer-solicitudes/[0-9]+/(dismiss|reject|ine)",
  "rides/list", "rides/[0-9]+/delivery-photo", "reports/cancelaciones",
  "businesses/list", "businesses/save", "businesses/[0-9]+/active", "food/status",
  "ally-ads/list", "ally-ads/save", "ally-ads/[0-9]+/active",
].join("|") + ")$");

async function checkAdminPin(req, res, next) {
  if (isRateLimited(req.ip)) {
    return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  }
  let city;
  const session = await sessionFromReq(req);
  if (session) {
    city = session.role;
    req.adminSession = session;
  } else if (req.get("authorization")) {
    return res.status(401).json({ error: "Tu sesión se cerró. Vuelve a entrar con tu PIN.", sessionExpired: true });
  } else {
    city = Object.keys(ADMIN_PINS).find(
      (c) => ADMIN_PINS[c] && req.body.adminPin === ADMIN_PINS[c]
    );
  }
  if (!city) {
    recordFailedAttempt(req.ip);
    audit({ action: "login_fallido", ip: req.ip, ok: 0 }).catch(() => {});
    return res.status(401).json({ error: "PIN de admin incorrecto" });
  }
  clearAttempts(req.ip);
  // Daniel (PIN de Progreso): solo lo de PROGRESO_ALLOWED (arriba).
  if (city === "progreso" && !PROGRESO_ALLOWED.test(req.path)) {
    return res.status(403).json({ error: "Esto solo lo puede hacer el dueño." });
  }
  // El PIN del dueño (Tekax) puede ver todas las zonas de ADMIN_ZONES con el
  // selector del admin, que manda adminZone en cada petición. Cualquier otro
  // PIN (Daniel, Ticul) solo ve la suya, mande lo que mande.
  const zones = city === "tekax" ? ADMIN_ZONES.map((z) => z.id) : [city];
  req.adminZones = zones;
  req.adminCity = zones.includes(req.body.adminZone) ? req.body.adminZone : zones[0];
  req.adminRole = city;
  // Al terminar, si fue una acción que cambia algo y salió bien, se anota.
  res.on("finish", () => {
    const action = req.route ? req.route.path : req.path;
    if (res.statusCode >= 400 || READ_ONLY_ACTION.test(action) || action === "/admin/login") return;
    audit({
      role: city, zone: req.adminCity, action,
      targetId: req.params.id != null ? Number(req.params.id) : null,
      detail: auditDetail(req.body), ip: req.ip,
    }).catch((e) => console.error("[audit]", e.message));
  });
  next();
}

function zoneInfo(id) {
  const z = ADMIN_ZONES.find((x) => x.id === id);
  return { id, label: z ? z.label : getCityById(id)?.label || id, state: z?.state || null, enabled: z ? z.enabled : true };
}

// Confirma que el chofer/solicitud sobre el que se va a actuar es de la
// ciudad de este admin — sin esto, un admin de Tekax podría tocar a un
// chofer de Ticul con solo adivinar/probar su id.
async function assertOwnCity(table, req, res) {
  const row = await db.prepare(`SELECT city FROM ${table} WHERE id = ?`).get(req.params.id);
  if (!row || row.city !== req.adminCity) {
    res.status(404).json({ error: "No encontrado" });
    return false;
  }
  return true;
}

async function generateDriverPin() {
  let pin;
  do {
    pin = String(Math.floor(1000 + Math.random() * 9000));
  } while (await db.prepare("SELECT id FROM drivers WHERE pin = ?").get(pin));
  return pin;
}

// Entrar: con el PIN crea una sesión nueva y regresa su pase (token); con un
// pase vigente (la app se reabrió) solo confirma quién es.
router.post("/admin/login", checkAdminPin, async (req, res) => {
  let token;
  if (!req.adminSession) {
    token = await createSession(req.adminRole, req);
    await audit({ role: req.adminRole, zone: req.adminCity, action: "/admin/login", ip: req.ip });
  }
  res.json({
    ok: true,
    ...(token ? { token } : {}),
    role: req.adminRole,
    city: req.adminCity,
    cityLabel: zoneInfo(req.adminCity).label,
    // Más de una = el selector de zona del dueño.
    zones: req.adminZones.map(zoneInfo),
    // Comisarías de Progreso, para las pestañas y el alta de motocarros.
    comisarias: PROGRESO_ZONES,
    // Agrupaciones por municipio (padrón): el selector de cada chofer y el PDF.
    agrupaciones: AGRUPACIONES,
    porSuCuenta: POR_SU_CUENTA,
    nombresOtra: NOMBRE_OTRA,
    coloresVehiculo: COLORES_VEHICULO,
  });
});

router.post("/admin/drivers", checkAdminPin, async (req, res) => {
  const {
    name, phone, vehicle, tipo, acceptedLegal, photo, photoPlaca, signature, vehicleType, vehicleColor, grupo, grupoOtro, numeroUnidad,
    emergencyContactName, emergencyContactPhone, referredBy, referredByDriverId, applicationId, ineRevisada,
  } = req.body;
  if (!name || !phone) {
    return res.status(400).json({ error: "Falta nombre o teléfono" });
  }
  for (const img of [photo, photoPlaca, signature]) {
    if (img && (typeof img !== "string" || !/^data:image\/(jpeg|png|webp);base64,/.test(img))) {
      return res.status(400).json({ error: "Una de las fotos no es válida" });
    }
  }
  // La ciudad la decide el PIN con el que entró el admin, no un campo que
  // mande el navegador — así nadie puede darse de alta "en otra ciudad".
  const cityId = req.adminCity;
  // Ciudad por comisarías (Progreso): siempre motocarro y con su comisaría.
  const zoned = !!(getCityById(cityId)?.zones || cityId === "progreso");
  const zone = zoned ? zoneById("progreso", req.body.zone) : null;
  if (zoned && !zone) {
    return res.status(400).json({ error: "Escoge la comisaría del motocarro" });
  }
  if (!acceptedLegal) {
    return res.status(400).json({ error: "Confirma que el chofer aceptó el aviso legal" });
  }
  const grupoAlta = adminGrupo(cityId, grupo);
  if (grupoAlta === undefined) return res.status(400).json({ error: "Esa agrupación no existe en este municipio" });
  // «¿De qué agrupación viene?» con «Otra»: opcional (26-nov-2026; la app ya no lo pregunta).
  const grupoOtroAlta = grupoAlta === POR_SU_CUENTA ? grupoOtroValido(grupoOtro) : null;
  if (grupoAlta === POR_SU_CUENTA && cualMalEscrito(grupoOtro)) return res.status(400).json({ error: CUAL_CORTO });
  // Color: opcional desde el admin (vacío = sin dato), pero si viene tiene que ser de la lista.
  const colorAlta = vehicleColor ? colorValido(vehicleColor) : null;
  if (vehicleColor && !colorAlta) return res.status(400).json({ error: "Ese color no está en la lista" });
  const numeroAlta = adminNumero(numeroUnidad);
  if (numeroAlta === undefined) return res.status(400).json({ error: "El número del vehículo debe ser solo números, del 1 al 9999" });

  const existingPhone = await db
    .prepare("SELECT id, name FROM drivers WHERE phone = ? AND deleted_at IS NULL")
    .get(phone);
  if (existingPhone) {
    return res.status(409).json({
      error: `Ese teléfono ya está registrado con el chofer "${existingPhone.name}"`,
    });
  }

  const existingName = await db
    .prepare("SELECT id FROM drivers WHERE lower(trim(name)) = lower(trim(?)) AND deleted_at IS NULL")
    .get(name);
  if (existingName) {
    return res.status(409).json({
      error: `Ya hay un chofer registrado con el nombre "${name}"`,
    });
  }

  const pin = await generateDriverPin();

  // Si viene de una solicitud, la versión del aviso es la que el chofer aceptó
  // al mandarla (puede ser anterior a la de hoy); si no, la actual.
  const fromApp = Number.isInteger(applicationId)
    ? await db.prepare("SELECT accepted_legal_version FROM driver_applications WHERE id = ? AND city = ?").get(applicationId, cityId)
    : null;
  const legalVersion = fromApp?.accepted_legal_version || AVISO_LEGAL_VERSION;

  // Viene de una solicitud que llegó con el link "Invita a otro chofer": el
  // que invitó tiene que ser un chofer real de esta misma ciudad.
  const inviterId = Number.isInteger(referredByDriverId)
    ? (await db.prepare("SELECT id FROM drivers WHERE id = ? AND city = ? AND deleted_at IS NULL").get(referredByDriverId, cityId))?.id ?? null
    : null;

  const result = await db
    .prepare(
      "INSERT INTO drivers (name, phone, vehicle, pin, tipo, accepted_legal_at, accepted_legal_version, photo, photo_placa, signature, vehicle_type, vehicle_color, grupo, grupo_otro, numero_unidad, city, emergency_contact_name, emergency_contact_phone, referred_by, referred_by_driver_id, es_fundador, zone) VALUES (?, ?, ?, ?, ?, datetime('now'), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run(
      name, phone, vehicle || null, pin, tipo === "formal" ? "formal" : "informal", legalVersion, toStored(photo), toStored(photoPlaca), toStored(signature), vehicleType === "taxi" && !zoned ? "taxi" : "moto", colorAlta, grupoAlta, grupoOtroAlta, numeroAlta, cityId,
      emergencyContactName || null, emergencyContactPhone || null, referredBy || null, inviterId, 0, zone ? zone.id : null
    );
  // Viene de una solicitud: se aprobó → su INE se queda 30 días más (aclaraciones)
  // y luego la borra retention.js. Las que se descartan sin aprobar se borran ya.
  if (fromApp) await db.prepare("UPDATE ine_fotos SET resolved_at = datetime('now') WHERE application_id = ? AND resolved_at IS NULL").run(applicationId);
  // «Revisé su INE»: solo cuenta si la solicitud de este municipio sí traía INE.
  if (ineRevisada === true && fromApp && await db.prepare("SELECT id FROM ine_fotos WHERE application_id = ? AND city = ?").get(applicationId, cityId)) {
    await db.prepare("UPDATE drivers SET ine_verificada_at = datetime('now') WHERE id = ?").run(result.lastInsertRowid);
  }
  await ensureInviteCode(db, result.lastInsertRowid);
  // Insignia de "chofer fundador" (simbólica, por haberse sumado temprano):
  // la decide recomputeFounders, que no cuenta las cuentas de prueba.
  await recomputeFounders(db);

  const driver = await db
    .prepare("SELECT id, name, phone, vehicle, pin, status, tipo, photo, photo_placa, signature, vehicle_type, vehicle_color, grupo, grupo_otro, numero_unidad, city, zone, emergency_contact_name, emergency_contact_phone, referred_by, es_fundador FROM drivers WHERE id = ?")
    .get(result.lastInsertRowid);
  driver.numeroRepetido = await numeroRepetido(cityId, grupoAlta, driver.vehicle_type, numeroAlta, driver.id);

  res.status(201).json(inflateRow(driver, DRIVER_IMG_COLS));
});

router.post("/admin/drivers/list", checkAdminPin, async (req, res) => {
  const drivers = await db
    .prepare(
      `SELECT d.id, d.name, d.phone, d.vehicle, d.pin, d.status, d.last_seen, d.paid_until, d.vouched_by, d.vouched_at,
              d.tipo, d.photo, d.photo_placa, d.signature, d.vehicle_type, d.vehicle_color, d.numero_unidad, d.cancel_count, d.cooldown_until, d.grupo, d.grupo_otro, d.grupo_por_confirmar, d.suspended_at, d.suspended_reason, d.suspended_note, d.city, d.zone, d.created_at,
              d.qr_entregado_at, d.triptico_entregado_at, d.grupo_wa_at, d.ine_verificada_at,
              d.emergency_contact_name, d.emergency_contact_phone, d.referred_by, d.es_fundador, d.es_prueba,
              d.play_last_open, d.play_opens,
              d.referred_by_driver_id, (SELECT name FROM drivers WHERE id = d.referred_by_driver_id) AS inviter_name,
              (SELECT COUNT(*) FROM drivers x WHERE x.referred_by_driver_id = d.id AND x.deleted_at IS NULL) AS invited_count,
              (SELECT COUNT(*) FROM riders rr WHERE rr.referred_by_driver_id = d.id AND COALESCE(rr.es_prueba, 0) = 0) AS riders_invited,
              (SELECT COUNT(*) FROM riders r WHERE r.referred_by_driver_id = d.id AND COALESCE(r.es_prueba, 0) = 0
                 AND ${QUALIFYING_RIDE_SQL}) AS riders_invited_active,
              GREATEST(0, (SELECT COALESCE(SUM(amount), 0) FROM driver_credits WHERE driver_id = d.id)
                   - (SELECT COALESCE(SUM(credit_applied), 0) FROM driver_payments WHERE driver_id = d.id)) AS credit_balance,
              (SELECT amount FROM driver_payments WHERE driver_id = d.id ORDER BY paid_at DESC LIMIT 1) AS last_payment_amount,
              (SELECT paid_at FROM driver_payments WHERE driver_id = d.id ORDER BY paid_at DESC LIMIT 1) AS last_payment_at,
              (SELECT COUNT(*) FROM rides WHERE driver_id = d.id AND status = 'completado' AND fee_settled_at IS NULL) AS pending_rides,
              (SELECT COALESCE(SUM(
                 CASE WHEN ride_type = 'taxi' THEN LEAST(COALESCE(agreed_price, 0) * CAST(? AS double precision), CAST(? AS double precision))
                      WHEN COALESCE(sin_cuota, 0) = 1 THEN 0${FEE_FREE_COND ? ` WHEN ${FEE_FREE_COND} THEN 0` : ""} ELSE CAST(? AS double precision) END
               ), 0) FROM rides WHERE driver_id = d.id AND status = 'completado' AND fee_settled_at IS NULL) AS pending_fee_amount,
              (SELECT MAX(connected_at) FROM driver_activity_log WHERE driver_id = d.id) AS last_connected_at
       FROM drivers d
       WHERE d.deleted_at IS NULL AND d.city = ?
       ORDER BY d.created_at DESC`
    )
    .all(TAXI_COMMISSION_RATE, TAXI_COMMISSION_CAP, SERVICE_FEE, req.adminCity);
  res.json(req.body.photoRefs ? drivers : drivers.map((d) => inflateRow(d, DRIVER_IMG_COLS)));
});

// ---- Ranking de choferes (27-nov-2026, ver ranking.js) ----
// Solo el municipio de este admin. Progreso no tiene permiso (PROGRESO_ALLOWED).
router.post("/admin/ranking/list", checkAdminPin, async (req, res) => {
  res.json(await ranking.listCampaigns(db, req.adminCity));
});

router.post("/admin/ranking/create", checkAdminPin, async (req, res) => {
  const r = await ranking.createCampaign(db, req.adminCity, req.body);
  if (r.error) return res.status(400).json(r);
  res.status(201).json(r);
});

// La lista con conteos (termina en /list: solo consulta, no va a Movimientos).
router.post("/admin/ranking/:id/list", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("ranking_campaigns", req, res)) return;
  const c = await ranking.getCampaign(db, req.params.id);
  const rows = await ranking.board(db, c);
  const leader = ranking.leaderOf(c, rows);
  res.json({ campaign: ranking.publicCampaign(c), rows, leaderId: leader ? leader.id : null, cityLabel: getCityById(c.city)?.label || c.city });
});

router.post("/admin/ranking/:id/stop", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("ranking_campaigns", req, res)) return;
  const r = await ranking.stopCampaign(db, req.params.id);
  if (r.error) return res.status(400).json(r);
  res.json(r);
});

router.post("/admin/ranking/:id/exclude", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("ranking_campaigns", req, res)) return;
  const r = await ranking.setExcluded(db, req.params.id, req.body.driverId, req.body.excluded);
  if (r.error) return res.status(400).json(r);
  res.json(r);
});

router.post("/admin/ranking/:id/paid", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("ranking_campaigns", req, res)) return;
  const r = await ranking.markPaid(db, req.params.id, req.body.driverId);
  if (r.error) return res.status(400).json(r);
  res.json(r);
});

// ---- Promotores (27-nov-2026, ver promoters.js) ----
// Solo los del municipio de este admin. El detalle termina en /list para que
// abrirlo no llene Movimientos; crear, editar y pagar sí quedan anotados.
router.post("/admin/promoters/list", checkAdminPin, async (req, res) => {
  res.json({ promoters: await promoters.listPromoters(db, req.adminCity), ridesRequired: promoters.RIDES_REQUIRED, defaultPay: promoters.DEFAULT_PAY });
});

router.post("/admin/promoters/create", checkAdminPin, async (req, res) => {
  const r = await promoters.createPromoter(db, req.adminCity, req.body);
  if (r.error) return res.status(400).json(r);
  res.status(201).json(r);
});

router.post("/admin/promoters/:id/update", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("promoters", req, res)) return;
  const r = await promoters.updatePromoter(db, req.params.id, req.body);
  if (r.error) return res.status(400).json(r);
  res.json(r);
});

router.post("/admin/promoters/:id/list", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("promoters", req, res)) return;
  res.json(await promoters.promoterDetail(db, req.params.id));
});

router.post("/admin/promoters/:id/pay", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("promoters", req, res)) return;
  const r = await promoters.payRiders(db, req.params.id, { riders: req.body.riders, amount: req.body.amount });
  if (r.error) return res.status(r.changed ? 409 : 400).json(r);
  res.json(r);
});

router.post("/admin/promoters/:id/jornada", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("promoters", req, res)) return;
  const r = await promoters.addJornada(db, req.params.id, req.body);
  if (r.error) return res.status(400).json(r);
  res.json(r);
});

// Etiquetas QR para la moto (26-nov-2026): el código de "Invita pasajeros" de
// cada chofer, para imprimir su etiqueta sin pedírsela. Si un chofer nunca ha
// abierto su Perfil, se le crea aquí (es el mismo que luego verá en su app).
// Solo choferes del municipio de este admin; el QR lo dibuja /api/qr/invita.
// (No termina en /list a propósito: crea códigos, y así queda en Movimientos.)
router.post("/admin/drivers/qr-codes", checkAdminPin, async (req, res) => {
  const ids = Array.isArray(req.body.ids) ? [...new Set(req.body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))] : [];
  if (!ids.length || ids.length > 300) return res.status(400).json({ error: "Elige de 1 a 300 choferes" });
  const rows = await db
    .prepare(`SELECT id FROM drivers WHERE deleted_at IS NULL AND city = ? AND id IN (${ids.map(() => "?").join(",")})`)
    .all(req.adminCity, ...ids);
  const out = [];
  for (const r of rows) {
    const code = await ensureInviteCode(db, r.id);
    if (code) out.push({ id: r.id, code });
  }
  res.json(out);
});

router.post("/admin/drivers/:id/paid-until", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("drivers", req, res)) return;
  const { paidUntil } = req.body;
  await db.prepare("UPDATE drivers SET paid_until = ? WHERE id = ?").run(
    paidUntil || null,
    req.params.id
  );
  res.json({ ok: true });
});

router.post("/admin/drivers/:id/register-payment", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("drivers", req, res)) return;
  const driver = await db.prepare("SELECT id, paid_until FROM drivers WHERE id = ?").get(req.params.id);
  if (!driver) {
    return res.status(404).json({ error: "Chofer no encontrado" });
  }

  const amount = Number(req.body.amount);
  if (!amount || amount <= 0) {
    return res.status(400).json({ error: "Monto inválido" });
  }

  const today = new Date().toISOString().slice(0, 10);
  const base = driver.paid_until && driver.paid_until > today ? driver.paid_until : today;
  const periodEnd = new Date(base);
  periodEnd.setDate(periodEnd.getDate() + 30);
  const periodEndStr = periodEnd.toISOString().slice(0, 10);

  await db.prepare(
    "INSERT INTO driver_payments (driver_id, amount, period_start, period_end, concept) VALUES (?, ?, ?, ?, 'mensual')"
  ).run(req.params.id, amount, base, periodEndStr);
  await db.prepare("UPDATE drivers SET paid_until = ? WHERE id = ?").run(periodEndStr, req.params.id);

  res.json({ ok: true, paidUntil: periodEndStr });
});

router.post("/admin/drivers/:id/pending-fees", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("drivers", req, res)) return;
  const rides = await db
    .prepare(
      "SELECT ride_type, agreed_price, sin_cuota, city, created_at FROM rides WHERE driver_id = ? AND status = 'completado' AND fee_settled_at IS NULL"
    )
    .all(req.params.id);
  const amount = rides.reduce((sum, r) => sum + rideFee(r), 0);
  const credit = await creditBalance(db, req.params.id);
  res.json({ count: rides.length, amount, credit, net: Math.max(0, amount - credit), feePerRide: SERVICE_FEE });
});

router.post("/admin/drivers/:id/register-trip-fees", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("drivers", req, res)) return;
  const pendingRides = await db
    .prepare(
      "SELECT id, ride_type, agreed_price, sin_cuota, city, created_at FROM rides WHERE driver_id = ? AND status = 'completado' AND fee_settled_at IS NULL"
    )
    .all(req.params.id);

  if (pendingRides.length === 0) {
    return res.status(400).json({ error: "No hay viajes pendientes de cobrar" });
  }

  // Liquida exactamente los viajes que se contaron arriba (por id), no lo
  // que la misma condición devuelva en este instante: si un chofer entrega
  // otro viaje justo entre el SELECT y el UPDATE, ese viaje nuevo no debe
  // colarse como "ya cobrado" sin haberse sumado al monto ni al pago.
  const ids = pendingRides.map((r) => r.id);
  const placeholders = ids.map(() => "?").join(",");
  const gross = pendingRides.reduce((sum, r) => sum + rideFee(r), 0);
  // Saldo a favor por invitaciones (referrals.js): se resta de lo que el
  // chofer entrega. `amount` queda como lo que de verdad pagó.
  const creditApplied = Math.min(await creditBalance(db, req.params.id), gross);
  const amount = Math.round((gross - creditApplied) * 100) / 100;
  // Marcar los viajes y anotar el pago van juntos (todo o nada). Si otro
  // clic de "Cobrar" ya marcó alguno de estos viajes, no se cobra dos veces.
  const STALE = new Error("ya cobrado");
  try {
    await db.tx(async () => {
      const settled = await db.prepare(
        `UPDATE rides SET fee_settled_at = datetime('now') WHERE id IN (${placeholders}) AND fee_settled_at IS NULL`
      ).run(...ids);
      if (settled.changes !== ids.length) throw STALE;
      await db.prepare(
        "INSERT INTO driver_payments (driver_id, amount, concept, ride_count, credit_applied) VALUES (?, ?, 'viajes', ?, ?)"
      ).run(req.params.id, amount, ids.length, creditApplied);
    });
  } catch (err) {
    if (err === STALE) return res.status(409).json({ error: "Estos viajes ya se habían cobrado. Actualiza la pantalla." });
    throw err;
  }

  res.json({ ok: true, count: ids.length, amount, gross, creditApplied });
});

router.post("/admin/drivers/:id/payments", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("drivers", req, res)) return;
  const payments = await db
    .prepare(
      "SELECT id, amount, period_start, period_end, paid_at, concept, ride_count, credit_applied FROM driver_payments WHERE driver_id = ? ORDER BY paid_at DESC"
    )
    .all(req.params.id);
  res.json(payments);
});

// Minutos conectado hoy y en cuántos días distintos se conectó en la última
// semana — se calcula en JS a partir de las sesiones crudas en vez de una
// consulta SQL gigante, porque a esta escala (pocos choferes) es más simple
// y menos propenso a errores que hacerlo todo en SQLite.
router.post("/admin/drivers/:id/activity", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("drivers", req, res)) return;
  const sessions = await db
    .prepare(
      `SELECT connected_at, disconnected_at FROM driver_activity_log
       WHERE driver_id = ? AND connected_at >= datetime('now', '-7 days')
       ORDER BY connected_at ASC`
    )
    .all(req.params.id);

  const now = Date.now();
  const todayStart = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`).getTime();
  const todayEnd = todayStart + 24 * 60 * 60 * 1000;
  const daysConnected = new Set();
  let connectedTodayMs = 0;

  for (const s of sessions) {
    const start = new Date(`${s.connected_at.replace(" ", "T")}Z`).getTime();
    const end = s.disconnected_at ? new Date(`${s.disconnected_at.replace(" ", "T")}Z`).getTime() : now;
    daysConnected.add(s.connected_at.slice(0, 10));
    if (s.disconnected_at) daysConnected.add(s.disconnected_at.slice(0, 10));

    const overlapStart = Math.max(start, todayStart);
    const overlapEnd = Math.min(end, todayEnd);
    if (overlapEnd > overlapStart) connectedTodayMs += overlapEnd - overlapStart;
  }

  res.json({
    connectedTodayMinutes: Math.round(connectedTodayMs / 60000),
    daysConnected7d: daysConnected.size,
  });
});

// Igual que el de pasajero: si un chofer pierde su PIN, esto le da uno nuevo
// SIN tocar su fila (mismo id) — así conserva su historial de viajes, su
// lugar en el ranking y todo lo demás. Borrarlo y volver a darlo de alta
// perdería todo eso.
router.post("/admin/drivers/:id/reset-pin", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("drivers", req, res)) return;
  const pin = await generateDriverPin();
  await db.prepare("UPDATE drivers SET pin = ? WHERE id = ?").run(pin, req.params.id);
  // PIN nuevo = Google desconectado (si alguien más lo conectó, ya no entra).
  await db.prepare("DELETE FROM user_google WHERE kind = 'driver' AND user_id = ?").run(req.params.id);
  res.json({ ok: true, pin });
});

// Ventanita del chofer (25-nov-2026): dijo «Jaguar» o «Alcones» y queda «por
// confirmar». Confirmar = pasa a su agrupación (y al padrón del líder).
// Rechazar = se borra y su app le vuelve a preguntar.
router.post("/admin/drivers/:id/agrupacion-confirmar", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("drivers", req, res)) return;
  if (typeof req.body.confirmar !== "boolean") return res.status(400).json({ error: "Falta decir si se confirma o no" });
  const ok = req.body.confirmar;
  const d = await db.prepare("SELECT city, grupo_por_confirmar, vehicle_type, numero_unidad FROM drivers WHERE id = ? AND deleted_at IS NULL").get(req.params.id);
  const g = d && grupoValido(d.city, d.grupo_por_confirmar);
  if (!g || g === POR_SU_CUENTA) return res.status(409).json({ error: "Este chofer ya no tiene agrupación por confirmar" });
  const r = ok
    ? await db.prepare("UPDATE drivers SET grupo = ?, grupo_otro = NULL, grupo_por_confirmar = NULL WHERE id = ? AND grupo_por_confirmar = ?").run(g, req.params.id, d.grupo_por_confirmar)
    : await db.prepare("UPDATE drivers SET grupo_por_confirmar = NULL WHERE id = ? AND grupo_por_confirmar = ?").run(req.params.id, d.grupo_por_confirmar);
  if (!r.changes) return res.status(409).json({ error: "Este chofer ya no tiene agrupación por confirmar" });
  // Igual que al editar: avisa si otro de esa agrupación ya trae ese número.
  res.json({ ok: true, grupo: ok ? g : null, numeroRepetido: ok ? await numeroRepetido(d.city, g, d.vehicle_type, d.numero_unidad, Number(req.params.id)) : false });
});

// Entregas (26-nov-2026): casillas «QR entregado», «Tríptico entregado» y
// «En grupo de WhatsApp» por chofer. Solo el admin las ve; guardan la fecha.
// 19-dic-2026: + «INE» (el admin vio su INE, en la solicitud o en persona).
const ENTREGA_COLS = { qr: "qr_entregado_at", triptico: "triptico_entregado_at", grupo: "grupo_wa_at", ine: "ine_verificada_at" };
router.post("/admin/drivers/:id/entrega", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("drivers", req, res)) return;
  const { que, hecho } = req.body;
  if (!Object.hasOwn(ENTREGA_COLS, que) || typeof hecho !== "boolean") return res.status(400).json({ error: "Falta decir qué se entregó" });
  const col = ENTREGA_COLS[que];
  const r = await db.prepare(`UPDATE drivers SET ${col} = ${hecho ? "datetime('now')" : "NULL"} WHERE id = ? AND deleted_at IS NULL`).run(req.params.id);
  if (!r.changes) return res.status(404).json({ error: "Ese chofer ya no existe" });
  const row = await db.prepare(`SELECT ${col} AS at FROM drivers WHERE id = ?`).get(req.params.id);
  res.json({ ok: true, at: row ? row.at : null });
});

router.post("/admin/drivers/:id/vouch", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("drivers", req, res)) return;
  const { vouchedBy } = req.body;
  const vouchedAt = vouchedBy ? new Date().toISOString().slice(0, 10) : null;
  await db.prepare("UPDATE drivers SET vouched_by = ?, vouched_at = ? WHERE id = ?").run(
    vouchedBy || null,
    vouchedAt,
    req.params.id
  );
  res.json({ ok: true });
});

router.post("/admin/drivers/:id/update", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("drivers", req, res)) return;
  const { name, phone, vehicle, tipo, vehicleType, vehicleColor, grupo, grupoOtro, numeroUnidad, referredBy } = req.body;
  if (!name || !phone) {
    return res.status(400).json({ error: "Falta nombre o teléfono" });
  }
  // La ciudad no se toca desde aquí: ya se validó que el chofer es de la
  // ciudad de este admin, y no puede "mudarlo" a otra a la que no tiene acceso.
  const cityId = req.adminCity;

  const existingPhone = await db
    .prepare("SELECT id, name FROM drivers WHERE phone = ? AND deleted_at IS NULL AND id != ?")
    .get(phone, req.params.id);
  if (existingPhone) {
    return res.status(409).json({
      error: `Ese teléfono ya está registrado con el chofer "${existingPhone.name}"`,
    });
  }

  const existingName = await db
    .prepare("SELECT id FROM drivers WHERE lower(trim(name)) = lower(trim(?)) AND deleted_at IS NULL AND id != ?")
    .get(name, req.params.id);
  if (existingName) {
    return res.status(409).json({
      error: `Ya hay un chofer registrado con el nombre "${name}"`,
    });
  }

  // La agrupación solo se toca si el admin la mandó: antes, editar el nombre
  // (sin mandar grupo) la dejaba vacía y el chofer se salía del padrón.
  // Si manda el mismo valor que ya tiene (aunque sea uno viejo que ya no está
  // en la lista, ej. texto libre de antes), no se valida ni se toca: así se
  // puede corregir el nombre sin que lo obligue a cambiar la agrupación.
  const actual = await db.prepare("SELECT grupo, grupo_otro, vehicle_color, numero_unidad, referred_by FROM drivers WHERE id = ?").get(req.params.id);
  const conGrupo = grupo !== undefined && (grupo || null) !== (actual?.grupo || null);
  let grupoNuevo;
  if (conGrupo) {
    grupoNuevo = adminGrupo(cityId, grupo);
    if (grupoNuevo === undefined) return res.status(400).json({ error: "Esa agrupación no existe en este municipio" });
  }
  // «¿Cuál agrupación?»: solo cuenta con «Otra»; si vino se toma ("" = quitarlo),
  // si no vino se queda la de antes. Con otra agrupación se borra.
  const grupoFinal = conGrupo ? grupoNuevo : actual?.grupo ?? null;
  if (grupoFinal === POR_SU_CUENTA && cualMalEscrito(grupoOtro)) return res.status(400).json({ error: CUAL_CORTO });
  const grupoOtroNuevo = grupoFinal !== POR_SU_CUENTA ? null
    : grupoOtro !== undefined ? grupoOtroValido(grupoOtro) : actual?.grupo_otro ?? null;
  // Igual con el color: solo se toca si vino y cambió ("" = quitarlo).
  const conColor = vehicleColor !== undefined && (vehicleColor || null) !== (actual?.vehicle_color || null);
  const colorNuevo = conColor && vehicleColor ? colorValido(vehicleColor) : null;
  if (conColor && vehicleColor && !colorNuevo) return res.status(400).json({ error: "Ese color no está en la lista" });
  // El número también solo se toca si vino ("" = quitarlo).
  const conNumero = numeroUnidad !== undefined;
  const numeroNuevo = conNumero ? adminNumero(numeroUnidad) : actual?.numero_unidad ?? null;
  if (numeroNuevo === undefined) return res.status(400).json({ error: "El número del vehículo debe ser solo números, del 1 al 9999" });
  // "¿Quién lo invitó?" escrito a mano (23-nov-2026): para corregirlo después de
  // aprobar (ej. los que trajo Gabriel sin link). Solo se toca si vino ("" = quitarlo).
  // El link de invitación (referred_by_driver_id) no se toca aquí.
  if (referredBy !== undefined && referredBy !== null && typeof referredBy !== "string") {
    return res.status(400).json({ error: "Quién lo invitó debe ser texto" });
  }
  // Mismo tope que el registro público (80). Si llega igual que lo guardado, no
  // se toca (así editar el teléfono no recorta un texto viejo más largo).
  const refLimpio = referredBy !== undefined ? (referredBy || "").trim() || null : undefined;
  const refNuevo = refLimpio === undefined || refLimpio === (actual?.referred_by ?? null) ? actual?.referred_by ?? null : refLimpio?.slice(0, 80) ?? null;

  await db.prepare(
    "UPDATE drivers SET name = ?, phone = ?, vehicle = ?, tipo = ?, vehicle_type = ?, grupo = ?, grupo_otro = ?," +
      // Si el admin le pone otra agrupación a mano, lo «por confirmar» ya no cuenta.
      (conGrupo ? " grupo_por_confirmar = NULL," : "") +
      " vehicle_color = ?, numero_unidad = ?, referred_by = ?, city = ? WHERE id = ?"
  ).run(
    name, phone, vehicle || null, tipo === "formal" ? "formal" : "informal", vehicleType === "taxi" ? "taxi" : "moto",
    grupoFinal, grupoOtroNuevo, conColor ? colorNuevo : actual?.vehicle_color ?? null, numeroNuevo, refNuevo, cityId, req.params.id
  );

  const driver = await db
    .prepare(
      "SELECT id, name, phone, vehicle, pin, status, last_seen, paid_until, tipo, vehicle_type, vehicle_color, grupo, grupo_otro, numero_unidad, city, created_at FROM drivers WHERE id = ?"
    )
    .get(req.params.id);
  driver.numeroRepetido = await numeroRepetido(cityId, driver.grupo, driver.vehicle_type, driver.numero_unidad, driver.id);
  res.json(driver);
});

// Suspender / reactivar chofer (26-nov-2026, ver driverSuspend.js). Con un
// viaje en curso no se suspende (igual que Eliminar). Al suspender se apaga
// su «Disponible» y sus avisos; su app enseña el aviso al momento.
router.post("/admin/drivers/:id/suspend", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("drivers", req, res)) return;
  if (typeof req.body.suspend !== "boolean") return res.status(400).json({ error: "Falta decir si se suspende o se reactiva" });
  const id = Number(req.params.id);
  if (req.body.suspend) {
    const reason = Object.hasOwn(SUSPEND_REASONS, req.body.reason) ? req.body.reason : null;
    if (!reason) return res.status(400).json({ error: "Elige el motivo" });
    const note = typeof req.body.note === "string" ? req.body.note.replace(/\s+/g, " ").trim().slice(0, 120) || null : null;
    // En una sola consulta: si justo aceptó un viaje, no se suspende.
    const r = await db.prepare(
      `UPDATE drivers SET suspended_at = datetime('now'), suspended_reason = ?, suspended_note = ?, status = 'offline'
       WHERE id = ? AND NOT EXISTS (SELECT 1 FROM rides WHERE driver_id = ? AND status IN ('aceptado', 'llegue', 'en_curso'))`
    ).run(reason, note, id, id);
    if (r.changes === 0) return res.status(409).json({ error: "Este chofer trae un viaje en este momento. Suspéndelo cuando termine." });
    await require("../push").setWantsRides(id, false);
    // Lo que prometió antes ya no vale: contraofertas de taxi, propuestas y
    // agendados confirmados (vuelven a quedar libres, se avisa al pasajero).
    await require("./rides").closeDriverOtherOffers(id);
    await require("./bookings").releaseDriverBookings(id);
    require("../realtime").notifyDriver(id, "suspended", suspendPayload({ suspended_reason: reason, suspended_note: note }));
  } else {
    await db.prepare("UPDATE drivers SET suspended_at = NULL, suspended_reason = NULL, suspended_note = NULL WHERE id = ?").run(id);
    require("../realtime").notifyDriver(id, "unsuspended", {});
  }
  res.json({ ok: true });
});

router.post("/admin/drivers/:id/delete", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("drivers", req, res)) return;
  const activeRide = await db
    .prepare("SELECT id FROM rides WHERE driver_id = ? AND status IN ('aceptado', 'llegue', 'en_curso')")
    .get(req.params.id);
  if (activeRide) {
    return res.status(409).json({ error: "Este chofer tiene un viaje activo en este momento, no se puede eliminar todavía" });
  }
  // Soft delete: conserva la fila (y su nombre en el historial de viajes),
  // solo lo saca de la lista de choferes activos y le cierra el acceso.
  await db.prepare("UPDATE drivers SET deleted_at = datetime('now'), status = 'offline' WHERE id = ?").run(req.params.id);
  // Ya no puede entrar con Google (y no se guarda su cuenta de Google).
  await db.prepare("DELETE FROM user_google WHERE kind = 'driver' AND user_id = ?").run(req.params.id);
  // Si era fundador, su lugar pasa al siguiente chofer real.
  await recomputeFounders(db);
  res.json({ ok: true });
});

// Marca/desmarca una cuenta como de prueba: no ocupa lugar de fundador ni
// entra al ranking de Top chofer.
router.post("/admin/drivers/:id/test-account", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("drivers", req, res)) return;
  await db.prepare("UPDATE drivers SET es_prueba = ? WHERE id = ?").run(req.body.esPrueba ? 1 : 0, req.params.id);
  await recomputeFounders(db);
  res.json({ ok: true });
});

// 25-oct-2026: "Cambiar municipio" — solo el PIN del dueño (el único que ve
// varias zonas). Sirve para probar con una cuenta en otro municipio (ej. el
// dueño en Ticul) sin borrar y volver a dar de alta. La comisaría (Progreso)
// es de su municipio, así que se limpia al mudarlo. Con un viaje en curso no
// se mueve: el viaje se quedaría a medias en el cajón de antes.
router.post("/admin/drivers/:id/move-city", checkAdminPin, async (req, res) => {
  if (req.adminRole !== "tekax") {
    return res.status(403).json({ error: "Esto solo lo puede hacer el dueño." });
  }
  if (!await assertOwnCity("drivers", req, res)) return;
  const toCity = req.body.toCity;
  if (!req.adminZones.includes(toCity) || !getCityById(toCity)) {
    return res.status(400).json({ error: "Municipio no válido" });
  }
  if (toCity === req.adminCity) {
    return res.status(400).json({ error: "Ya está en ese municipio" });
  }
  const active = await db
    .prepare("SELECT id FROM rides WHERE driver_id = ? AND status IN ('aceptado', 'llegue', 'en_curso')")
    .get(req.params.id);
  if (active) {
    return res.status(409).json({ error: "Tiene un viaje en curso. Espera a que termine para cambiarlo." });
  }
  // La agrupación es de cada municipio (Jaguar es de Ticul): al mudarlo se
  // borra y se vuelve a elegir en el municipio nuevo.
  await db.prepare("UPDATE drivers SET city = ?, zone = NULL, grupo = NULL, grupo_otro = NULL, grupo_por_confirmar = NULL, numero_unidad = NULL WHERE id = ?").run(toCity, req.params.id);
  res.json({ ok: true, city: toCity, cityLabel: getCityById(toCity).label });
});

router.post("/admin/chofer-solicitudes/list", checkAdminPin, async (req, res) => {
  const apps = await db
    .prepare(
      "SELECT a.id, a.name, a.phone, a.photo, a.photo_placa, a.signature, a.status, a.created_at, a.accepted_legal_at, a.accepted_legal_version, a.vehicle_type, a.vehicle_color, a.grupo, a.grupo_otro, a.numero_unidad, a.tipo, a.city, a.emergency_contact_name, a.emergency_contact_phone, a.referred_by, a.referred_by_driver_id, a.phone_verified, a.zone, inv.name AS inviter_name, EXISTS (SELECT 1 FROM ine_fotos f WHERE f.application_id = a.id) AS tiene_ine FROM driver_applications a LEFT JOIN drivers inv ON inv.id = a.referred_by_driver_id WHERE a.status = 'pendiente' AND a.city = ? ORDER BY a.created_at DESC"
    )
    .all(req.adminCity);
  res.json(req.body.photoRefs ? apps : apps.map((a) => inflateRow(a, DRIVER_IMG_COLS)));
});

// 10-oct-2026: el admin refrescaba la lista cada pocos segundos y cada vez
// bajaba TODAS las fotos completas (≈2.4 GB en 10 días de ancho de banda de
// Render). Ahora las listas mandan solo la referencia ("img:<hash>", con
// photoRefs: true) y el admin pide aquí las que todavía no tiene. Como el
// nombre es el hash de la foto, la misma referencia siempre es la misma foto
// y el admin la guarda sin volver a pedirla.
// Solo fotos de choferes o solicitudes de las zonas que ve ese PIN.
const MAX_PHOTO_REFS = 60;
router.post("/admin/photos/list", checkAdminPin, async (req, res) => {
  const refs = [...new Set((Array.isArray(req.body.refs) ? req.body.refs : []).filter(isRef))].slice(0, MAX_PHOTO_REFS);
  const photos = {};
  for (const ref of refs) {
    const owner = await db.prepare(
      `SELECT city FROM drivers WHERE photo = ? OR photo_placa = ? OR signature = ?
       UNION ALL SELECT city FROM driver_applications WHERE photo = ? OR photo_placa = ? OR signature = ?`
    ).all(ref, ref, ref, ref, ref, ref);
    if (!owner.some((o) => req.adminZones.includes(o.city))) continue;
    const url = toDataUrl(ref);
    if (url) photos[ref] = url;
  }
  res.json({ photos });
});

// INE de una solicitud (19-dic-2026): se pide aparte, una por una, solo del
// municipio de ese PIN. No termina en /list → queda en Movimientos quién la vio.
router.post("/admin/chofer-solicitudes/:id/ine", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("driver_applications", req, res)) return;
  const f = await db.prepare("SELECT frente, reverso FROM ine_fotos WHERE application_id = ? ORDER BY id DESC LIMIT 1").get(req.params.id);
  if (!f) return res.status(404).json({ error: "Esta solicitud no trae INE (o ya se borró)" });
  res.set("Cache-Control", "no-store");
  res.json({ frente: f.frente, reverso: f.reverso });
});

// Descartada: si NO se aprobó (sin resolved_at), su INE se borra en el momento.
// Si se aprobó (el admin la descarta justo después del alta), ya trae
// resolved_at y se queda 30 días (retention.js).
router.post("/admin/chofer-solicitudes/:id/dismiss", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("driver_applications", req, res)) return;
  await db.prepare("UPDATE driver_applications SET status = 'descartada' WHERE id = ?").run(
    req.params.id
  );
  await db.prepare("DELETE FROM ine_fotos WHERE application_id = ? AND resolved_at IS NULL").run(req.params.id);
  res.json({ ok: true });
});

// "Rechazar con amabilidad": el admin ya le mandó el mensaje por su WhatsApp;
// aquí solo queda anotado que se le contestó y por qué.
const REJECT_REASONS = ["vehiculo", "zona", "otro"];
router.post("/admin/chofer-solicitudes/:id/reject", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("driver_applications", req, res)) return;
  const reason = REJECT_REASONS.includes(req.body.reason) ? req.body.reason : "otro";
  await db.prepare("UPDATE driver_applications SET status = 'rechazada', reject_reason = ? WHERE id = ?").run(
    reason, req.params.id
  );
  // Rechazada: su INE ya no sirve de nada, se borra en el momento.
  await db.prepare("DELETE FROM ine_fotos WHERE application_id = ?").run(req.params.id);
  res.json({ ok: true });
});

// «Fuera de zona» (24-dic-2026): cuentas sin municipio confirmado. Siguen con
// city = 'tekax' por dentro (es el cajón por defecto), pero no son gente de
// Tekax: abrieron la app en otro lado o no dieron ubicación, y nunca han pedido
// viaje, agendado ni comprado a un negocio. En cuanto abren la app en un municipio abierto o piden viaje, salen
// solas de aquí (city_located, ver /riders/locate y rides.js).
const fueraSql = (t) => `(${t}.city = '${DEFAULT_CITY_ID}' AND ${t}.city_located = 0 AND NOT EXISTS (SELECT 1 FROM rides fz WHERE fz.rider_id = ${t}.id) AND NOT EXISTS (SELECT 1 FROM ride_bookings fb WHERE fb.rider_id = ${t}.id) AND NOT EXISTS (SELECT 1 FROM business_orders fo WHERE fo.rider_id = ${t}.id))`;

// Por estado: cuentas ya hechas + lista de espera. Solo el dueño (junta
// teléfonos de todo el país).
router.post("/admin/fuera-zona/list", checkAdminPin, async (req, res) => {
  if (req.adminRole !== "tekax") return res.status(403).json({ error: "Esto solo lo puede hacer el dueño." });
  const [cuentas, espera] = await Promise.all([
    db.prepare(`SELECT r.estado, COUNT(*) AS n FROM riders r WHERE r.es_prueba = 0 AND ${fueraSql("r")} GROUP BY r.estado`).all(),
    db.prepare("SELECT id, kind, name, phone, municipio_id, municipio, estado, vehiculo, conoce, encargado, localidad, created_at FROM lista_espera ORDER BY updated_at DESC, id DESC").all(),
  ]);
  const rows = new Map();
  const row = (id) => {
    const key = id || "sin";
    if (!rows.has(key)) rows.set(key, { id: key, label: key === "sin" ? "Sin confirmar" : key === "otro" ? "Otro país" : estadoById(key)?.label || key, cuentas: 0, pasajeros: 0, choferes: 0 });
    return rows.get(key);
  };
  for (const c of cuentas) row(c.estado).cuentas = Number(c.n) || 0;
  for (const e of espera) row(e.estado)[e.kind === "chofer" ? "choferes" : "pasajeros"]++;
  // Municipios más cerca de juntar su grupo de choferes.
  const mpios = new Map();
  for (const e of espera) {
    if (!mpios.has(e.municipio_id)) mpios.set(e.municipio_id, { id: e.municipio_id, name: e.municipio, estadoLabel: estadoById(e.estado)?.label || e.estado, activo: !!municipioActivo(e.municipio_id), choferes: 0, pasajeros: 0, conoce: 0, encargados: 0, partes: new Map() });
    const m = mpios.get(e.municipio_id);
    // De qué parte del municipio son los choferes («hool» y «Hool» son la misma).
    if (e.kind === "chofer") {
      const k = (e.localidad || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
      const p = m.partes.get(k) || { name: e.localidad || "sin decir", n: 0 };
      p.n++; m.partes.set(k, p);
    }
    if (e.kind === "chofer") { m.choferes++; m.conoce += Number(e.conoce) || 0; m.encargados += Number(e.encargado) ? 1 : 0; } else m.pasajeros++;
  }
  const last = (r) => (r.id === "sin" ? 2 : r.id === "otro" ? 1 : 0);
  res.json({
    estados: [...rows.values()].sort((a, b) => last(a) - last(b) || (b.pasajeros + b.choferes + b.cuentas) - (a.pasajeros + a.choferes + a.cuentas) || a.label.localeCompare(b.label, "es")),
    meta: META_MUNICIPIO,
    municipios: [...mpios.values()].map((m) => ({ ...m, partes: [...m.partes.values()].sort((a, b) => b.n - a.n) })).sort((a, b) => b.choferes - a.choferes || b.encargados - a.encargados || b.pasajeros - a.pasajeros || a.name.localeCompare(b.name, "es")),
    espera: espera.map((e) => ({ ...e, estadoLabel: estadoById(e.estado)?.label || e.estado })),
  });
});

// Quitar a alguien de la lista de espera (lo pidió, o ya se le atendió).
router.post("/admin/fuera-zona/:id/delete", checkAdminPin, async (req, res) => {
  if (req.adminRole !== "tekax") return res.status(403).json({ error: "Esto solo lo puede hacer el dueño." });
  const r = await db.prepare("DELETE FROM lista_espera WHERE id = ?").run(req.params.id);
  if (!r.changes) return res.status(404).json({ error: "No encontrado" });
  res.json({ ok: true });
});

router.post("/admin/riders/list", checkAdminPin, async (req, res) => {
  const riders = await db
    .prepare(
      `SELECT r.id, r.name, r.phone, r.created_at, r.last_ride_at, r.no_show_count, r.es_prueba,
              r.play_last_open, r.play_opens, r.estado, CASE WHEN ${fueraSql("r")} THEN 1 ELSE 0 END AS fuera,
              (SELECT COUNT(*) FROM rides WHERE rider_id = r.id AND status = 'completado') AS trips,
              (SELECT COUNT(*) FROM blocked_phones b WHERE b.phone = r.phone) AS bloqueado,
              (SELECT COUNT(*) FROM rides x WHERE x.rider_id = r.id AND ${faultSql("x")} AND x.updated_at >= datetime('now', '-${AUTO_DAYS} days')
                 AND (r.no_show_reset_at IS NULL OR x.updated_at > r.no_show_reset_at)) AS faltas,
              (SELECT COUNT(DISTINCT x.driver_id) FROM rides x WHERE x.rider_id = r.id AND ${faultSql("x")} AND x.updated_at >= datetime('now', '-${AUTO_DAYS} days')
                 AND (r.no_show_reset_at IS NULL OR x.updated_at > r.no_show_reset_at)) AS faltas_choferes
       FROM riders r
       WHERE r.city = ?
       ORDER BY r.created_at DESC`
    )
    .all(req.adminCity);
  // «Pausado»: frenado solo por faltas recientes (misma regla que riderBlock.js).
  for (const r of riders) {
    r.bloqueado = Number(r.bloqueado) > 0;
    r.fuera = Number(r.fuera) > 0;
    r.estado = r.fuera ? (r.estado === "otro" ? "Otro país" : estadoById(r.estado)?.label || "Sin confirmar") : null;
    r.pausado = !r.bloqueado && Number(r.faltas) >= AUTO_LIMIT && Number(r.faltas_choferes) >= AUTO_MIN_DRIVERS;
    delete r.faltas_choferes;
  }
  res.json(riders);
});

// Quién abre MotoVecino desde la app de Google Play (pasajeros y choferes de
// todas las zonas). Solo el dueño: junta teléfonos de todas las zonas.
router.post("/admin/play-users/list", checkAdminPin, async (req, res) => {
  if (req.adminRole !== "tekax") return res.status(403).json({ error: "Esto solo lo puede hacer el dueño." });
  const rows = await db
    .prepare(
      `SELECT 'pasajero' AS kind, id, name, phone, city, es_prueba, play_first_open, play_last_open, play_opens
       FROM riders WHERE play_last_open IS NOT NULL
       UNION ALL
       SELECT 'chofer' AS kind, id, name, phone, city, es_prueba, play_first_open, play_last_open, play_opens
       FROM drivers WHERE play_last_open IS NOT NULL AND deleted_at IS NULL
       ORDER BY play_last_open DESC`
    )
    .all();
  res.json(rows);
});

// Marca/desmarca un pasajero como cuenta de prueba: sus viajes dejan de
// contar en el resumen del admin (/admin/stats). No borra nada.
router.post("/admin/riders/:id/test-account", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("riders", req, res)) return;
  await db.prepare("UPDATE riders SET es_prueba = ? WHERE id = ?").run(req.body.esPrueba ? 1 : 0, req.params.id);
  res.json({ ok: true });
});

// Único recurso de soporte hoy: si un pasajero pierde su PIN (o cambia de
// celular sin haberlo apuntado), no hay forma de recuperarlo solo — el admin
// le genera uno nuevo y se lo pasa por su cuenta (llamada, WhatsApp, etc.).
router.post("/admin/riders/:id/reset-pin", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("riders", req, res)) return;
  const pin = await generateRiderPin();
  await db.prepare("UPDATE riders SET pin = ? WHERE id = ?").run(pin, req.params.id);
  // PIN nuevo = Google desconectado (si alguien más lo conectó, ya no entra).
  await db.prepare("DELETE FROM user_google WHERE kind = 'rider' AND user_id = ?").run(req.params.id);
  res.json({ ok: true, pin });
});

// Bloquear / desbloquear pasajero (26-nov-2026, ver riderBlock.js). El bloqueo
// va por número: sigue aunque se borre la cuenta y se registre otra vez.
// Desbloquear también quita la pausa automática (las faltas de antes ya no cuentan).
router.post("/admin/riders/:id/block", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("riders", req, res)) return;
  if (typeof req.body.block !== "boolean") return res.status(400).json({ error: "Falta decir si se bloquea o se desbloquea" });
  const rider = await db.prepare("SELECT id, phone, city FROM riders WHERE id = ?").get(req.params.id);
  if (!rider) return res.status(404).json({ error: "Pasajero no encontrado" });
  if (req.body.block) {
    await db.prepare("INSERT OR IGNORE INTO blocked_phones (phone, city, reason) VALUES (?, ?, ?)")
      .run(rider.phone, rider.city, "Bloqueado desde el panel");
  } else {
    await db.prepare("DELETE FROM blocked_phones WHERE phone = ?").run(rider.phone);
    await db.prepare("UPDATE riders SET no_show_reset_at = datetime('now') WHERE id = ?").run(rider.id);
  }
  res.json({ ok: true });
});

// A diferencia de los choferes (que se "esconden" con deleted_at porque su
// nombre debe seguir viéndose en el historial de viajes ya cobrado), un
// pasajero sin viajes completados no deja ningún historial que proteger —
// se borra la fila de verdad, para limpiar cuentas de prueba/basura.
// Con viajes completados, no se deja borrar aquí (evita perder ese
// historial sin querer); si de verdad hay que quitarlo, es un caso especial
// que se atiende aparte, no desde este botón.
router.post("/admin/riders/:id/delete", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("riders", req, res)) return;
  const { trips } = await db
    .prepare("SELECT COUNT(*) AS trips FROM rides WHERE rider_id = ? AND status = 'completado'")
    .get(req.params.id);
  // "Invita a tu vecino": si a un chofer todavía se le debe un viaje cortesía
  // de este pasajero, borrarlo haría desaparecer esa deuda. Primero pagar.
  const owed = await db
    .prepare("SELECT COUNT(*) AS n FROM rides WHERE rider_id = ? AND courtesy_amount > 0 AND courtesy_paid_how IS NULL")
    .get(req.params.id);
  if (Number(owed.n) > 0) {
    return res.status(409).json({ error: "Tiene viajes cortesía sin pagar al chofer — págalos primero (Pasajeros → Viajes cortesía por pagar)" });
  }
  // Escotilla para casos de excepción (una cuenta de prueba propia con viajes
  // también de prueba): nunca la manda el botón del admin, solo una llamada
  // directa con este flag explícito. Sin él, el bloqueo de arriba se aplica
  // igual que siempre — esto no debilita la protección para nadie más.
  if (trips > 0 && !(req.body.forceDeleteConfirmedTestTrips === trips)) {
    return res.status(409).json({ error: `Tiene ${trips} viaje(s) completado(s) — no se puede eliminar` });
  }
  // rides.rider_id tiene una llave foránea hacia riders(id) — el motor de
  // SQLite que usa este proyecto la exige por defecto. Un viaje cancelado o
  // abandonado (no es historial real, no lo protege el conteo de arriba)
  // igual apunta al pasajero y bloquea el DELETE si no se limpia primero.
  // Las ofertas de taxi (ride_offers) también apuntan al viaje: van primero.
  // Todo o nada: si algo falla a medias, el pasajero queda como estaba.
  await db.tx(async () => {
    await db.prepare(
      trips > 0
        ? "DELETE FROM ride_offers WHERE ride_id IN (SELECT id FROM rides WHERE rider_id = ?)"
        : "DELETE FROM ride_offers WHERE ride_id IN (SELECT id FROM rides WHERE rider_id = ? AND status != 'completado')"
    ).run(req.params.id);
    await db.prepare("DELETE FROM rides WHERE rider_id = ? AND status != 'completado'").run(req.params.id);
    if (trips > 0) {
      await db.prepare("DELETE FROM rides WHERE rider_id = ? AND status = 'completado'").run(req.params.id);
    }
    // Viajes agendados (routes/bookings.js) y sus avisos.
    await db.prepare("DELETE FROM booking_offers WHERE booking_id IN (SELECT id FROM ride_bookings WHERE rider_id = ?)").run(req.params.id);
    await db.prepare("DELETE FROM booking_push_subs WHERE booking_id IN (SELECT id FROM ride_bookings WHERE rider_id = ?)").run(req.params.id);
    await db.prepare("DELETE FROM booking_messages WHERE booking_id IN (SELECT id FROM ride_bookings WHERE rider_id = ?)").run(req.params.id);
    await db.prepare("DELETE FROM ride_bookings WHERE rider_id = ?").run(req.params.id);
    // "Invita a tu vecino": sus cortesías ganadas y el lazo con sus invitados.
    await db.prepare("DELETE FROM rider_friend_rewards WHERE rider_id = ?").run(req.params.id);
    await db.prepare("UPDATE riders SET referred_by_rider_id = NULL WHERE referred_by_rider_id = ?").run(req.params.id);
    // Sus monedas y canjes NO se borran: ya pueden estar en la blockchain y en
    // la cuenta del negocio aliado; borrarlos descuadraría los dos.
    // Su cuenta de Google conectada (entrar con Google).
    await db.prepare("DELETE FROM user_google WHERE kind = 'rider' AND user_id = ?").run(req.params.id);
    await db.prepare("DELETE FROM riders WHERE id = ?").run(req.params.id);
  });
  res.json({ ok: true, deletedTrips: trips });
});

// "Invita a tu vecino" (26-nov-2026): viajes cortesía que MotoVecino le debe
// al chofer. Se pagan en la oficina en efectivo o se pasan a su saldo a favor.
router.post("/admin/courtesies/list", checkAdminPin, async (req, res) => {
  const rows = await db
    .prepare(
      `SELECT r.id, r.completed_at, r.courtesy_amount, r.courtesy_paid_how, r.courtesy_paid_at, r.courtesy_choice, d.name AS driver_name, d.numero_unidad
       FROM rides r LEFT JOIN drivers d ON d.id = r.driver_id
       WHERE r.city = ? AND r.status = 'completado' AND r.courtesy_amount > 0
       ORDER BY (r.courtesy_paid_how IS NULL) DESC, r.completed_at DESC LIMIT 200`
    )
    .all(req.adminCity);
  res.json(rows);
});

router.post("/admin/courtesies/:id/pay", checkAdminPin, async (req, res) => {
  if (!await assertOwnCity("rides", req, res)) return;
  const out = await settleCourtesy(db, Number(req.params.id), req.body.how);
  if (out.error) return res.status(409).json({ error: out.error });
  res.json({ ok: true });
});

router.post("/admin/rides/list", checkAdminPin, async (req, res) => {
  const rides = await db
    .prepare(
      `SELECT r.id, r.rider_name, r.rider_phone, r.pickup_label, r.dest_label,
              r.passengers, r.children, r.status, r.created_at, r.updated_at, r.driver_disconnected_at, r.rating, r.ride_type,
              r.cancelled_by, r.cancel_reason, r.agreed_price, r.deposit_amount, r.deposit_status, r.extra,
              r.pickup_lat, r.pickup_lng, d.name AS driver_name,
              r.service_kind, r.delivery_confirmed, r.delivery_code_attempts,
              (r.delivery_code IS NOT NULL) AS delivery_code_required, (r.delivery_photo IS NOT NULL) AS has_delivery_photo
       FROM rides r
       LEFT JOIN drivers d ON d.id = r.driver_id
       WHERE r.city = ?
       ORDER BY r.updated_at DESC
       LIMIT 50`
    )
    .all(req.adminCity);
  // Comisaría de cada viaje (Progreso), para las pestañas del admin.
  // Daniel no ve el teléfono del pasajero (datos privados, solo el dueño).
  res.json(rides.map(({ pickup_lat, pickup_lng, rider_phone, ...r }) => ({
    ...r,
    ...(req.adminRole === "progreso" ? {} : { rider_phone }),
    zone: zoneAt(req.adminCity, pickup_lat, pickup_lng)?.id || null,
  })));
});

// Buscar un viaje por su número (14-oct): las quejas por WhatsApp llegan con
// "(viaje #840)". Solo de las zonas de este admin; Daniel no ve teléfonos.
router.post("/admin/rides/:id/detail", checkAdminPin, async (req, res) => {
  const r = await db.prepare(
    `SELECT r.id, r.city, r.status, r.ride_type, r.service_kind, r.rider_name, r.rider_phone, r.rider_id,
            r.pickup_label, r.dest_label, r.pickup_lat, r.pickup_lng, r.dest_lat, r.dest_lng,
            r.passengers, r.children, r.offer_price, r.agreed_price, r.extra, r.driver_earnings,
            r.rating, r.cancelled_by, r.cancel_reason, r.created_at, r.completed_at, r.updated_at,
            r.for_name, r.for_note, r.deposit_amount, r.deposit_status, r.business_id,
            d.id AS driver_id, d.name AS driver_name, d.phone AS driver_phone, d.vehicle AS driver_vehicle
     FROM rides r LEFT JOIN drivers d ON d.id = r.driver_id WHERE r.id = ?`
  ).get(Number(req.params.id));
  if (!r || !req.adminZones.includes(r.city)) return res.status(404).json({ error: "No encontramos ese viaje en tu zona" });
  const trips = r.rider_id
    ? (await db.prepare("SELECT COUNT(*) AS n FROM rides WHERE rider_id = ? AND status = 'completado'").get(r.rider_id)).n
    : null;
  const out = { ...r, rider_trips: trips };
  if (req.adminRole === "progreso") { delete out.rider_phone; delete out.driver_phone; }
  res.json(out);
});

// Foto que tomó el chofer al entregar un domicilio sin clave.
router.post("/admin/rides/:id/delivery-photo", checkAdminPin, async (req, res) => {
  const ride = await db.prepare("SELECT city, delivery_photo FROM rides WHERE id = ?").get(Number(req.params.id));
  if (!ride || !req.adminZones.includes(ride.city) || !ride.delivery_photo) {
    return res.status(404).json({ error: "No hay foto de esta entrega" });
  }
  res.json({ photo: ride.delivery_photo });
});

router.post("/admin/rides/reset", checkAdminPin, async (req, res) => {
  await db.tx(async () => {
    await db.prepare("DELETE FROM ride_offers WHERE ride_id IN (SELECT id FROM rides WHERE city = ?)").run(req.adminCity);
    await db.prepare("DELETE FROM rides WHERE city = ?").run(req.adminCity);
  });
  res.json({ ok: true });
});

// Viaje "real" para el resumen: ni el chofer ni el pasajero son cuenta de
// prueba (es_prueba, se marca en el admin). Espera el viaje con alias `r`.
const REAL_RIDE = `NOT EXISTS (SELECT 1 FROM drivers td WHERE td.id = r.driver_id AND td.es_prueba = 1)
         AND NOT EXISTS (SELECT 1 FROM riders tr WHERE tr.id = r.rider_id AND tr.es_prueba = 1)`;

// Chofer "en línea": en viaje, o disponible y visto hace poco. Una sola
// definición para el cuadro "Choferes en línea" y la tarjeta por municipio.
const DRIVER_ONLINE = `(status = 'en_viaje' OR (status = 'disponible' AND last_seen >= datetime('now', '-${DRIVER_STALE_SECONDS} seconds')))`;

// Cuántos hay en cada municipio, sin cuentas de prueba (es_prueba). Solo
// números, nunca nombres ni teléfonos.
// - "Pasajeros" y "Pidieron viaje" se agrupan los dos por el municipio del
//   pasajero (riders.city), para que la misma fila hable de la misma gente.
//   "Pidieron viaje" = pasajeros distintos con al menos un viaje creado en
//   los últimos 7 días (aunque se cancelara).
// - "Sin chofer" = viajes de los últimos 7 días que el SISTEMA canceló sin
//   que ningún chofer los tomara (se acabó el tiempo o quedó abandonado
//   buscando). No cuenta los que el pasajero canceló por su cuenta ni los
//   que un chofer aceptó y luego soltó: dice dónde falta reclutar.
async function statsByCity() {
  const [riders, ridersActive7d, drivers, driversOnline, noDriver7d] = await Promise.all([
    // Los de «Fuera de zona» van en su propio renglón, no en Tekax.
    db.prepare(`SELECT zona AS city, COUNT(*) AS n FROM (SELECT CASE WHEN ${fueraSql("r")} THEN 'fuera' ELSE r.city END AS zona FROM riders r WHERE r.es_prueba = 0) z GROUP BY zona`).all(),
    db.prepare(
      `SELECT p.city, COUNT(*) AS n FROM riders p
       WHERE p.es_prueba = 0
         AND EXISTS (SELECT 1 FROM rides r WHERE r.rider_id = p.id AND r.created_at >= datetime('now', '-7 days'))
       GROUP BY p.city`
    ).all(),
    // Suspendidos no cuentan (26-nov-2026): el número es con quién se cuenta de verdad.
    db.prepare("SELECT city, COUNT(*) AS n FROM drivers WHERE deleted_at IS NULL AND es_prueba = 0 AND suspended_at IS NULL GROUP BY city").all(),
    db.prepare(`SELECT city, COUNT(*) AS n FROM drivers WHERE deleted_at IS NULL AND es_prueba = 0 AND ${DRIVER_ONLINE} GROUP BY city`).all(),
    db.prepare(
      `SELECT r.city, COUNT(*) AS n FROM rides r
       WHERE r.status = 'cancelado' AND r.cancelled_by = 'system' AND r.driver_id IS NULL
         AND r.created_at >= datetime('now', '-7 days') AND ${REAL_RIDE}
       GROUP BY r.city`
    ).all(),
  ]);

  const rows = {};
  const row = (city) => (rows[city] ||= { city, riders: 0, ridersActive7d: 0, drivers: 0, driversOnline: 0, noDriver7d: 0 });
  const put = (list, key) => { for (const r of list) row(r.city)[key] = Number(r.n) || 0; };
  put(riders, "riders");
  put(ridersActive7d, "ridersActive7d");
  put(drivers, "drivers");
  put(driversOnline, "driversOnline");
  put(noDriver7d, "noDriver7d");

  return Object.values(rows)
    .map((r) => ({ ...r, label: r.city === "fuera" ? "Fuera de zona" : getCityById(r.city)?.label || r.city }))
    .sort((a, b) => b.riders - a.riders || b.drivers - a.drivers || a.label.localeCompare(b.label));
}

router.post("/admin/stats", checkAdminPin, async (req, res) => {
  const city = req.adminCity;
  const ridesToday = (await db
    .prepare(`SELECT COUNT(*) AS n FROM rides r WHERE r.status = 'completado' AND date(r.updated_at, '-6 hours') = date('now', '-6 hours') AND r.city = ? AND ${REAL_RIDE}`)
    .get(city)).n;
  const ridesWeek = (await db
    .prepare(`SELECT COUNT(*) AS n FROM rides r WHERE r.status = 'completado' AND date(r.updated_at, '-6 hours') >= date('now', '-6 hours', '-6 days') AND r.city = ? AND ${REAL_RIDE}`)
    .get(city)).n;
  const cancelledToday = (await db
    .prepare(`SELECT COUNT(*) AS n FROM rides r WHERE r.status = 'cancelado' AND date(r.updated_at, '-6 hours') = date('now', '-6 hours') AND r.city = ? AND ${REAL_RIDE}`)
    .get(city)).n;
  const driversOnline = (await db
    .prepare(
      `SELECT COUNT(*) AS n FROM drivers
       WHERE deleted_at IS NULL AND es_prueba = 0 AND city = ?
         AND ${DRIVER_ONLINE}`
    )
    .get(city)).n;
  const topDrivers = await db
    .prepare(
      `SELECT d.name, COUNT(*) AS rides
       FROM rides r JOIN drivers d ON d.id = r.driver_id
       WHERE r.status = 'completado' AND date(r.updated_at, '-6 hours') >= date('now', '-6 hours', '-6 days') AND r.city = ? AND ${REAL_RIDE}
       GROUP BY d.id
       ORDER BY rides DESC, d.id
       LIMIT 5`
    )
    .all(city);
  const ratings = await db
    .prepare(
      `SELECT COUNT(*) AS total, SUM(r.rating) AS good
       FROM rides r
       WHERE r.rating IS NOT NULL AND date(r.updated_at, '-6 hours') >= date('now', '-6 hours', '-6 days') AND r.city = ? AND ${REAL_RIDE}`
    )
    .get(city);
  const satisfactionPct = ratings.total > 0 ? Math.round((ratings.good / ratings.total) * 100) : null;
  // Viajes completados por día (hora de Yucatán), para la gráfica del Resumen.
  const ridesByDay = await db
    .prepare(
      `SELECT date(r.updated_at, '-6 hours') AS dia, COUNT(*) AS n
       FROM rides r
       WHERE r.status = 'completado' AND date(r.updated_at, '-6 hours') >= date('now', '-6 hours', '-6 days') AND r.city = ? AND ${REAL_RIDE}
       GROUP BY dia`
    )
    .all(city);
  const collectedWeek = (await db
    .prepare(
      `SELECT COALESCE(SUM(p.amount), 0) AS total FROM driver_payments p
       JOIN drivers d ON d.id = p.driver_id
       WHERE date(p.paid_at) >= date('now', '-6 days') AND d.city = ? AND d.es_prueba = 0`
    )
    .get(city)).total;
  const collectedMonth = (await db
    .prepare(
      `SELECT COALESCE(SUM(p.amount), 0) AS total FROM driver_payments p
       JOIN drivers d ON d.id = p.driver_id
       WHERE date(p.paid_at) >= date('now', '-29 days') AND d.city = ? AND d.es_prueba = 0`
    )
    .get(city)).total;
  const launchRanking = await db
    .prepare(
      `SELECT d.id, d.name, COUNT(*) AS rides
       FROM rides r JOIN drivers d ON d.id = r.driver_id
       WHERE r.status = 'completado' AND date(r.updated_at) >= date(?) AND (r.rating IS NULL OR r.rating = 1) AND r.city = ? AND ${REAL_RIDE}
       GROUP BY d.id
       ORDER BY rides DESC, d.id
       LIMIT 5`
    )
    .all(LAUNCH_DATE, city);

  // Códigos de verificación de hoy (toda la app, no por zona): el dueño ve si
  // se llegó al tope. Ver whatsappOtp.js.
  const otpToday = req.adminRole === "tekax" ? await otpDailyStatus() : null;
  // Medidor del servidor (todas las zonas): solo el dueño. Ver realtime.js.
  const capacity = req.adminRole === "tekax" ? await require("../realtime").liveCapacity() : null;
  // Conteo por municipio (todas las zonas): solo el dueño.
  const byCity = req.adminRole === "tekax" ? await statsByCity() : null;

  // Prueba con meta (19-dic-2026, cities.js trialGoal, ej. Tamulté): choferes
  // dados de alta y viajes completados hasta el fin de la prueba, contra la meta.
  // Sin choferes de prueba (es_prueba) ni sus viajes, ni suspendidos.
  let trial = null;
  const cfg = getCityById(city);
  if (cfg && cfg.trialGoal && cfg.feeFreeUntil) {
    const g = cfg.trialGoal;
    const drivers = (await db
      .prepare("SELECT COUNT(*) AS n FROM drivers WHERE deleted_at IS NULL AND es_prueba = 0 AND suspended_at IS NULL AND city = ?")
      .get(city)).n;
    const rides = (await db
      .prepare(`SELECT COUNT(*) AS n FROM rides r WHERE r.status = 'completado' AND r.city = ? AND r.created_at < ? AND ${REAL_RIDE}`)
      .get(city, cfg.feeFreeUntil)).n;
    trial = { drivers, rides, goalDrivers: g.drivers, goalRides: g.rides, until: cfg.feeFreeUntil };
  }

  res.json({
    capacity, byCity, trial,
    ridesToday, ridesWeek, cancelledToday, driversOnline, topDrivers, satisfactionPct, ratedCount: ratings.total,
    collectedWeek, collectedMonth, launchRanking, ridesByDay, trialEndDate: TRIAL_END_DATE, otpToday,
  });
});

// Detecta el patrón de "cancela y te llevo por fuera": un chofer acepta un
// viaje, se pone de acuerdo con el pasajero por chat para que este cancele en
// la app, y el viaje se completa en efectivo sin que nunca llegue a
// "completado" — así nunca se acumula la cuota de $2/viaje. No hay forma de
// probarlo con certeza desde los datos (una cancelación real de pasajero se
// ve idéntica), así que esto es una señal para que el admin revise con el
// líder del gremio, no una acusación automática.
router.post("/admin/reports/cancelaciones", checkAdminPin, async (req, res) => {
  const porChofer = (await db
    .prepare(
      `SELECT d.id, d.name, d.grupo,
              COUNT(*) AS total_asignados,
              SUM(CASE WHEN r.status = 'cancelado' AND r.cancelled_by = 'rider' THEN 1 ELSE 0 END) AS cancelados_pasajero
       FROM rides r
       JOIN drivers d ON d.id = r.driver_id
       WHERE d.city = ?
       GROUP BY d.id
       HAVING COUNT(*) >= 3 AND SUM(CASE WHEN r.status = 'cancelado' AND r.cancelled_by = 'rider' THEN 1 ELSE 0 END) > 0
       ORDER BY (1.0 * SUM(CASE WHEN r.status = 'cancelado' AND r.cancelled_by = 'rider' THEN 1 ELSE 0 END) / COUNT(*)) DESC, d.id
       LIMIT 20`
    )
    .all(req.adminCity))
    .map((row) => ({ ...row, pct: Math.round((row.cancelados_pasajero / row.total_asignados) * 100) }));

  // La señal más fuerte: el mismo pasajero cancelando repetido justo con el
  // mismo chofer. Una cancelación real y aislada es normal; que se repita con
  // la misma pareja chofer-pasajero casi no pasa por accidente.
  const paresRepetidos = await db
    .prepare(
      `SELECT r.driver_id, MAX(d.name) AS driver_name, r.rider_phone, MAX(r.rider_name) AS rider_name,
              COUNT(*) AS veces, MAX(r.updated_at) AS ultima_vez
       FROM rides r
       JOIN drivers d ON d.id = r.driver_id
       WHERE r.status = 'cancelado' AND r.cancelled_by = 'rider' AND d.city = ?
       GROUP BY r.driver_id, r.rider_phone
       HAVING COUNT(*) >= 2
       ORDER BY veces DESC, ultima_vez DESC
       LIMIT 20`
    )
    .all(req.adminCity);

  // Pasajeros que ya acumularon varias veces "El pasajero no llegó" (ver
  // no_show_count en riders/rides.js). Aviso para el admin. Además, con 3
  // «no llegó» en 7 días de 2+ choferes (tras «Llegué») la app los pausa sola
  // (riderBlock.js); bloquear/desbloquear a mano: Pasajeros → Bloquear.
  const NO_SHOW_ALERT_THRESHOLD = 2;
  const inasistencias = await db
    .prepare(
      `SELECT id, name, phone, no_show_count
       FROM riders
       WHERE city = ? AND no_show_count >= ?
       ORDER BY no_show_count DESC`
    )
    .all(req.adminCity, NO_SHOW_ALERT_THRESHOLD);

  // Cancelaron con el chofer cerca (19-dic-2026, ver rides.js /cancel):
  // cada caso de los últimos 30 días, para hablar con el pasajero si se repite.
  const cancelaCerca = await db
    .prepare(
      `SELECT r.id, r.rider_name, r.rider_phone, d.name AS driver_name, r.late_cancel_m, r.cancel_reason, r.updated_at
       FROM rides r
       JOIN drivers d ON d.id = r.driver_id
       WHERE r.late_cancel_m IS NOT NULL AND r.cancelled_by = 'rider' AND r.city = ?
         AND r.updated_at >= datetime('now', '-30 days')
       ORDER BY r.updated_at DESC
       LIMIT 30`
    )
    .all(req.adminCity);

  // Daniel no ve teléfonos de pasajeros (solo el dueño).
  if (req.adminRole === "progreso") {
    return res.json({
      porChofer,
      paresRepetidos: paresRepetidos.map(({ rider_phone, ...p }) => ({ ...p, rider_phone: "" })),
      inasistencias: inasistencias.map(({ phone, ...r }) => ({ ...r, phone: "" })),
      cancelaCerca: cancelaCerca.map(({ rider_phone, ...c }) => ({ ...c, rider_phone: "" })),
    });
  }
  res.json({ porChofer, paresRepetidos, inasistencias, cancelaCerca });
});

// Salir: el pase deja de servir en ese mismo momento.
router.post("/admin/logout", checkAdminPin, async (req, res) => {
  if (req.adminSession) {
    await db.prepare("UPDATE admin_sessions SET revoked_at = datetime('now') WHERE id = ?").run(req.adminSession.id);
  }
  res.json({ ok: true });
});

// Cerrar TODAS las sesiones de este PIN (ej. perdiste el celular).
router.post("/admin/logout-all", checkAdminPin, async (req, res) => {
  const r = await db
    .prepare("UPDATE admin_sessions SET revoked_at = datetime('now') WHERE role = ? AND revoked_at IS NULL")
    .run(req.adminRole);
  res.json({ ok: true, closed: r.changes });
});

// Movimientos de la zona que se está viendo (los últimos 200).
router.post("/admin/audit/list", checkAdminPin, async (req, res) => {
  const rows = await db
    .prepare(
      `SELECT id, at, role, action, target_id, detail, ok FROM admin_audit
       WHERE zone = ? OR (zone IS NULL AND ? = 'tekax')
       ORDER BY id DESC LIMIT 200`
    )
    .all(req.adminCity, req.adminRole);
  res.json(rows);
});

// ---- Entrar con huella (passkey / WebAuthn, 6-oct-2026) ----
// Ya dentro (con el PIN), el admin activa la huella en ese celular: el
// celular crea un par de llaves, guarda la privada protegida con la huella y
// nos manda solo la pública. Para entrar después, el servidor manda un reto,
// el celular lo firma al poner la huella y aquí se comprueba la firma. Ni la
// huella ni la llave privada salen nunca del teléfono. El PIN sigue
// sirviendo de respaldo (celular perdido o cambiado).
const PASSKEY_ROLE_NAMES = { tekax: "Dueño MotoVecino", progreso: "Daniel (Progreso)", ticul: "Admin Ticul" };
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
// Retos pendientes (uno por intento; se borran al usarse o a los 5 min).
const passkeyChallenges = new Map();

// La llave queda atada al dominio principal, así sirve igual en
// admin.motovecinoapp.com que en motovecinoapp.com/admin.html.
function passkeyRpId(req) {
  const host = req.hostname;
  if (host === "motovecinoapp.com" || host.endsWith(".motovecinoapp.com")) return "motovecinoapp.com";
  return host.replace(/^(admin|www)\./, "");
}
const passkeyOrigin = (req) => `${req.protocol}://${req.get("host")}`;

function rememberChallenge(challenge, data) {
  const now = Date.now();
  for (const [c, d] of passkeyChallenges) if (d.exp < now) passkeyChallenges.delete(c);
  if (passkeyChallenges.size > 500) passkeyChallenges.clear();
  passkeyChallenges.set(challenge, { ...data, exp: now + CHALLENGE_TTL_MS });
}
// Un reto sirve una sola vez, para lo que se pidió y antes de vencer.
function takeChallenge(kind, role) {
  return (c) => {
    const d = passkeyChallenges.get(c);
    passkeyChallenges.delete(c);
    return !!d && d.kind === kind && d.exp > Date.now() && (role == null || d.role === role);
  };
}

function deviceLabel(req) {
  const ua = String(req.get("user-agent") || "");
  if (/iPhone|iPad/.test(ua)) return "iPhone";
  if (/Android/.test(ua)) return "Celular Android";
  if (/Windows/.test(ua)) return "Computadora Windows";
  if (/Macintosh/.test(ua)) return "Mac";
  return "Otro aparato";
}

const isCredId = (v) => typeof v === "string" && /^[A-Za-z0-9_-]{16,1400}$/.test(v);
const splitTransports = (t) => (t ? t.split(",") : undefined);

// Activar, paso 1: el servidor manda las opciones (con el reto).
router.post("/admin/passkey/register-options", checkAdminPin, async (req, res) => {
  if (!req.adminSession) return res.status(403).json({ error: "Primero entra con tu PIN." });
  const role = req.adminRole;
  const existing = await db.prepare("SELECT credential_id, transports FROM admin_passkeys WHERE role = ?").all(role);
  const options = await generateRegistrationOptions({
    rpName: "MotoVecino Admin",
    rpID: passkeyRpId(req),
    userName: PASSKEY_ROLE_NAMES[role] || role,
    userID: new TextEncoder().encode("motovecino-admin-" + role),
    attestationType: "none",
    // No volver a activar en un celular que ya tiene la suya.
    excludeCredentials: existing.map((r) => ({ id: r.credential_id, transports: splitTransports(r.transports) })),
    authenticatorSelection: { authenticatorAttachment: "platform", residentKey: "preferred", userVerification: "required" },
  });
  rememberChallenge(options.challenge, { kind: "register", role });
  res.json(options);
});

// Activar, paso 2: el celular manda su llave pública firmada.
router.post("/admin/passkey/register", checkAdminPin, async (req, res) => {
  if (!req.adminSession) return res.status(403).json({ error: "Primero entra con tu PIN." });
  const role = req.adminRole;
  const failMsg = "No se pudo activar la huella. Inténtalo otra vez.";
  let v;
  try {
    v = await verifyRegistrationResponse({
      response: req.body.response,
      expectedChallenge: takeChallenge("register", role),
      expectedOrigin: passkeyOrigin(req),
      expectedRPID: passkeyRpId(req),
      requireUserVerification: true,
    });
  } catch (e) {
    console.warn("[passkey] registro rechazado:", e.message);
    return res.status(400).json({ error: failMsg });
  }
  if (!v.verified) return res.status(400).json({ error: failMsg });
  const c = v.registrationInfo.credential;
  await db.prepare(
    "INSERT INTO admin_passkeys (role, credential_id, public_key, counter, transports, label, created_ms) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).run(role, c.id, Buffer.from(c.publicKey).toString("base64url"), c.counter || 0, (c.transports || []).join(",") || null, deviceLabel(req), Date.now());
  res.json({ ok: true, credentialId: c.id });
});

router.post("/admin/passkey/list", checkAdminPin, async (req, res) => {
  const rows = await db
    .prepare("SELECT id, credential_id, label, created_ms, last_used_ms FROM admin_passkeys WHERE role = ? ORDER BY id DESC")
    .all(req.adminRole);
  res.json(rows);
});

// Quitar la huella de un celular (perdido, cambiado...).
router.post("/admin/passkey/:id/delete", checkAdminPin, async (req, res) => {
  const r = await db.prepare("DELETE FROM admin_passkeys WHERE id = ? AND role = ?").run(req.params.id, req.adminRole);
  if (!r.changes) return res.status(404).json({ error: "No encontrado" });
  res.json({ ok: true });
});

// Entrar, paso 1 (todavía sin sesión): el servidor manda un reto para firmar.
router.post("/admin/passkey/login-options", async (req, res) => {
  if (isRateLimited(req.ip)) return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  // Si este celular recuerda cuál es su llave, se pide esa directamente.
  let allow;
  if (isCredId(req.body.credentialId)) {
    const row = await db.prepare("SELECT credential_id, transports FROM admin_passkeys WHERE credential_id = ?").get(req.body.credentialId);
    if (row) allow = [{ id: row.credential_id, transports: splitTransports(row.transports) }];
  }
  const options = await generateAuthenticationOptions({
    rpID: passkeyRpId(req),
    allowCredentials: allow,
    userVerification: "required",
  });
  rememberChallenge(options.challenge, { kind: "login" });
  res.json(options);
});

// Entrar, paso 2: se comprueba la firma y se da un pase igual que con el PIN.
router.post("/admin/passkey/login", async (req, res) => {
  if (isRateLimited(req.ip)) return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  const response = req.body.response;
  const fail = (msg) => {
    recordFailedAttempt(req.ip);
    audit({ action: "passkey_fallida", ip: req.ip, ok: 0 }).catch(() => {});
    return res.status(401).json({ error: msg });
  };
  if (!response || !isCredId(response.id)) return fail("No se pudo entrar con la huella.");
  const row = await db.prepare("SELECT * FROM admin_passkeys WHERE credential_id = ?").get(response.id);
  if (!row) return fail("La huella de este celular ya no está activada. Entra con tu PIN.");
  // Un rol cuyo PIN se quitó (ej. Daniel) tampoco entra con huella.
  if (!ADMIN_PINS[row.role]) return fail("Este acceso ya no está activo.");
  let v;
  try {
    v = await verifyAuthenticationResponse({
      response,
      expectedChallenge: takeChallenge("login"),
      expectedOrigin: passkeyOrigin(req),
      expectedRPID: passkeyRpId(req),
      credential: {
        id: row.credential_id,
        publicKey: new Uint8Array(Buffer.from(row.public_key, "base64url")),
        counter: Number(row.counter) || 0,
        transports: splitTransports(row.transports),
      },
      requireUserVerification: true,
    });
  } catch (e) {
    console.warn("[passkey] entrada rechazada:", e.message);
    return fail("No se pudo entrar con la huella.");
  }
  if (!v.verified) return fail("No se pudo entrar con la huella.");
  clearAttempts(req.ip);
  await db.prepare("UPDATE admin_passkeys SET counter = ?, last_used_ms = ? WHERE id = ?").run(v.authenticationInfo.newCounter || 0, Date.now(), row.id);
  const token = await createSession(row.role, req);
  await audit({ role: row.role, zone: row.role, action: "passkey_login", detail: JSON.stringify({ device: row.label }), ip: req.ip });
  res.json({ ok: true, token });
});

module.exports = router;

// Lo usan otras rutas de admin (p. ej. routes/allyAds.js).
module.exports.checkAdminPin = checkAdminPin;
