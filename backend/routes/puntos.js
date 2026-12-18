// Monedas MotoVecino (puntos.js, puntosChain.js, puntosPremios.js).
// Pasajero y chofer piden su saldo, sus premios y canjean con teléfono + PIN,
// igual que el perfil. El negocio confirma códigos desde "Mi negocio".
// Si el interruptor PUNTOS_ACTIVOS está apagado, todo responde { active: false }
// y la app no muestra la sección.
const express = require("express");
const db = require("../db");
const { isRateLimited, recordFailedAttempt, clearAttempts, RATE_LIMIT_MESSAGE } = require("../pinRateLimit");
const { isOn, negociosOn, summary } = require("../puntos");
const { runLote, chainStatus } = require("../puntosChain");
const { catalog, canjear, confirmar, businessSummary, proponer, pausar, CanjeError } = require("../puntosPremios");
const push = require("../push");
const { checkAdminPin } = require("./admin");
const { authBusiness } = require("./business");

const router = express.Router();

const WHO_SQL = {
  rider: "SELECT id FROM riders WHERE phone = ? AND pin = ?",
  driver: "SELECT id FROM drivers WHERE phone = ? AND pin = ? AND deleted_at IS NULL",
};

// Revisa teléfono + PIN. Regresa el id o ya contestó el error.
async function auth(ownerType, req, res) {
  if (isRateLimited(req.ip, req.body)) {
    res.status(429).json({ error: RATE_LIMIT_MESSAGE });
    return null;
  }
  const { phone, pin } = req.body || {};
  if (!phone || !pin) {
    res.status(400).json({ error: "Falta teléfono o PIN" });
    return null;
  }
  const who = await db.prepare(WHO_SQL[ownerType]).get(String(phone), String(pin));
  if (!who) {
    recordFailedAttempt(req.ip, req.body);
    res.status(404).json({ error: "No autorizado" });
    return null;
  }
  clearAttempts(req.ip);
  return who.id;
}

// Códigos equivocados por NEGOCIO (aparte del límite de PIN, que se limpia
// cada vez que el negocio entra con su PIN correcto): 8 en 15 min y se frena
// 15 min. Con 1 millón de códigos posibles, así nadie los adivina probando.
const CODE_WINDOW_MS = 15 * 60 * 1000;
const CODE_MAX_FAILS = 8;
const codeFails = new Map(); // businessId -> { n, resetAt }
function codeLocked(id) {
  const e = codeFails.get(id);
  return !!(e && Date.now() < e.resetAt && e.n >= CODE_MAX_FAILS);
}
function codeFailed(id) {
  const now = Date.now();
  let e = codeFails.get(id);
  if (!e || now >= e.resetAt) {
    if (codeFails.size > 5000) for (const [k, v] of codeFails) if (now >= v.resetAt) codeFails.delete(k);
    e = { n: 0, resetAt: now + CODE_WINDOW_MS };
    codeFails.set(id, e);
  }
  e.n++;
}

function sendCanjeError(res, e) {
  if (e instanceof CanjeError) return res.status(e.status).json({ error: e.message });
  throw e;
}

for (const ownerType of ["rider", "driver"]) {
  router.post(`/puntos/${ownerType}`, async (req, res) => {
    if (!isOn()) return res.json({ active: false });
    const id = await auth(ownerType, req, res);
    if (!id) return;
    const s = await summary(db, ownerType, id);
    res.json({ ...s, canje: await catalog(db, ownerType, id, s) });
  });
  router.post(`/puntos/${ownerType}/canjear`, async (req, res) => {
    if (!isOn()) return res.status(409).json({ error: "Las monedas todavía no están disponibles" });
    const id = await auth(ownerType, req, res);
    if (!id) return;
    try {
      res.json(await canjear(db, ownerType, id, req.body.premioId));
    } catch (e) { sendCanjeError(res, e); }
  });
}

// --- Negocio aliado: ver sus premios y confirmar el código del cliente ---
router.post("/business/puntos", async (req, res) => {
  if (!negociosOn()) return res.json({ active: false });
  const a = await authBusiness(req, res);
  if (!a) return;
  if (!a.business) return res.json({ active: true, premios: [] });
  res.json({ active: true, ...(await businessSummary(db, a.business.id)) });
});
router.post("/business/puntos/confirmar", async (req, res) => {
  if (!negociosOn()) return res.status(409).json({ error: "Las monedas todavía no están disponibles" });
  const a = await authBusiness(req, res);
  if (!a) return;
  if (!a.business) return res.status(403).json({ error: "Esta cuenta no es negocio" });
  if (codeLocked(a.business.id)) return res.status(429).json({ error: "Muchos códigos equivocados. Espera 15 minutos e intenta de nuevo." });
  try {
    res.json(await confirmar(db, a.business.id, req.body.code));
  } catch (e) {
    // Un código malo cuenta: así nadie adivina códigos a lo loco.
    if (e instanceof CanjeError && e.status === 404) codeFailed(a.business.id);
    sendCanjeError(res, e);
  }
});

