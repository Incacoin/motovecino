// Lista de espera por estado (24-dic-2026). Quien abre la app donde todavía no
// llegamos deja su número: «Quiero que llegue aquí» (pasajero) o «Quiero ser
// chofer». Solo mide interés: no crea cuenta, no manda WhatsApp y no abre
// servicio. La ve el dueño en admin → Fuera de zona (routes/admin.js).
const express = require("express");
const db = require("../db");
const { estadoAt } = require("../estados");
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

router.post("/espera", async (req, res) => {
  if (limited(req.ip)) return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  const body = req.body || {};
  const kind = body.kind === "chofer" ? "chofer" : body.kind === "pasajero" ? "pasajero" : null;
  const name = clean(body.name, 60);
  const municipio = clean(body.municipio, 60);
  const parsed = parseRiderPhone(body.phone);
  if (!kind) return res.status(400).json({ error: "Falta decir si eres pasajero o chofer" });
  if (!name) return res.status(400).json({ error: "Escribe tu nombre" });
  if (!parsed) return res.status(400).json({ error: "Revisa tu teléfono (le faltan o sobran números)" });
  if (!municipio) return res.status(400).json({ error: "Escribe tu municipio" });
  // El estado lo saca el servidor de la ubicación; la ubicación NO se guarda.
  const estado = body.lat != null && body.lng != null ? estadoAt(Number(body.lat), Number(body.lng)) : null;
  if (!estado) return res.status(400).json({ error: "Activa tu ubicación para saber en qué estado estás" });
  // Mismo número otra vez: se corrige lo suyo, no se repite. La respuesta es
  // igual en los dos casos (no dice si ese número ya estaba).
  await db
    .prepare(
      `INSERT INTO lista_espera (kind, name, phone, municipio, estado, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'), datetime('now'))
       ON CONFLICT (phone, kind) DO UPDATE SET name = excluded.name, municipio = excluded.municipio,
         estado = excluded.estado, updated_at = excluded.updated_at`
    )
    .run(kind, name, parsed.phone, municipio, estado.id);
  res.status(201).json({ ok: true, estado: estado.label });
});

module.exports = router;
