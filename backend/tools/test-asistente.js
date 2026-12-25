// Lo que sabe el Asistente MotoVecino de los 32 estados (25-dic-2026): sus reglas
// y el municipio de quien escribe. No llama a la IA (no gasta ni pide clave).
// Necesita DATABASE_URL de la copia.
const path = require("node:path");
const fs = require("node:fs");
process.env.PUNTOS_ACTIVOS = "1";
process.loadEnvFile(path.join(__dirname, "..", ".env"));
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(String(process.env.DATABASE_URL))) throw new Error("Esto solo se corre en localhost");
const db = require("../db");
const { systemPrompt } = require("../supportBot");
const { META } = require("../municipios");
const { userContext } = require("../routes/support");

let pass = 0, fail = 0;
const check = (label, cond, extra) => { if (cond) pass++; else { fail++; console.log("✗", label, extra ?? ""); } };

const leer = (...p) => fs.readFileSync(path.join(__dirname, "..", ...p), "utf8");
const portada = leer("..", "frontend", "index.html");
const pantallas = ["index.html", "comida.html", "pasajero.html", "chofer.html", "negocio.html", "espera.js", "ayuda.html"].map((f) => leer("..", "frontend", f)).join("\n");
// Botones que el asistente le dice a la gente: si uno cambia de nombre en la app, hay que cambiarlo en supportBot.js.
const BOTONES = ["Abrir MotoVecino", "Instalar app", "Pedir más $", "Ya llegué", "Iniciar viaje", "finalizar viaje", "Avisar otra vez", "El pasajero no llegó", "Ya no puedo ir",
  "Mi meta de hoy", "Mis premios", "Pagos y cuenta", "Invita pasajeros", "Confirmar punto de encuentro", "Ya voy", "Compartir", "Seguridad", "Agendar para más tarde",
  "Cancelar viaje", "Mis viajes", "Mis pedidos", "Invita a tu vecino", "Mis monedas", "¿Alguien te invitó?", "Reenviar código", "Modo chofer", "Registrar mi negocio", "Invita a otro chofer", "Mis pagos", "Avisos de viajes", "Disponible"];

(async () => {
  const bk = leer("routes", "bookings.js");
  check("agendar: 40 min, 7 días y 3 a la vez", /MIN_AHEAD_MS = 40 \* MIN/.test(bk) && /MAX_AHEAD_MS = 7 \* 24/.test(bk) && /MAX_PER_RIDER = 3;/.test(bk));
  for (const ch of ["app", "whatsapp"]) {
    const p = systemPrompt(ch);
    check(`${ch}: requisitos iguales a los de la app`, p.includes(`Se apuntan ${META.abrir} choferes`) && p.includes(`${META.choferes} choferes y ${META.viajes} viajes`));
    check(`${ch}: dice dónde apuntarse`, p.includes("¿Dónde está MotoVecino?") && p.includes("Quiero que llegue aquí"));
    check(`${ch}: Celestún aparte`, p.includes("en Celestún la app sí se puede usar"));
    check(`${ch}: Play Store con el mismo enlace de la portada`, portada.includes("https://play.google.com/store/apps/details?id=com.motovecino.app") && p.includes("https://play.google.com/store/apps/details?id=com.motovecino.app"));
    check(`${ch}: chofer entra con código`, !p.includes("PIN de chofer"));
    check(`${ch}: faltas`, p.includes("Con 3 faltas en 7 días") && p.includes("500 metros"));
    check(`${ch}: premios vigentes`, p.includes("# Premios") && p.includes("gana $20 de saldo a favor"));
    for (const b of BOTONES) check(`${ch}: el botón «${b}» existe en la app`, p.includes(b) && pantallas.includes(b));
    check(`${ch}: sin huecos`, !/undefined|NaN|\[object/.test(p));
  }
  // Al terminar las promociones deja de ofrecerlas, pero no lo ya ganado.
  const ahora = Date.now;
  Date.now = () => Date.parse("2027-04-10T18:00:00Z");
  let p = systemPrompt("app");
  check("abril: ya no ofrece $20 por invitar", !p.includes("gana $20"));
  check("abril: el viaje cortesía ganado se puede usar", p.includes("lo puede usar hasta el 30 de abril de 2027"));
  check("abril: monedas solo para canjear", p.includes("los viajes ya no dan monedas") && !p.includes("se vencen tras"));
  Date.now = () => Date.parse("2027-05-10T18:00:00Z");
  p = systemPrompt("app");
  check("mayo: sin promociones", !p.includes("Mis monedas") && !p.includes("cortesía"), p.slice(p.indexOf("# Premios"), p.indexOf("# Entrar")));
  Date.now = ahora;
  const tel = () => "99" + String(Math.floor(Math.random() * 1e8)).padStart(8, "0");
  const rider = async (estado, located, city = "tekax") => {
    const phone = tel();
    const r = await db.prepare("INSERT INTO riders (phone, name, pin, city, city_located, estado) VALUES (?, 'Luis Uc', ?, ?, ?, ?)").run(phone, "t" + phone, city, located, estado);
    return { type: "pasajero", id: r.lastInsertRowid, name: "Luis Uc", phone, city };
  };
  const enCampeche = await rider("campeche", 0);
  let c = await userContext(enCampeche);
  check("de Campeche: no dice Tekax", c.includes("Campeche") && !c.includes("Tekax"), c);
  c = await userContext(await rider(null, 0));
  check("sin ubicación: no se sabe", c.includes("Municipio: no se sabe") && !c.includes("Tekax"), c);
  c = await userContext(await rider("otro", 0));
  check("otro país: no se sabe", c.includes("Municipio: no se sabe"), c);
  c = await userContext(await rider(null, 1));
  check("de Tekax: Tekax", c.includes("Municipio: Tekax."), c);
  c = await userContext(await rider(null, 1, "ticul"));
  check("de Ticul: Ticul", c.includes("Municipio: Ticul."), c);
  const agendo = await rider("campeche", 0);
  await db.prepare("INSERT INTO ride_bookings (rider_id, city, pickup_lat, pickup_lng, dest_lat, dest_lng, offer_price, scheduled_at_ms, status) VALUES (?, 'tekax', 20.2, -89.28, 20.21, -89.28, 15, 0, 'cancelado')").run(agendo.id);
  c = await userContext(agendo);
  check("de Campeche pero ya agendó en Tekax: Tekax", c.includes("Municipio: Tekax."), c);
  await db.prepare("INSERT INTO lista_espera (kind, name, phone, municipio_id, municipio, estado, encargado) VALUES ('chofer', 'Luis Uc', ?, '04004', 'Champotón', 'campeche', 1)").run(enCampeche.phone);
  c = await userContext(enCampeche);
  check("apuntado: sabe el municipio y que quiere ser encargado", c.includes("como chofer (quiere ser el encargado) en Champotón, Campeche."), c);
  check("lo de la lista va como dato sin comprobar", c.includes("número sin comprobar"), c);
  check("sin teléfono en los datos", !c.includes(enCampeche.phone), c);
  await db.prepare("DELETE FROM lista_espera WHERE phone = ?").run(enCampeche.phone);
  console.log(fail ? `✗ ${fail} mal, ${pass} bien` : `✓ ${pass} bien, 0 mal`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
