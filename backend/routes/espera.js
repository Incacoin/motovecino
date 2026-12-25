// «¿Dónde está MotoVecino?» y lista de espera por municipio (24-dic-2026).
// Quien abre la app donde todavía no llegamos deja su número: «Quiero que llegue
// aquí» (pasajero) o «Quiero ser chofer». Solo mide interés: no crea cuenta, no
// manda WhatsApp y no abre servicio. Los datos los ve solo el dueño en admin →
// Fuera de zona (routes/admin.js); al público solo sale CUÁNTOS choferes van.
const crypto = require("node:crypto");
const express = require("express");
const db = require("../db");
const { estadoById } = require("../estados");
const { META, ACTIVOS, activo, municipioById, municipiosDe, ESTADOS_LISTA } = require("../municipios");
const { parseRiderPhone } = require("../phone");
const { RATE_LIMIT_MESSAGE } = require("../pinRateLimit");

const router = express.Router();

// Contador propio: anotarse aquí no le quita a nadie sus intentos de registro.
// 20 por hora y por IP, igual que los demás formularios públicos (los celulares
// comparten IP de su operador).
const MAX = 20, WINDOW_MS = 60 * 60 * 1000;
const hits = new Map(); // ip → { count, resetAt }
function limited(ip) {
  const now = Date.now();
  if (hits.size > 5000) for (const [k, v] of hits) if (now > v.resetAt) hits.delete(k);
  let h = hits.get(ip);
  if (!h || now > h.resetAt) { h = { count: 0, resetAt: now + WINDOW_MS }; hits.set(ip, h); }
  return ++h.count > MAX;
}

const clean = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");

// Lo que se enseña de un municipio. n = choferes anotados en la lista.
function vista(m, n) {
  const a = activo(m.id);
  return {
    id: m.id, name: m.name,
    status: a ? a.status : n > 0 ? "juntando" : "nuevo",
    choferes: a ? null : n,
    ...(a ? { registro: a.registro, ciudad: a.ciudad || null } : {}),
    ...(a && a.nota ? { nota: a.nota } : {}),
  };
}

// Los 32 estados, con cuántos municipios ya tienen movimiento.
router.get("/estados", async (req, res) => {
  // Los que ya están en ACTIVOS no «juntan» grupo: tienen su propio letrero.
  const rows = await db.prepare("SELECT DISTINCT estado, municipio_id FROM lista_espera WHERE kind = 'chofer'").all();
  const juntando = new Map();
  for (const r of rows) if (!activo(r.municipio_id)) juntando.set(r.estado, (juntando.get(r.estado) || 0) + 1);
  const activos = new Map();
  const servicio = new Set(); // con al menos un municipio ya en servicio (no solo en prueba)
  for (const [id, a] of Object.entries(ACTIVOS)) {
    const e = municipioById(id).estado;
    if (a.status !== "sumando") activos.set(e, (activos.get(e) || 0) + 1);
    if (a.status === "servicio") servicio.add(e);
  }
  res.json({ estados: ESTADOS_LISTA.map((e) => ({ ...e, activos: activos.get(e.id) || 0, prueba: activos.has(e.id) && !servicio.has(e.id), juntando: juntando.get(e.id) || 0 })) });
});

router.get("/estados/:estado/municipios", async (req, res) => {
  const list = municipiosDe(req.params.estado);
  if (!list) return res.status(404).json({ error: "No encontrado" });
  const rows = await db.prepare("SELECT municipio_id, COUNT(*) AS n FROM lista_espera WHERE kind = 'chofer' AND estado = ? GROUP BY municipio_id").all(req.params.estado);
  const n = new Map(rows.map((r) => [r.municipio_id, Number(r.n)]));
  res.json({ estado: estadoById(req.params.estado), meta: META, municipios: list.map((m) => vista(m, n.get(m.id) || 0)) });
});

const cuantos = async (id) => Number((await db.prepare("SELECT COUNT(*) AS n FROM lista_espera WHERE kind = 'chofer' AND municipio_id = ?").get(id)).n);

// Un municipio (enlace de «Invitar a otro chofer»: ?mpio=21114).
router.get("/municipios/:clave", async (req, res) => {
  const m = municipioById(req.params.clave);
  if (!m) return res.status(404).json({ error: "No encontrado" });
  res.json({ estado: estadoById(m.estado), meta: META, municipio: vista(m, await cuantos(m.id)) });
});

const VEHICULOS = new Set(["mototaxi", "taxi"]);

router.post("/espera", async (req, res) => {
  if (limited(req.ip)) return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  const body = req.body || {};
  const kind = body.kind === "chofer" ? "chofer" : body.kind === "pasajero" ? "pasajero" : null;
  const chofer = kind === "chofer";
  const name = clean(body.name, 60);
  const parsed = parseRiderPhone(body.phone);
  const m = municipioById(body.municipioId);
  if (!kind) return res.status(400).json({ error: "Falta decir si eres pasajero o chofer" });
  if (!name) return res.status(400).json({ error: "Escribe tu nombre" });
  if (!parsed) return res.status(400).json({ error: "Revisa tu teléfono (le faltan o sobran números)" });
  if (!m) return res.status(400).json({ error: "Elige tu municipio" });
  if (activo(m.id)?.status === "servicio") return res.status(400).json({ error: `En ${m.name} ya hay servicio: abre la app allá y pide tu viaje` });
  // Comisaría o colonia, como la conozca cada quien (opcional; solo la ve el admin).
  const localidad = clean(body.localidad, 60) || null;
  const vehiculo = chofer && VEHICULOS.has(body.vehiculo) ? body.vehiculo : null;
  if (chofer && !vehiculo) return res.status(400).json({ error: "Elige qué manejas" });
  // Cuántos choferes más conoce que entrarían (0 a 99) y si quiere ser encargado.
  const conoce = chofer ? Math.min(99, Math.max(0, Math.floor(Number(body.conoce)) || 0)) : null;
  const encargado = chofer && body.encargado === true ? 1 : 0;
  // El número no está verificado, así que un registro solo lo corrige el celular
  // que lo hizo (clave al azar guardada ahí). Desde otro celular la respuesta
  // tiene la misma forma, pero no cambia nada: nadie mueve ni quita a un chofer
  // de su grupo solo por saber su número. (Por la cuenta pública sí se podría
  // deducir que un número ya estaba como chofer; aceptado, no dice quién es.)
  const clave = typeof body.clave === "string" && /^[a-f0-9]{32}$/.test(body.clave) ? body.clave : crypto.randomBytes(16).toString("hex");
  await db
    .prepare(
      `INSERT INTO lista_espera (kind, name, phone, municipio_id, municipio, estado, vehiculo, conoce, encargado, clave, localidad, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
       ON CONFLICT (phone, kind) DO UPDATE SET name = excluded.name, municipio_id = excluded.municipio_id,
         municipio = excluded.municipio, estado = excluded.estado, vehiculo = excluded.vehiculo,
         conoce = excluded.conoce, encargado = excluded.encargado, localidad = excluded.localidad, updated_at = excluded.updated_at
       WHERE lista_espera.clave = excluded.clave`
    )
    .run(kind, name, parsed.phone, m.id, m.name, m.estado, vehiculo, conoce, encargado, clave, localidad);
  res.status(201).json({ ok: true, clave, estado: estadoById(m.estado).label, meta: META, municipio: vista(m, await cuantos(m.id)) });
});

module.exports = router;
