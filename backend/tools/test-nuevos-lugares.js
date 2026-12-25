// Preguntas de lugares nuevos por WhatsApp y Ayuda (25-dic-2026): van aparte de
// Soporte y con su tope de respuestas. No llama a la IA ni a Twilio: usa los dos
// de mentira, en un servidor propio. Necesita DATABASE_URL de la copia.
const path = require("node:path");
process.loadEnvFile(path.join(__dirname, "..", ".env"));
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(String(process.env.DATABASE_URL))) throw new Error("Esto solo se corre en localhost");
Object.assign(process.env, { WHATSAPP_QUIET_MS: "30", TWILIO_AUTH_TOKEN: "prueba", TWILIO_ACCOUNT_SID: "ACprueba", TWILIO_WHATSAPP_FROM: "+520000000000",
  WHATSAPP_WEBHOOK_URL: "http://prueba/wa", WHATSAPP_BOT: "on", LUGARES_POR_PERSONA: "3", LUGARES_POR_DIA: "5" });
delete process.env.TWILIO_API_KEY;
const express = require("express");
const db = require("../db");
const bot = require("../supportBot");
const { signatureFor } = require("../whatsappSupport");
const lugares = require("../nuevosLugares");
const { ESTADOS_LISTA, municipiosDe, activo } = require("../municipios");

