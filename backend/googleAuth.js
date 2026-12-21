// ---- Revisar el "pase" que da Google al tocar "Entrar con Google" (21-dic-2026) ----
// Google le entrega al celular un pase firmado (ID token, JWT) que dice qué
// cuenta de Google es. Aquí se comprueba sin librerías extra:
//   1) la firma es de Google (sus llaves públicas, que se bajan y se guardan
//      un rato según dice Google),
//   2) el pase es para MotoVecino (aud = nuestro GOOGLE_CLIENT_ID),
//   3) lo emitió Google (iss) y no ha vencido (exp).
// Sin GOOGLE_CLIENT_ID (variable en Render) todo esto queda apagado y la app
// no enseña el botón.
const crypto = require("node:crypto");

const GOOGLE_CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const ISSUERS = new Set(["accounts.google.com", "https://accounts.google.com"]);
const SKEW_S = 120; // relojes un poco desfasados
const MIN_REFETCH_MS = 60 * 1000;

function clientId() {
  return String(process.env.GOOGLE_CLIENT_ID || "").trim() || null;
}

// Las pruebas locales usan sus propias llaves (servidor de prueba en
// localhost). Cualquier otra dirección se ignora: en producción siempre son
// las de Google.
function certsUrl() {
  const u = String(process.env.GOOGLE_CERTS_URL || "");
  return /^http:\/\/(localhost|127\.0\.0\.1):\d+\//.test(u) ? u : GOOGLE_CERTS_URL;
}

let keys = new Map(); // kid → KeyObject
let keysExpire = 0;
let lastFetch = 0;

async function fetchKeys() {
  lastFetch = Date.now();
  const res = await fetch(certsUrl(), { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error("llaves de Google: HTTP " + res.status);
  const body = await res.json();
  const next = new Map();
  for (const jwk of body.keys || []) {
    if (jwk.kty !== "RSA" || !jwk.kid) continue;
    try { next.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: "jwk" })); } catch {}
  }
  const maxAge = /max-age=(\d+)/.exec(res.headers.get("cache-control") || "");
  keys = next;
  keysExpire = Date.now() + Math.min(Number(maxAge ? maxAge[1] : 3600), 24 * 3600) * 1000;
}

async function keyFor(kid) {
  if (Date.now() > keysExpire || (!keys.has(kid) && Date.now() - lastFetch > MIN_REFETCH_MS)) {
    try { await fetchKeys(); } catch (e) { console.warn("[google]", e.message); }
  }
  return keys.get(kid) || null;
}

const b64uJson = (s) => JSON.parse(Buffer.from(s, "base64url").toString("utf8"));

// Regresa { sub, email, name } si el pase es bueno, o null.
async function verifyGoogleIdToken(token) {
  const aud = clientId();
  if (!aud || typeof token !== "string" || token.length > 4096) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p))) return null;
  let header, claims;
  try {
    header = b64uJson(parts[0]);
    claims = b64uJson(parts[1]);
  } catch {
    return null;
  }
  if (!header || header.alg !== "RS256" || typeof header.kid !== "string") return null;
  const key = await keyFor(header.kid);
  if (!key) return null;
  const ok = crypto.verify("RSA-SHA256", Buffer.from(parts[0] + "." + parts[1]), key, Buffer.from(parts[2], "base64url"));
  if (!ok) return null;
  const now = Math.floor(Date.now() / 1000);
  if (!ISSUERS.has(claims.iss)) return null;
  if (claims.aud !== aud) return null;
  if (!Number.isFinite(claims.exp) || claims.exp + SKEW_S < now) return null;
  if (Number.isFinite(claims.iat) && claims.iat - SKEW_S > now) return null;
  if (typeof claims.sub !== "string" || !/^[0-9A-Za-z_-]{1,255}$/.test(claims.sub)) return null;
  return {
    sub: claims.sub,
    email: claims.email_verified === true && typeof claims.email === "string" ? claims.email.slice(0, 254) : null,
    name: typeof claims.name === "string" ? claims.name.slice(0, 80) : null,
  };
}

module.exports = { clientId, verifyGoogleIdToken };