// --- Monedas DEL NEGOCIO (12-nov-2026): gana +5 por envío entregado y las
// canjea por visibilidad de MotoVecino o premios de otros aliados. Entra con
// el teléfono + PIN de su dueño, igual que "Mi negocio". ---
router.post("/puntos/business", async (req, res) => {
  if (!negociosOn()) return res.json({ active: false });
  const a = await authBusiness(req, res);
  if (!a) return;
  if (!a.business) return res.status(403).json({ error: "Esta cuenta no es negocio" });
  const s = await summary(db, "business", a.business.id);
  const hasta = a.business.destacado_hasta && a.business.destacado_hasta > new Date().toISOString().replace("T", " ").slice(0, 19) ? a.business.destacado_hasta : null;
  res.json({ ...s, destacadoHasta: hasta, canje: await catalog(db, "business", a.business.id, s) });
});
router.post("/puntos/business/canjear", async (req, res) => {
  if (!negociosOn()) return res.status(409).json({ error: "Las monedas todavía no están disponibles" });
  const a = await authBusiness(req, res);
  if (!a) return;
  if (!a.business) return res.status(403).json({ error: "Esta cuenta no es negocio" });
  try {
    const r = await canjear(db, "business", a.business.id, req.body.premioId);
    if (r.kind === "servicio") {
      push.notifySupport("admin", 0, {
        kind: "admin", tag: `servicio-${r.canjeId}`, url: "/admin.html",
        title: "🪙 Un negocio canjeó sus monedas", body: `${a.business.name}: ${r.title}. Está en el admin, en "Por atender".`,
      }).catch((e) => console.warn("[monedas] aviso al dueño:", e.message));
    }
    res.json(r);
  } catch (e) { sendCanjeError(res, e); }
});

const propuestaAviso = new Map(); // businessId -> último aviso al dueño (ms)
// El negocio propone su premio (12-nov-2026). No sale en la app hasta que el
// dueño lo aprueba y le pone el precio en monedas.
router.post("/business/puntos/proponer", async (req, res) => {
  if (!negociosOn()) return res.status(409).json({ error: "Las monedas todavía no están disponibles" });
  const a = await authBusiness(req, res);
  if (!a) return;
  if (!a.business) return res.status(403).json({ error: "Esta cuenta no es negocio" });
  try {
    const r = await proponer(db, a.business, req.body);
    // Máximo 1 aviso cada 10 min por negocio (proponer y quitar en ciclo no llena tu celular).
    const last = propuestaAviso.get(a.business.id) || 0;
    if (Date.now() - last > 10 * 60 * 1000) {
      propuestaAviso.set(a.business.id, Date.now());
      if (propuestaAviso.size > 5000) propuestaAviso.clear();
      push.notifySupport("admin", 0, {
      kind: "admin", tag: `premio-${r.id}`, url: "/admin.html",
      title: "🪙 Premio propuesto por un negocio", body: `${a.business.name}: ${r.title}`,
      }).catch((e) => console.warn("[monedas] aviso al dueño:", e.message));
    }
    res.json(r);
  } catch (e) { sendCanjeError(res, e); }
});
// Pausar / volver a prender un premio aprobado, o retirar uno propuesto.
router.post("/business/puntos/pausar", async (req, res) => {
  if (!negociosOn()) return res.status(409).json({ error: "Las monedas todavía no están disponibles" });
  const a = await authBusiness(req, res);
  if (!a) return;
  if (!a.business) return res.status(403).json({ error: "Esta cuenta no es negocio" });
  try {
    res.json(await pausar(db, a.business, req.body.premioId, req.body.active === true));
  } catch (e) { sendCanjeError(res, e); }
});

// --- Panel del dueño (solo el PIN del dueño; los demás admins no ven esto) ---
function soloDueno(req, res, next) {
  if (req.adminRole !== "tekax") return res.status(403).json({ error: "Esto solo lo puede hacer el dueño." });
  next();
}
// Cómo va la blockchain y "anotar ahora" (sin esperar a las 3 a.m.).
router.post("/admin/puntos/status", checkAdminPin, soloDueno, async (req, res) => {
  res.json({ activas: isOn(), ...(await chainStatus(db)) });
});
// Contesta en máximo 20 s; si sigue trabajando (red lenta), sigue por detrás y
// el panel lo ve en /admin/puntos/status.
router.post("/admin/puntos/anotar-ahora", checkAdminPin, soloDueno, async (req, res) => {
  const job = runLote(db).catch((e) => ({ error: String(e.message || e) }));
  const r = await Promise.race([job, new Promise((ok) => setTimeout(() => ok({ enCurso: true }), 20_000))]);
  res.json(r);
});

// Premios: el dueño los da de alta SOLO cuando el aliado ya aceptó.
router.post("/admin/puntos/premios/list", checkAdminPin, soloDueno, async (req, res) => {
  const premios = await db
    .prepare(
      `SELECT p.*, b.name AS business_name,
         (SELECT COUNT(*) FROM puntos_canjes c WHERE c.premio_id = p.id AND c.status = 'usado') AS usados
       FROM puntos_premios p LEFT JOIN businesses b ON b.id = p.business_id
       WHERE p.estado <> 'rechazado'
       ORDER BY CASE WHEN p.estado = 'propuesto' THEN 0 ELSE 1 END, p.active DESC, p.id`
    )
    .all();
  const businesses = await db.prepare("SELECT id, name, city FROM businesses WHERE active = 1 ORDER BY city, name").all();
  res.json({ premios, businesses });
});

