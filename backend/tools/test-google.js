// Prueba de "Entrar con Google" (routes/google.js + googleAuth.js), pasajero y chofer.
// La copia debe arrancar con, en backend/.env:
//   GOOGLE_CLIENT_ID=prueba.apps.googleusercontent.com
//   GOOGLE_CERTS_URL=http://localhost:3079/certs
// Esta prueba levanta ese servidor de llaves en 3079 y firma sus propios pases
// (como si fuera Google). Nunca se corre contra producción.
//   BASE=http://localhost:3077 node tools/test-google.js
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
process.loadEnvFile(path.join(__dirname, "..", ".env"));
const BASE = process.env.BASE || "http://localhost:3077";
for (const u of [BASE, process.env.DATABASE_URL]) {
  if (!/^(https?|postgres):\/\/([^@/]*@)?(localhost|127\.0\.0\.1)[:/]/.test(String(u))) throw new Error("Esto solo se corre en localhost: " + u);
}
const db = require("../db");
const AUD = process.env.GOOGLE_CLIENT_ID;
const CERTS = new URL(process.env.GOOGLE_CERTS_URL);

let pass = 0;
let fail = 0;
function check(label, cond, extra) {
  if (cond) pass++;
  else {
    fail++;
    console.log("✗", label, extra !== undefined ? JSON.stringify(extra).slice(0, 300) : "");
  }
}
async function post(url, body, opts = {}) {
  const res = await fetch(BASE + "/api" + url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
    body: typeof body === "string" ? body : JSON.stringify(body || {}),
    redirect: "manual",
  });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data, location: res.headers.get("location") };
}

// Llaves "de Google" de mentira: una buena (publicada) y una extraña (no publicada).
const good = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const evil = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const KID = "prueba-1";
const jwk = { ...good.publicKey.export({ format: "jwk" }), kid: KID, alg: "RS256", use: "sig" };

function token(claims = {}, { key = good.privateKey, kid = KID, alg = "RS256" } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg, kid, typ: "JWT" })).toString("base64url");
  const c = Buffer.from(JSON.stringify({
    iss: "https://accounts.google.com", aud: AUD, sub: "1000001", email: "vecino@gmail.com", email_verified: true,
    name: "Vecino Prueba", iat: now, exp: now + 3600, ...claims,
  })).toString("base64url");
  const sig = crypto.sign("RSA-SHA256", Buffer.from(h + "." + c), key).toString("base64url");
  return `${h}.${c}.${sig}`;
}

