// Preguntas de gente de municipios donde todavía no estamos (25-dic-2026). Van
// aparte de Soporte (admin → Fuera de zona) y con su propio tope de respuestas
// de la IA, para que no le quiten las suyas a los municipios con servicio.
// La usan whatsappSupport.js (7972) y routes/support.js (Ayuda).
const db = require("./db");
const { DEFAULT_CITY_ID } = require("./cities");
const { estadoById, ESTADOS_LISTA } = require("./estados");
const { municipiosDe, activo } = require("./municipios");

// Respuestas de la IA al día (hora de Yucatán). Se cambian en Render.
const tope = (v, def) => (/^\d{1,4}$/.test(v || "") ? Number(v) : def);
const POR_PERSONA = tope(process.env.LUGARES_POR_PERSONA, 10);
const ENTRE_TODOS = tope(process.env.LUGARES_POR_DIA, 100);
const TEXTO_LIMITE = "Por hoy ya no puedo contestar más preguntas. Apúntate en motovecinoapp.com, en «¿Dónde está MotoVecino?», y te avisamos cuando lleguemos a tu municipio. Si es urgente, o ya juntaste a tu grupo de choferes, escribe la palabra PERSONA y te contesta el equipo.";
// Con el tope agotado, esto sí le llega al dueño.
const URGENTE = /^\W*persona\W*$|\b(una|alguna|otra) persona\b|urgen|emergencia|accidente|\bchoqu?e|\brob(o|aron)\b|\b911\b|\b(junte|juntamos|reuni|reunimos)\b|\bya (somos|tengo)\b/i;
const esUrgente = (text) => URGENTE.test(norm(text));