const clean = (v, n = 120) => String(v ?? "").replace(/[<>]/g, "").trim().slice(0, n);
const int = (v, min, max, def) => {
  // Vacío no es 0: un precio borrado sin querer no debe quedar en 10 monedas.
  const n = v === "" || v == null ? NaN : Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};

router.post("/admin/puntos/premios/save", checkAdminPin, soloDueno, async (req, res) => {
  const b = req.body || {};
  const title = clean(b.title, 60);
  const cost = int(b.cost, 10, 100000, NaN);
  if (!title || !Number.isFinite(cost)) return res.status(400).json({ error: "Falta el nombre del premio o cuántas monedas cuesta" });
  const audience = ["rider", "driver", "all", "business"].includes(b.audience) ? b.audience : "all";
  const businessId = b.businessId ? int(b.businessId, 1, 1e9, null) : null;
  if (businessId && !(await db.prepare("SELECT 1 AS x FROM businesses WHERE id = ?").get(businessId))) {
    return res.status(404).json({ error: "Ese negocio no existe" });
  }
  const city = clean(b.city, 30) || null;
  const vals = [title, clean(b.detail, 160) || null, cost, audience, int(b.minLevel, 0, 3, 0), int(b.monthlyPerPerson, 1, 30, 1),
    b.monthlyStock === "" || b.monthlyStock == null ? null : int(b.monthlyStock, 0, 100000, null), b.active === false ? 0 : 1, city];
  if (b.id) {
    const cur = await db.prepare("SELECT id, kind FROM puntos_premios WHERE id = ?").get(int(b.id, 1, 1e9, 0));
    if (!cur) return res.status(404).json({ error: "No encontrado" });
    await db
      .prepare("UPDATE puntos_premios SET title = ?, detail = ?, cost = ?, audience = ?, min_level = ?, monthly_per_person = ?, monthly_stock = ?, active = ?, city = ?, business_id = COALESCE(?, business_id), estado = 'aprobado', motivo_rechazo = NULL, pausado_por = ? WHERE id = ?")
      .run(...vals, cur.kind === "aliado" ? businessId : null, b.active === false ? "dueno" : null, cur.id);
    return res.json({ ok: true, id: cur.id });
  }
  if (!businessId) return res.status(400).json({ error: "Elige el negocio aliado" });
  const r = await db
    .prepare("INSERT INTO puntos_premios (title, detail, cost, audience, min_level, monthly_per_person, monthly_stock, active, city, kind, business_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'aliado', ?)")
    .run(...vals, businessId);
  res.json({ ok: true, id: Number(r.lastInsertRowid) });
});

// Rechazar la propuesta de un negocio (con el motivo que verá en "Mi negocio").
router.post("/admin/puntos/premios/rechazar", checkAdminPin, soloDueno, async (req, res) => {
  const id = int(req.body.id, 1, 1e9, 0);
  const r = await db
    .prepare("UPDATE puntos_premios SET estado = 'rechazado', active = 0, motivo_rechazo = ? WHERE id = ? AND estado = 'propuesto'")
    .run(clean(req.body.motivo, 120) || null, id);
  if (!r.changes) return res.status(404).json({ error: "Esa propuesta ya no está" });
  res.json({ ok: true });
});

// Canjes de negocios que el equipo hace a mano (p. ej. salir en Estados).
router.post("/admin/puntos/servicios/list", checkAdminPin, soloDueno, async (req, res) => {
  const rows = await db
    .prepare(
      `SELECT c.id, c.used_at AS "usedAt", c.atendido_at AS "atendidoAt", p.title, b.name AS business, b.city, b.whatsapp
       FROM puntos_canjes c JOIN puntos_premios p ON p.id = c.premio_id JOIN businesses b ON b.id = c.owner_id
       WHERE p.kind = 'servicio' AND c.owner_type = 'business' AND c.status = 'usado'
         AND (c.atendido_at IS NULL OR c.atendido_at >= datetime('now', '-30 days'))
       ORDER BY CASE WHEN c.atendido_at IS NULL THEN 0 ELSE 1 END, c.id DESC LIMIT 50`
    )
    .all();
  res.json({ servicios: rows });
});
router.post("/admin/puntos/servicios/hecho", checkAdminPin, soloDueno, async (req, res) => {
  const r = await db
    .prepare("UPDATE puntos_canjes SET atendido_at = datetime('now') WHERE id = ? AND atendido_at IS NULL AND premio_id IN (SELECT id FROM puntos_premios WHERE kind = 'servicio')")
    .run(int(req.body.id, 1, 1e9, 0));
  if (!r.changes) return res.status(404).json({ error: "Ya estaba hecho" });
  res.json({ ok: true });
});

module.exports = router;