async function main() {
  if (!AUD || !process.env.GOOGLE_CERTS_URL) throw new Error("Falta GOOGLE_CLIENT_ID / GOOGLE_CERTS_URL en .env");
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "public, max-age=60" });
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise((r) => server.listen(Number(CERTS.port), "127.0.0.1", r));

  const stamp = String(Date.now()).slice(-7);
  const riderPhone = "991" + stamp;
  const driverPhone = "992" + stamp;
  const otherPhone = "993" + stamp;
  const sub = "g" + stamp;
  const r = await db.prepare("INSERT INTO riders (phone, name, city, pin) VALUES (?, 'Google Prueba', 'tekax', ?)").run(riderPhone, "4" + stamp.slice(-3));
  const rider = await db.prepare("SELECT id, phone, pin FROM riders WHERE phone = ?").get(riderPhone);
  await db.prepare("INSERT INTO riders (phone, name, city, pin) VALUES (?, 'Otro', 'tekax', ?)").run(otherPhone, "5" + stamp.slice(-3));
  const other = await db.prepare("SELECT id, phone, pin FROM riders WHERE phone = ?").get(otherPhone);
  await db.prepare("INSERT INTO drivers (name, phone, pin, vehicle, status, city) VALUES ('Chofer Google', ?, ?, 'Moto', 'offline', 'tekax')").run(driverPhone, "6" + stamp.slice(-3));
  const driver = await db.prepare("SELECT id, phone, pin FROM drivers WHERE phone = ?").get(driverPhone);
  void r;

  try {
    const cfg = await fetch(BASE + "/api/google/config").then((x) => x.json());
    check("config da el client id", cfg.clientId === AUD, cfg);

    // Sin conectar: pide el número (y no da la cuenta).
    const t1 = token({ sub });
    const first = await post("/google/login", { kind: "rider", credential: t1 });
    check("Google sin conectar → 404 needsPhone", first.status === 404 && first.data.needsPhone === true && !first.data.pin, first);
    check("sin conectar regresa nombre y correo (para preguntar antes de conectar)", first.data && first.data.name === "Vecino Prueba" && first.data.email === "vecino@gmail.com", first.data);
    const st0 = await post("/google/status", { kind: "rider", phone: rider.phone, pin: rider.pin });
    check("estado: sin Google", st0.status === 200 && st0.data.linked === false, st0);
    const stBad = await post("/google/status", { kind: "rider", phone: rider.phone, pin: "0000" });
    check("estado con PIN malo = 401", stBad.status === 401, stBad);

    // Conectar requiere teléfono + PIN correctos.
    const badLink = await post("/google/link", { kind: "rider", phone: rider.phone, pin: "0000", credential: t1 });
    check("conectar con PIN malo = 401", badLink.status === 401, badLink);
    const link = await post("/google/link", { kind: "rider", phone: rider.phone, pin: rider.pin, credential: t1 });
    check("conectar con teléfono + PIN", link.status === 200 && link.data.ok && link.data.email === "vecino@gmail.com", link);
    const row = await db.prepare("SELECT * FROM user_google WHERE kind = 'rider' AND user_id = ?").get(rider.id);
    check("en la base solo el sub, sin correo", row && row.google_sub === sub && !("email" in row), row);
    const st1 = await post("/google/status", { kind: "rider", phone: rider.phone, pin: rider.pin });
    check("estado: conectado", st1.status === 200 && st1.data.linked === true, st1);

    // Entrar.
    const ok = await post("/google/login", { kind: "rider", credential: token({ sub }) });
    check("entrar con Google da la cuenta (con PIN, como el código)", ok.status === 200 && ok.data.id === rider.id && ok.data.pin === rider.pin && ok.data.googleEmail === "vecino@gmail.com", ok);

    // Pases malos.
    const cases = [
      ["firma con llave ajena", token({ sub }, { key: evil.privateKey })],
      ["llave desconocida (kid)", token({ sub }, { kid: "otra" })],
      ["para otra app (aud)", token({ sub, aud: "otra.apps.googleusercontent.com" })],
      ["de otro emisor (iss)", token({ sub, iss: "https://evil.example.com" })],
      ["vencido", token({ sub, exp: Math.floor(Date.now() / 1000) - 3600 })],
      ["alg none", (() => { const t = token({ sub }).split("."); t[0] = Buffer.from(JSON.stringify({ alg: "none", kid: KID })).toString("base64url"); return t[0] + "." + t[1] + "."; })()],
      ["alterado (otro sub)", (() => { const t = token({ sub: "999" }).split("."); t[1] = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(t[1], "base64url")), sub })).toString("base64url"); return t.join("."); })()],
      ["basura", "no.es.token"],
    ];
    for (const [label, cred] of cases) {
      const res = await post("/google/login", { kind: "rider", credential: cred });
      check(`rechaza pase: ${label}`, res.status === 401 && !(res.data && res.data.pin), res);
    }
    // Esos 8 rechazos cuentan para el límite por IP: se limpia entrando bien.
    await post("/google/login", { kind: "rider", credential: token({ sub }) });

    // La misma cuenta de Google no sirve para chofer si no se conectó ahí.
    const asDriver = await post("/google/login", { kind: "driver", credential: token({ sub }) });
    check("Google de pasajero no entra como chofer", asDriver.status === 404, asDriver);

    // Chofer: conectar y entrar.
    const dSub = "d" + stamp;
    const dl = await post("/google/link", { kind: "driver", phone: driver.phone, pin: driver.pin, credential: token({ sub: dSub }) });
    check("chofer conecta Google", dl.status === 200, dl);
    const din = await post("/google/login", { kind: "driver", credential: token({ sub: dSub }) });
    check("chofer entra con Google", din.status === 200 && din.data.id === driver.id && din.data.pin === driver.pin && !("deposit_account" in din.data), din);

    // La misma cuenta de Google conectada en otro número se pasa al nuevo.
    const move = await post("/google/link", { kind: "rider", phone: other.phone, pin: other.pin, credential: token({ sub }) });
    const moved = await post("/google/login", { kind: "rider", credential: token({ sub }) });
    check("conectar en otro número la pasa a ese número", move.status === 200 && moved.status === 200 && moved.data.id === other.id, moved);
    const n = await db.prepare("SELECT COUNT(*) AS n FROM user_google WHERE kind = 'rider' AND google_sub = ?").get(sub);
    check("una sola fila por cuenta de Google", Number(n.n) === 1, n);

    // Cambiar el PIN desconecta Google (el que lo conectó con el PIN viejo ya no entra).
    const cp = await post(`/riders/${other.id}/change-pin`, { phone: other.phone, pin: other.pin });
    const afterPin = await post("/google/login", { kind: "rider", credential: token({ sub }) });
    check("cambiar PIN desconecta Google", cp.status === 200 && afterPin.status === 404, { cp, afterPin });
    other.pin = cp.data && cp.data.pin;
    await post("/google/link", { kind: "rider", phone: other.phone, pin: other.pin, credential: token({ sub }) });

    // Quitar.
    const un = await post("/google/unlink", { kind: "rider", phone: other.phone, pin: other.pin });
    const after = await post("/google/login", { kind: "rider", credential: token({ sub }) });
    check("después de quitar ya no entra", un.status === 200 && after.status === 404, after);

    // Chofer borrado ya no entra (y se borra su Google).
    await db.prepare("UPDATE drivers SET deleted_at = datetime('now') WHERE id = ?").run(driver.id);
    const gone = await post("/google/login", { kind: "driver", credential: token({ sub: dSub }) });
    check("chofer borrado no entra con Google", gone.status === 401 && !(gone.data && gone.data.pin), gone);

    // Regreso desde la página de Google (iPhone / app de Play).
    const cred = token({ sub });
    const form = (csrfBody, cookie) => fetch(BASE + "/api/google/redirect?kind=driver", {
      method: "POST", redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded", ...(cookie ? { Cookie: "g_csrf_token=" + cookie } : {}) },
      body: new URLSearchParams({ credential: cred, g_csrf_token: csrfBody }).toString(),
    });
    const good303 = await form("abc123", "abc123");
    check("regreso de Google → página del chofer con el pase en el #", good303.status === 303 && good303.headers.get("location") === "/chofer.html#gcred=" + cred, good303.headers.get("location"));
    const bad303 = await form("abc123", "otra");
    check("galleta distinta → error, sin pase", bad303.status === 303 && bad303.headers.get("location") === "/chofer.html#gerr=1", bad303.headers.get("location"));
    const noCookie = await form("abc123", null);
    check("sin galleta → error, sin pase", noCookie.status === 303 && noCookie.headers.get("location") === "/chofer.html#gerr=1", noCookie.headers.get("location"));

    // El botón de Google puede cargar (CSP).
    const page = await fetch(BASE + "/pasajero.html");
    const csp = page.headers.get("content-security-policy") || "";
    check("CSP deja cargar el botón de Google", /script-src[^;]*accounts\.google\.com\/gsi\/client/.test(csp) && /frame-src[^;]*accounts\.google\.com\/gsi\//.test(csp), csp);
  } finally {
    await db.prepare("DELETE FROM user_google WHERE (kind = 'rider' AND user_id IN (?, ?)) OR (kind = 'driver' AND user_id = ?)").run(rider.id, other.id, driver.id);
    await db.prepare("DELETE FROM riders WHERE id IN (?, ?)").run(rider.id, other.id);
    await db.prepare("DELETE FROM drivers WHERE id = ?").run(driver.id);
    server.close();
  }

  console.log(fail ? `✗ ${fail} mal, ${pass} bien` : `✓ Todo bien (${pass} pruebas)`);
  await db.close();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => {
  console.log("✗ Error:", e.message);
  try { await db.close(); } catch {}
  process.exit(1);
});