let pass = 0, fail = 0;
const check = (label, cond, extra) => { if (cond) pass++; else { fail++; console.log("✗", label, extra === undefined ? "" : JSON.stringify(extra).slice(0, 300)); } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const frase = (m, e) => `Hola, soy de ${m}, ${e}. Quiero saber cómo llega MotoVecino a mi municipio.`;

const enviados = [], contextos = [];
let pasar = false;
bot.enabled = () => true;
bot.reply = async (h, ctx) => { contextos.push(ctx); return { text: "respuesta", handoff: pasar, reason: pasar ? "grupo listo" : null }; };

(async () => {
  // Las respuestas de otras corridas no deben gastar el tope de esta.
  await db.prepare("UPDATE support_messages SET tema = NULL WHERE tema IS NOT NULL").run();
  const app = express();
  app.post("/2010-04-01/Accounts/ACprueba/Messages.json", express.urlencoded({ extended: false }), (req, res) => { enviados.push(req.body); res.json({}); });
  app.use(express.json());
  app.use("/api", require("../routes/support"));
  const srv = app.listen(0);
  const base = `http://localhost:${srv.address().port}`;
  process.env.TWILIO_API_BASE = base;
  const admin = async (u, b = {}) => (await fetch(base + "/api/admin/support" + u, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ adminPin: process.env.ADMIN_PIN, ...b }) })).json();
  let sid = 0;
  const wa = async (tel, text) => {
    const antes = enviados.length;
    const p = { From: `whatsapp:+521${tel}`, Body: text, MessageSid: `SM${Date.now()}${sid++}`, ProfileName: "Ana" };
    await fetch(base + "/api/whatsapp/incoming", { method: "POST", headers: { "X-Twilio-Signature": signatureFor("prueba", "http://prueba/wa", p) }, body: new URLSearchParams(p) });
    for (let i = 0; i < 25 && enviados.length === antes; i++) await wait(20);
    await wait(40);
    return enviados.slice(antes).map((x) => x.Body);
  };
  const hilo = (tel) => db.prepare("SELECT t.* FROM support_threads t JOIN whatsapp_contacts c ON c.id = t.user_id AND t.user_type = 'whatsapp' WHERE c.phone = ?").get(tel);
  const tel = () => "99" + String(Math.floor(Math.random() * 1e8)).padStart(8, "0");
  const rider = async (estado, located) => { const phone = tel(); await db.prepare("INSERT INTO riders (phone, name, pin, city, city_located, estado) VALUES (?, 'Luis Uc', ?, 'tekax', ?, ?)").run(phone, "t" + phone, located, estado); return phone; };

  // ---- El mensaje del botón se reconoce para los 2,478 municipios ----
  let malos = 0;
  for (const e of ESTADOS_LISTA) for (const m of municipiosDe(e.id)) {
    const r = lugares.lugarDelTexto(frase(m.name, e.label));
    if (!r || r.nombre !== `${m.name}, ${e.label}`) malos++; else if (r.activo !== !!activo(m.id) && !municipiosDe(e.id).some((x) => x.id !== m.id && x.name === m.name)) malos++;
  }
  check("reconoce todos los municipios", malos === 0, malos);
  check("alcaldía también", !!lugares.lugarDelTexto("Hola, soy de Iztapalapa, Ciudad de México. Quiero saber cómo llega MotoVecino a mi alcaldía.").nombre);
  check("otro mensaje no cuenta", lugares.lugarDelTexto("hola cuanto cuesta") === null);
  check("lugar inventado no se guarda", lugares.lugarDelTexto(frase("<b>x</b>", "Veracruz")).nombre === null);

  // ---- WhatsApp: aparte, y con tope por persona ----
  const ana = tel();
  check("contesta", (await wa(ana, frase("Naolinco", "Veracruz")))[0] === "respuesta");
  check("la IA sabe el lugar", contextos.at(-1).includes("Naolinco, Veracruz"), contextos.at(-1));
  let t = await hilo(ana);
  check("queda como lugar nuevo", t.tema === "lugar" && t.lugar === "Naolinco, Veracruz", t);
  let l = await admin("/list");
  check("no sale en Soporte", !l.threads.some((x) => x.id === t.id) && l.lugares.threads.some((x) => x.id === t.id));
  await wa(ana, "y cuanto cuesta"); await wa(ana, "ok");
  check("la 4a: aviso de tope", (await wa(ana, "otra"))[0] === lugares.TEXTO_LIMITE);
  check("la 5a: ya no gasta", (await wa(ana, "otra más")).length === 0);
  t = await hilo(ana);
  check("el tope no le avisa al dueño", !t.needs_human && t.mode === "bot", t);

  // ---- Tope entre todos, sin quitarle a los de aquí ----
  const beto = tel();
  await wa(beto, frase("Peto", "Yucatán")); await wa(beto, "a");
  check("entre todos: 5 y se acaba", (await wa(tel(), frase("Peto", "Yucatán")))[0] === lugares.TEXTO_LIMITE);
  const local = await rider(null, 1);
  check("a los de aquí sí se les contesta", (await wa(local, "hola"))[0] === "respuesta");
  l = await admin("/list");
  t = await hilo(local);
  check("los de aquí salen en Soporte", !t.tema && l.threads.some((x) => x.id === t.id) && !l.lugares.threads.some((x) => x.id === t.id));
  check("municipio con servicio va a Soporte", (await wa(tel(), frase("Ticul", "Yucatán")))[0] === "respuesta");

  await db.prepare("UPDATE support_messages SET tema = NULL WHERE tema IS NOT NULL").run();
  // ---- Alguien de aquí pregunta por otro lugar, y luego se queja de un viaje ----
  await wa(local, frase("Peto", "Yucatán"));
  check("de aquí, preguntando por Peto: lugar nuevo", (await hilo(local)).tema === "lugar");
  await wa(local, "una queja de mi viaje #12");
  check("su queja regresa a Soporte", !(await hilo(local)).tema);
  await wa(local, frase("Peto", "Yucatán"));
  await db.prepare("UPDATE support_threads SET tema_at = datetime('now', '-2 days') WHERE id = ?").run((await hilo(local)).id);
  await wa(local, "hola");
  check("a los 2 días vuelve a Soporte", !(await hilo(local)).tema);

  // ---- Sin el botón: cuenta de otro estado, y lista de espera ----
  const camp = await rider("campeche", 0);
  await wa(camp, "hola");
  check("cuenta de Campeche: lugar nuevo", (await hilo(camp)).lugar === "Campeche");
  const esp = tel();
  await db.prepare("INSERT INTO lista_espera (kind, name, phone, municipio_id, municipio, estado) VALUES ('chofer', 'Eva', ?, '04004', 'Champotón', 'campeche')").run(esp);
  pasar = true;
  await wa(esp, "ya junté a mis 10");
  pasar = false;
  t = await hilo(esp);
  check("de la lista de espera: lugar nuevo y espera al dueño", t.lugar === "Champotón, Campeche" && Number(t.needs_human) === 1, t);
  l = await admin("/list");
  check("cuenta en nuevos lugares, no en Soporte", l.lugares.waiting >= 1 && !l.threads.some((x) => x.id === t.id));
  const v = await admin(`/${t.id}/tema`, { tema: "soporte" });
  check("se puede pasar a Soporte a mano", v.tema === "soporte" && (await admin("/list")).threads.some((x) => x.id === t.id), v);
  await admin(`/${t.id}/resolve`); await wa(esp, "hola");
  check("y ahí se queda", (await hilo(esp)).tema === "soporte");
  const sinPin = await fetch(base + `/api/admin/support/${t.id}/tema`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  check("sin PIN no se puede mover", sinPin.status >= 400, sinPin.status);

  // ---- Ayuda dentro de la app: mismo tope ----
  await db.prepare("UPDATE support_messages SET tema = NULL WHERE tema IS NOT NULL").run();
  const app1 = await rider("oaxaca", 0);
  const chat = async (text) => (await fetch(base + "/api/support/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ phone: app1, pin: "t" + app1, text }) }));
  const st = []; let ult;
  for (const x of ["a", "b", "c", "d"]) { ult = await chat(x); st.push(ult.status); }
  check("Ayuda: 3 respuestas y tope", st.join() === "200,200,200,429" && (await ult.json()).error === lugares.TEXTO_LIMITE, st);

  srv.close();
  console.log(`${fail ? "✗" : "✓"} ${pass} bien, ${fail} mal`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
