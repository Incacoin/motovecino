const express = require("express");
const crypto = require("node:crypto");
const db = require("../db");
const { isRateLimited, recordFailedAttempt, clearAttempts, clearAccount, RATE_LIMIT_MESSAGE } = require("../pinRateLimit");
const { clientId, verifyGoogleIdToken } = require("../googleAuth");
const { findUser, loginPayload } = require("./passkeys");

// ---- Entrar con Google, pasajeros y choferes (21-dic-2026) ----
// Igual que la huella: es una forma MÁS RÁPIDA de volver a entrar, no otra
// forma de crear cuenta. Google no nos da el teléfono, y MotoVecino lo
// necesita (el chofer llama, los avisos van por WhatsApp, evita cuentas
// falsas). Por eso:
//   - La primera vez la persona entra o se registra con su número + código
//     por WhatsApp, y ahí se conecta su cuenta de Google (/google/link).
//   - Después toca "Entrar con Google" y entra sin código (/google/login).
// En la base solo se guarda el número de cuenta de Google (sub), nunca el
// correo ni la foto. El código por WhatsApp sigue funcionando igual.
const router = express.Router();

const KINDS = { rider: "pasajero", driver: "chofer" };
const kindOf = (v) => (Object.hasOwn(KINDS, v) ? v : null);
const PAGES = { rider: "/pasajero.html", driver: "/chofer.html" };

// La app pregunta si el botón se enseña: sin GOOGLE_CLIENT_ID no, y solo en
// motovecinoapp.com (y localhost para probar). En los dominios viejos
// (motoyaapp.com, etc.) Google no deja entrar porque no están registrados en
// Google Cloud: ahí el botón llevaría a una página de error.
const GOOGLE_HOSTS = new Set(["motovecinoapp.com", "localhost", "127.0.0.1"]);
router.get("/google/config", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ clientId: GOOGLE_HOSTS.has(req.hostname) ? clientId() : null });
});

// ¿Esta cuenta tiene Google conectado? (lo que dice el perfil, desde el servidor:
// el celular no se entera si se quitó o se conectó desde otro lado).
router.post("/google/status", async (req, res) => {
  if (isRateLimited(req.ip, req.body)) return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  const kind = kindOf(req.body.kind);
  const user = kind && (await findUser(kind, req.body.phone, req.body.pin));
  if (!user) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(401).json({ error: "Vuelve a entrar." });
  }
  const row = await db.prepare("SELECT id FROM user_google WHERE kind = ? AND user_id = ?").get(kind, user.id);
  res.json({ linked: !!row });
});

router.post("/google/login", async (req, res) => {
  if (isRateLimited(req.ip)) return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  if (!clientId()) return res.status(404).json({ error: "Entrar con Google no está disponible." });
  const kind = kindOf(req.body.kind);
  const g = kind && (await verifyGoogleIdToken(req.body.credential));
  if (!g) {
    recordFailedAttempt(req.ip);
    return res.status(401).json({ error: "No se pudo entrar con Google. Intenta de nuevo o entra con el código por WhatsApp." });
  }
  const row = await db.prepare("SELECT id, user_id FROM user_google WHERE kind = ? AND google_sub = ?").get(kind, g.sub);
  if (!row) {
    // Cuenta de Google todavía sin conectar: la app le pide su número una
    // sola vez y al entrar la conecta (ver frontend/google.js).
    return res.status(404).json({
      needsPhone: true,
      name: g.name,
      email: g.email,
      error: kind === "driver"
        ? "Esa cuenta de Google aún no está conectada. Entra con tu número una vez y quedará conectada."
        : "Escribe tu número una sola vez. Después entras solo con Google.",
    });
  }
  const payload = await loginPayload(kind, row.user_id);
  if (!payload) return res.status(401).json({ error: "Esta cuenta ya no está activa." });
  clearAttempts(req.ip);
  clearAccount({ phone: payload.phone, driverId: kind === "driver" ? payload.id : undefined });
  await db.prepare("UPDATE user_google SET last_used_ms = ? WHERE id = ?").run(Date.now(), row.id);
  res.json({ ...payload, googleEmail: g.email });
});