const norm = (s) => String(s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();

// El mensaje que deja escrito el botón «Pregunta por WhatsApp» (frontend/espera.js):
// "Hola, soy de Naolinco, Veracruz. Quiero saber cómo llega MotoVecino a mi municipio."
// → null si no es ese mensaje; { id: null } si el lugar no existe en la lista.
function lugarDelTexto(text) {
  const t = String(text || "").normalize("NFC");
  if (!/c[oó]mo llega motovecino a mi (municipio|alcald[ií]a)/i.test(t)) return null;
  const m = /soy de ([^\n]{2,80}), ([^,\n]{2,40})\. Quiero saber/i.exec(t);
  const estado = m && ESTADOS_LISTA.find((e) => norm(e.label) === norm(m[2]));
  const mpio = estado && municipiosDe(estado.id).find((x) => norm(x.name) === norm(m[1]));
  return mpio ? { id: mpio.id, nombre: `${mpio.name}, ${estado.label}` } : { id: null, nombre: null };
}

// ¿Este pasajero trae el municipio de relleno (Tekax) porque no se sabe el suyo?
// Misma condición que fueraSql (admin.js). → { estado } (puede ser null) o null.
async function sinMunicipio(user) {
  if (user.type === "chofer" || user.city !== DEFAULT_CITY_ID) return null;
  const r = await db.prepare(`SELECT city_located, estado,
      (SELECT COUNT(*) FROM rides WHERE rider_id = riders.id) + (SELECT COUNT(*) FROM ride_bookings WHERE rider_id = riders.id)
      + (SELECT COUNT(*) FROM business_orders WHERE rider_id = riders.id) AS usos
    FROM riders WHERE id = ?`).get(user.id);
  return !r || r.city_located || Number(r.usos) ? null : { estado: estadoById(r.estado) };
}

// Decide si la plática es de un lugar nuevo y lo guarda en ella (tema, lugar).
// account: { type, id, city } o null si ese número no tiene cuenta.
async function clasificar(thread, { account, phone, text }) {
  const guardar = async (tema, lugar = null, id = null) => {
    await db.prepare("UPDATE support_threads SET tema = ?, lugar = ?, lugar_id = ?, tema_at = datetime('now') WHERE id = ?").run(tema, lugar, id, thread.id);
    return db.prepare("SELECT * FROM support_threads WHERE id = ?").get(thread.id);
  };
  const esLugar = thread.tema === "lugar";
  if (/viaje\s*#\s*\d/i.test(text)) return thread.tema === "soporte" ? thread : guardar("soporte"); // queja de un viaje: se queda en Soporte
  if (thread.mode === "humano") return thread; // ya la atiende el equipo: no se mueve sola
  const dicho = lugarDelTexto(text);
  if (dicho) return activo(dicho.id) ? (esLugar ? guardar(null) : thread) : guardar("lugar", dicho.nombre, dicho.id);

  const fuera = account ? await sinMunicipio(account) : null;
  if (account && !fuera) {
    // Es de donde sí hay servicio y preguntó por otro lugar: al día siguiente
    // sus mensajes vuelven a Soporte.
    if (!esLugar) return thread;
    const r = await db.prepare("SELECT 1 AS si FROM support_threads WHERE id = ? AND tema_at >= datetime('now', '-1 days')").get(thread.id);
    return r ? thread : guardar(null);
  }
  if (thread.tema === "soporte") return thread;
  if (thread.lugar_id && !activo(thread.lugar_id)) return thread; // ya se sabe cuál, y sigue sin abrir
  const espera = await db.prepare("SELECT municipio_id, municipio, estado FROM lista_espera WHERE phone = ? ORDER BY id DESC").all(phone || "");
  const e = espera.find((x) => !activo(x.municipio_id));
  if (e) return guardar("lugar", `${e.municipio}, ${estadoById(e.estado)?.label || e.estado}`, e.municipio_id);
  if (thread.lugar_id) return guardar(null); // su municipio ya abrió
  if (!esLugar && fuera && fuera.estado) return guardar("lugar", fuera.estado.label);
  return thread;
}

// Aparta una respuesta de la IA antes de pedirla (si no, varios mensajes a la vez
// se saltan el tope). → ok; ocupado: ya hay una en camino para esta plática;
// avisado: hoy ya se le dijo que se acabó. Con ok, llamar soltar() al guardarla.
const enCamino = new Set();
const soltar = (threadId) => enCamino.delete(threadId);
async function apartar(threadId) {
  if (enCamino.has(threadId)) return { ok: false, ocupado: true };
  enCamino.add(threadId);
  const otras = enCamino.size - 1;
  try {
    const c = await contar(threadId);
    const ok = c.suyas < POR_PERSONA && c.todos + otras < ENTRE_TODOS;
    if (!ok) soltar(threadId);
    return { ok, avisado: c.avisos > 0 };
  } catch (e) { soltar(threadId); throw e; }
}
async function contar(threadId) {
  const dia = new Date(Date.now() - 6 * 3600e3).toISOString().slice(0, 10);
  const desde = `${dia} 06:00:00`; // medianoche de Yucatán en UTC, como created_at
  const r = await db.prepare(
    `SELECT COUNT(*) FILTER (WHERE tema = 'lugar') AS todos,
            COUNT(*) FILTER (WHERE tema = 'lugar' AND thread_id = ?) AS suyas,
            COUNT(*) FILTER (WHERE tema = 'limite' AND thread_id = ?) AS avisos
     FROM support_messages WHERE tema IS NOT NULL AND created_at >= ?`
  ).get(threadId, threadId, desde);
  return { todos: Number(r.todos), suyas: Number(r.suyas), avisos: Number(r.avisos) };
}

// Para los datos que recibe la IA.
function contexto(thread) {
  if (thread.tema !== "lugar") return [];
  const donde = thread.lugar_id ? `Parece que pregunta por ${thread.lugar}, donde todavía no estamos.`
    : thread.lugar ? `Abrió la app en ${thread.lugar}, fuera de los municipios con servicio; no se sabe en cuál (pregúntaselo si hace falta).`
      : "Parece que pregunta por un municipio donde todavía no estamos; no se sabe cuál.";
  return [`${donde} Si la persona habla de otro municipio, hazle caso a ella.`];
}

module.exports = { lugarDelTexto, sinMunicipio, clasificar, apartar, soltar, esUrgente, contexto, TEXTO_LIMITE, POR_PERSONA, ENTRE_TODOS };