// Conectar: ya dentro (teléfono + PIN que guarda el celular) + el pase de Google.
// Si esa cuenta de Google estaba en otro número, se pasa a este (la persona
// demostró las dos cosas); cada cuenta de MotoVecino tiene una sola de Google.
router.post("/google/link", async (req, res) => {
  if (isRateLimited(req.ip, req.body)) return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  if (!clientId()) return res.status(404).json({ error: "Entrar con Google no está disponible." });
  const kind = kindOf(req.body.kind);
  const user = kind && (await findUser(kind, req.body.phone, req.body.pin));
  if (!user) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(401).json({ error: "Vuelve a entrar para conectar Google." });
  }
  const g = await verifyGoogleIdToken(req.body.credential);
  if (!g) return res.status(401).json({ error: "No se pudo conectar con Google. Intenta de nuevo." });
  try {
    await db.tx(async () => {
      await db.prepare("DELETE FROM user_google WHERE kind = ? AND (google_sub = ? OR user_id = ?)").run(kind, g.sub, user.id);
      await db
        .prepare("INSERT INTO user_google (kind, user_id, google_sub, created_ms) VALUES (?, ?, ?, ?)")
        .run(kind, user.id, g.sub, Date.now());
    });
  } catch (e) {
    // Dos toques al mismo tiempo: el otro ya la conectó.
    if (db.isUniqueViolation(e)) return res.status(409).json({ error: "Ya se está conectando, espera un momento." });
    throw e;
  }
  res.json({ ok: true, email: g.email });
});

router.post("/google/unlink", async (req, res) => {
  if (isRateLimited(req.ip, req.body)) return res.status(429).json({ error: RATE_LIMIT_MESSAGE });
  const kind = kindOf(req.body.kind);
  const user = kind && (await findUser(kind, req.body.phone, req.body.pin));
  if (!user) {
    recordFailedAttempt(req.ip, req.body);
    return res.status(401).json({ error: "Vuelve a entrar para quitar Google." });
  }
  await db.prepare("DELETE FROM user_google WHERE kind = ? AND user_id = ?").run(kind, user.id);
  res.json({ ok: true });
});

// iPhone con la app en la pantalla de inicio: ahí la ventanita de Google no
// regresa a la app, así que Google manda el pase a esta dirección (modo
// "redirect") y aquí se devuelve a la página, en el # (que no viaja a ningún
// servidor ni queda en registros). La página lo usa igual que con la
// ventanita. Google pone la misma galleta g_csrf_token en el formulario y en
// el navegador: si no coinciden, no vino de un "Entrar con Google" de aquí.
function cookie(req, name) {
  const m = new RegExp("(?:^|;\\s*)" + name + "=([^;]*)").exec(req.get("cookie") || "");
  return m ? decodeURIComponent(m[1]) : null;
}
const sameText = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

router.post("/google/redirect/:kind(rider|driver)", express.urlencoded({ extended: false, limit: "16kb" }), (req, res) => {
  // Dos direcciones fijas (las que se registran en Google Cloud):
  // /api/google/redirect/rider y /api/google/redirect/driver.
  const kind = kindOf(req.params.kind);
  const page = PAGES[kind];
  const body = req.body || {};
  const csrf = cookie(req, "g_csrf_token");
  const cred = String(body.credential || "");
  if (!csrf || !body.g_csrf_token || !sameText(csrf, body.g_csrf_token) || !/^[A-Za-z0-9._-]{20,4096}$/.test(cred)) {
    return res.redirect(303, page + "#gerr=1");
  }
  res.set("Cache-Control", "no-store");
  res.set("Referrer-Policy", "no-referrer");
  res.redirect(303, page + "#gcred=" + cred);
});

module.exports = router;
