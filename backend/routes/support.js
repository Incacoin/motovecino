// Ayuda dentro de la app (24-oct-2026). El pasajero o el chofer escribe en
// ayuda.html; contesta el Asistente MotoVecino (supportBot.js) y, cuando no
// le toca o la persona lo pide, la conversación pasa al equipo, que contesta
// desde la pestaña Soporte del admin. El WhatsApp de soporte (9422) se queda
// solo para quien no puede entrar a la app.
const express = require("express");
const db = require("../db");
const bot = require("../supportBot");
const push = require("../push");
const { isRateLimited, recordFailedAttempt, clearAttempts, RATE_LIMIT_MESSAGE } = require("../pinRateLimit");
const { checkAdminPin } = require("./admin");
const { CITIES } = require("../cities");
const { estadoById } = require("../estados");
const whatsapp = require("../whatsappSupport");
const lugares = require("../nuevosLugares");
const cityLabel = (id) => { const c = CITIES.find((x) => x.id === (id || "tekax")); return c ? c.label : (id === "progreso" ? "Progreso" : String(id)); };

const router = express.Router();

const numericParam = (req, res, next, value) => (/^\d{1,9}$/.test(value) ? next() : res.status(404).json({ error: "No encontrado" }));
router.param("id", numericParam);

const MSG_MAX = 500;
const USER_DAY_LIMIT = 40; // mensajes de una persona al día
const HISTORY_FOR_BOT = 20;
const clean = (t, max) => (typeof t === "string" ? t.trim().slice(0, max) : "");

// Quien escribe: pasajero o chofer, con el mismo teléfono + PIN guardado que
// usan sus apps para todo lo demás.
async function authUser(req, res) {
  if (isRateLimited(req.ip, req.body)) {
    res.status(429).json({ error: RATE_LIMIT_MESSAGE });
    return null;
  }
  const { as, phone, pin } = req.body || {};
  const type = as === "chofer" ? "chofer" : "pasajero";
  let user = null;
  if (phone && pin) {
    user = type === "chofer"
      ? await db.prepare("SELECT id, name, phone, city, vehicle_type FROM drivers WHERE phone = ? AND pin = ? AND deleted_at IS NULL").get(String(phone), String(pin))
      : await db.prepare("SELECT id, name, phone, city FROM riders WHERE phone = ? AND pin = ?").get(String(phone), String(pin));
  }
  if (!user) {
    recordFailedAttempt(req.ip, req.body);
    res.status(401).json({ error: "Vuelve a entrar a la app para usar Ayuda." });
    return null;
  }
  clearAttempts(req.ip);
  return { type, ...user };
}

async function threadFor(user) {
  await db.prepare("INSERT INTO support_threads (user_type, user_id) VALUES (?, ?) ON CONFLICT (user_type, user_id) DO NOTHING")
    .run(user.type, user.id);
  return db.prepare("SELECT * FROM support_threads WHERE user_type = ? AND user_id = ?").get(user.type, user.id);
}

async function messagesOf(threadId, limit = 80) {
  const rows = await db.prepare("SELECT id, sender, text, media_type, created_at FROM support_messages WHERE thread_id = ? ORDER BY id DESC LIMIT ?")
    .all(threadId, limit);
  return rows.reverse();
}

// media: { url, type } — foto/audio/video que llegó por WhatsApp (ver whatsappSupport.js).
// tema: ver nuevosLugares.js.
async function addMessage(threadId, sender, text, media = null, tema = null) {
  await db.prepare("INSERT INTO support_messages (thread_id, sender, text, media_url, media_type, tema) VALUES (?, ?, ?, ?, ?, ?)")
    .run(threadId, sender, text, media ? media.url : null, media ? media.type : null, tema);
  await db.prepare("UPDATE support_threads SET updated_at = datetime('now') WHERE id = ?").run(threadId);
}

async function handOff(thread, reason) {
  await db.prepare("UPDATE support_threads SET mode = 'humano', needs_human = 1, handoff_reason = ? WHERE id = ?")
    .run(String(reason || "").slice(0, 200) || null, thread.id);
}

// Quien no ha dado su ubicación, o la dio fuera de los municipios abiertos, trae
// el municipio de relleno (Tekax): al asistente se le dice lo que sí se sabe.
async function municipioDe(user) {
  const fuera = await lugares.sinMunicipio(user);
  if (!fuera) return cityLabel(user.city);
  const e = fuera.estado;
  return e ? `todavía no estamos en el suyo (abrió la app en ${e.label}; no se sabe en qué municipio)` : "no se sabe";
}

// Lo que apuntó con ese mismo número en la lista de espera (routes/espera.js).
async function esperaLines(phone) {
  const rows = await db.prepare("SELECT kind, municipio, estado, encargado FROM lista_espera WHERE phone = ? ORDER BY id").all(phone || "");
  return rows.map((e) => `Con este número alguien se apuntó en la lista de espera (número sin comprobar) como ${e.kind === "chofer" ? "chofer" : "pasajero"}${e.encargado ? " (quiere ser el encargado)" : ""} en ${e.municipio}, ${estadoById(e.estado)?.label || e.estado}.`);
}

// Lo que el asistente puede saber de quien escribe: nombre, municipio y sus
// últimos viajes (para contestar "¿por qué me cobraron…?"). Nada de teléfonos.
async function userContext(user) {
  const col = user.type === "chofer" ? "driver_id" : "rider_id";
  const rides = await db.prepare(
    `SELECT id, ride_type, service_kind, status, agreed_price, offer_price, passengers, children, cancelled_by, created_at
     FROM rides WHERE ${col} = ? ORDER BY id DESC LIMIT 3`
  ).all(user.id);
  const lines = [
    `Es ${user.type === "chofer" ? `chofer (${user.vehicle_type === "taxi" ? "taxi" : user.vehicle_type || "mototaxi"})` : "pasajero"}.`,
    `Nombre: ${String(user.name || "").split(/\s+/)[0] || "sin nombre"}. Municipio: ${await municipioDe(user)}.`,
    ...(await esperaLines(user.phone)),
  ];
  if (rides.length) {
    lines.push("Últimos viajes (hora UTC):");
    for (const r of rides) {
      const price = r.agreed_price ?? r.offer_price;
      lines.push(`- #${r.id} ${r.created_at} · ${r.ride_type || "moto"}${r.service_kind && r.service_kind !== "pasaje" ? ` (${r.service_kind})` : ""} · ${r.status}${r.cancelled_by ? ` por ${r.cancelled_by}` : ""}${price != null ? ` · precio $${price}` : ""} · ${r.passengers || 1} adulto(s)${r.children ? `, ${r.children} niño(s)` : ""}`);
    }
  } else {
    lines.push("No tiene viajes todavía.");
  }
  return lines.join("\n");
}

// Aviso al celular del dueño: alguien espera respuesta en Ayuda.
function notifyOwner(user, thread, text) {
  const who = `${String(user.name || "").split(/\s+/)[0] || "Alguien"} (${user.type})`;
  push.notifySupport("admin", 0, {
    kind: "admin", tag: `ayuda-${thread.id}`, url: thread.tema === "lugar" ? "/admin.html#fuera" : "/admin.html#soporte",
    title: thread.tema === "lugar" ? `📍 ${who} pregunta por ${thread.lugar || "un lugar nuevo"}` : `💬 ${who} te escribió en Ayuda`, body: text.slice(0, 140),
  }).catch((e) => console.warn("[ayuda] aviso al dueño:", e.message));
}

function publicThread(thread, messages) {
  return { mode: thread.mode, waiting: !!thread.needs_human, bot: bot.enabled(), messages };
}

// Abrir Ayuda (sin text) o mandar un mensaje. Contesta con la conversación.
router.post("/support/chat", async (req, res) => {
  const user = await authUser(req, res);
  if (!user) return;
  let thread = await threadFor(user);
  const text = clean(req.body.text, MSG_MAX);
  if (text) {
    const day = await db.prepare(
      "SELECT COUNT(*) AS n FROM support_messages WHERE thread_id = ? AND sender = 'usuario' AND created_at >= datetime('now', '-1 days')"
    ).get(thread.id);
    if (Number(day.n) >= USER_DAY_LIMIT) return res.status(429).json({ error: "Ya mandaste muchos mensajes hoy. Te contestamos aquí en cuanto podamos." });
    thread = await lugares.clasificar(thread, { account: user, phone: user.phone, text });
    // Lugares nuevos: con su propio tope de respuestas de la IA (nuevosLugares.js).
    const conTope = thread.tema === "lugar" && thread.mode !== "humano" && bot.enabled();
    const cupo = conTope ? await lugares.apartar(thread.id) : { ok: true };
    if (cupo.ocupado) return res.status(429).json({ error: "Espera un momento a que te conteste." });
    try {
      await addMessage(thread.id, "usuario", text);
      if (thread.mode === "humano") {
        await db.prepare("UPDATE support_threads SET needs_human = 1 WHERE id = ?").run(thread.id);
      } else if (!bot.enabled()) {
        // Sin asistente (sin clave o SUPPORT_BOT=off): va directo al equipo, sin
        // mensaje automático; ayuda.html ya dice que una persona contesta.
        await handOff(thread, "Asistente apagado");
      } else if (!cupo.ok) {
        const urge = lugares.esUrgente(text);
        await addMessage(thread.id, "asistente", urge ? bot.HANDOFF_TEXT : lugares.TEXTO_LIMITE, null, urge ? null : "limite");
        if (urge) await handOff(thread, "Llegó al tope del asistente y pide a una persona");
      } else {
        const history = (await messagesOf(thread.id, HISTORY_FOR_BOT)).map((m) => ({ sender: m.sender, text: m.text }));
        const answer = await bot.reply(history, [await userContext(user), ...lugares.contexto(thread)].join("\n"));
        await addMessage(thread.id, "asistente", answer.text, null, conTope ? "lugar" : null);
        if (answer.handoff) await handOff(thread, answer.reason);
      }
    } finally { if (conTope && cupo.ok) lugares.soltar(thread.id); }
    thread = await threadFor(user);
    if (thread.needs_human) notifyOwner(user, thread, text);
  }
  await db.prepare("UPDATE support_messages SET read_at = datetime('now') WHERE thread_id = ? AND sender = 'equipo' AND read_at IS NULL").run(thread.id);
  res.json(publicThread(thread, await messagesOf(thread.id)));
});

// Avisarle a la persona cuando el equipo le conteste.
router.post("/support/push/subscribe", async (req, res) => {
  const user = await authUser(req, res);
  if (!user) return;
  const { endpoint, p256dh, auth } = req.body || {};
  if (!push.isValidEndpoint(endpoint) || !push.isValidRiderKeys(p256dh, auth)) {
    return res.status(400).json({ error: "Suscripción no válida" });
  }
  await push.saveSupportSubscription(user.type, user.id, endpoint, p256dh, auth);
  res.json({ ok: true });
});

// "Hablar con una persona".
router.post("/support/human", async (req, res) => {
  const user = await authUser(req, res);
  if (!user) return;
  const thread = await threadFor(user);
  if (thread.mode !== "humano") {
    await addMessage(thread.id, "asistente", "Listo. Escribe aquí lo que necesitas y una persona del equipo de MotoVecino te contesta en cuanto pueda.");
    await handOff(thread, "Pidió hablar con una persona");
  }
  res.json(publicThread(await threadFor(user), await messagesOf(thread.id)));
});

// Puntito rojo en el menú: respuestas del equipo sin leer.
router.post("/support/unread", async (req, res) => {
  const user = await authUser(req, res);
  if (!user) return;
  const r = await db.prepare(
    `SELECT COUNT(*) AS n FROM support_messages m JOIN support_threads t ON t.id = m.thread_id
     WHERE t.user_type = ? AND t.user_id = ? AND m.sender = 'equipo' AND m.read_at IS NULL`
  ).get(user.type, user.id);
  res.json({ unread: Number(r && r.n) || 0 });
});

// ---------- Admin: pestaña Soporte (solo el dueño, PIN de Tekax) ----------
function ownerOnly(req, res, next) {
  if (req.adminRole !== "tekax") return res.status(403).json({ error: "Esto solo lo puede ver el dueño." });
  next();
}

async function userOf(thread) {
  if (thread.user_type === "whatsapp") {
    const c = await whatsapp.contactInfo(thread.user_id);
    if (!c) return { id: thread.user_id, type: "whatsapp", name: "(contacto borrado)", phone: null, city: null };
    const a = c.account;
    return {
      id: c.id, type: "whatsapp", name: c.profile_name || (a && a.name) || "Sin nombre", phone: c.phone,
      city: a ? cityLabel(a.city) : null,
      account: a ? `Tiene cuenta: ${a.type} ${a.name || ""}`.trim() : "Sin cuenta en la app con este número",
    };
  }
  const u = thread.user_type === "chofer"
    ? await db.prepare("SELECT name, phone, city FROM drivers WHERE id = ?").get(thread.user_id)
    : await db.prepare("SELECT name, phone, city FROM riders WHERE id = ?").get(thread.user_id);
  return { id: thread.user_id, type: thread.user_type, name: u ? u.name : "(cuenta borrada)", phone: u ? u.phone : null, city: u ? u.city : null };
}

// Avisos al celular del dueño cuando alguien escribe en Ayuda.
router.post("/admin/support/push/subscribe", checkAdminPin, ownerOnly, async (req, res) => {
  const { endpoint, p256dh, auth } = req.body || {};
  if (!push.isValidEndpoint(endpoint) || !push.isValidRiderKeys(p256dh, auth)) {
    return res.status(400).json({ error: "Suscripción no válida" });
  }
  await push.saveSupportSubscription("admin", 0, endpoint, p256dh, auth);
  res.json({ ok: true });
});

router.post("/admin/support/list", checkAdminPin, ownerOnly, async (req, res) => {
  // Aparte: las preguntas de lugares nuevos (nuevosLugares.js) no se mezclan con Soporte.
  const [threads, nuevos] = await Promise.all([listThreads("<>"), listThreads("=")]);
  const waiting = (l) => l.filter((t) => t.waiting).length;
  res.json({ bot: bot.enabled(), waiting: waiting(threads), threads, lugares: { waiting: waiting(nuevos), threads: nuevos, porPersona: lugares.POR_PERSONA, porDia: lugares.ENTRE_TODOS } });
});

// op: "=" solo lugares nuevos; "<>" todo lo demás.
async function listThreads(op) {
  const rows = await db.prepare(
    `SELECT t.*, (SELECT COUNT(*) FROM support_messages m WHERE m.thread_id = t.id) AS total
     FROM support_threads t WHERE COALESCE(t.tema, '') ${op} 'lugar' ORDER BY t.needs_human DESC, t.updated_at DESC LIMIT 60`
  ).all();
  const out = [];
  for (const t of rows) {
    if (!Number(t.total)) continue;
    const last = await db.prepare("SELECT sender, text, created_at FROM support_messages WHERE thread_id = ? ORDER BY id DESC LIMIT 1").get(t.id);
    out.push({
      id: t.id, mode: t.mode, waiting: !!t.needs_human, reason: t.handoff_reason, lugar: t.lugar, updated_at: t.updated_at,
      user: await userOf(t), last: last ? { sender: last.sender, text: last.text.slice(0, 100), created_at: last.created_at } : null,
    });
  }
  return out;
}

async function adminThread(id, res) {
  const t = await db.prepare("SELECT * FROM support_threads WHERE id = ?").get(id);
  if (!t) { res.status(404).json({ error: "Conversación no encontrada" }); return null; }
  return t;
}
// Tarjeta del viaje (21-nov): si en la plática la persona escribió "viaje #974"
// (lo pone solo el botón "Quejas o sugerencias" al terminar el viaje), el
// panel enseña ese viaje. Solo si el teléfono que escribe ES el del pasajero
// de ese viaje; si no, solo se avisa, sin datos. Esto lo ve únicamente el
// dueño en el panel: el asistente no lo sabe ni se lo dice a nadie.
// Motivos de queja que ofrece la app del pasajero (mismo texto que pasajero.html).
const QUEJA_MOTIVOS = ["Llegó tarde", "Cobro", "Trato del chofer", "Manejo", "Olvidé algo", "Sugerencia", "Otro"];
const RIDE_STATUS = { buscando: "Buscando chofer", aceptado: "Chofer en camino", llegue: "Chofer llegó", en_curso: "En viaje", completado: "Completado", cancelado: "Cancelado" };
async function rideOf(t, user) {
  if (!["whatsapp", "pasajero"].includes(t.user_type) || !user || !user.phone) return null;
  // Solo mensajes de los últimos 3 días: la plática de WhatsApp es la misma
  // para siempre, y una queja vieja (#120, ya resuelta) no debe salir cuando
  // la persona escribe de otra cosa semanas después.
  const msgs = await db.prepare("SELECT text FROM support_messages WHERE thread_id = ? AND sender = 'usuario' AND created_at >= datetime('now', '-3 days') ORDER BY id DESC LIMIT 50").all(t.id);
  let id = null;
  let motivo = null;
  for (const m of msgs) {
    const hit = /viaje\s*#\s*(\d{1,9})/i.exec(m.text || "");
    if (hit) {
      id = Number(hit[1]);
      // Motivo que tocó el pasajero en la app (23-nov): solo de la lista, nada libre.
      const mot = /Motivo:\s*([^.\n]{1,40})/i.exec(m.text || "");
      if (mot && QUEJA_MOTIVOS.includes(mot[1].trim())) motivo = mot[1].trim();
      break;
    }
  }
  if (!id) return null;
  const r = await db.prepare("SELECT id, rider_name, rider_phone, status, driver_id, ride_type, service_kind, city, created_at, updated_at, arrived_at_ms, started_at_ms, completed_at, agreed_price, offer_price FROM rides WHERE id = ?").get(id);
  if (!r) return { id, found: false };
  if (String(r.rider_phone) !== String(user.phone)) return { id, found: true, mine: false };
  const d = r.driver_id ? await db.prepare("SELECT name, phone, numero_unidad, vehicle_color, grupo FROM drivers WHERE id = ?").get(r.driver_id) : null;
  const ms = (v) => (v == null || v === "" ? null : Number(v));
  return {
    id: r.id, found: true, mine: true, city: cityLabel(r.city), created_at: r.created_at,
    rider: r.rider_name, driver: d ? d.name : null, vehicle: r.ride_type === "taxi" ? "taxi" : "mototaxi",
    kind: r.service_kind, status: RIDE_STATUS[r.status] || r.status, motivo,
    // Datos para resolver la queja (23-nov). Solo los ve el dueño en el panel
    // (ruta con ownerOnly); el asistente no los recibe.
    driverPhone: d ? d.phone : null, numero: d ? d.numero_unidad || null : null,
    color: d ? d.vehicle_color || null : null, grupo: d ? d.grupo || null : null,
    arrivedMs: ms(r.arrived_at_ms), startedMs: ms(r.started_at_ms), completed_at: r.completed_at || null,
    // Sin columna propia: es la última actualización del viaje (aproximada).
    canceled_at: r.status === "cancelado" ? r.updated_at : null,
    // Cobrado solo si se completó; si no, lo que el pasajero ofreció (no se cobró).
    price: r.status === "completado" && r.agreed_price != null ? Number(r.agreed_price) : null,
    offered: r.offer_price != null ? Number(r.offer_price) : null,
  };
}
async function adminView(t) {
  const user = await userOf(t);
  return { id: t.id, mode: t.mode, waiting: !!t.needs_human, reason: t.handoff_reason, tema: t.tema, lugar: t.lugar, user, ride: await rideOf(t, user), messages: await messagesOf(t.id, 200) };
}

router.post("/admin/support/:id", checkAdminPin, ownerOnly, async (req, res) => {
  const t = await adminThread(req.params.id, res);
  if (!t) return;
  await db.prepare("UPDATE support_messages SET read_at = datetime('now') WHERE thread_id = ? AND sender = 'usuario' AND read_at IS NULL").run(t.id);
  res.json(await adminView(t));
});

// Foto/audio/video de WhatsApp: el servidor la trae de Twilio (pide la clave)
// y se la pasa al admin.
router.post("/admin/support/media/:mid", checkAdminPin, ownerOnly, async (req, res) => {
  if (!/^\d{1,9}$/.test(req.params.mid)) return res.status(404).json({ error: "No encontrado" });
  const m = await db.prepare("SELECT media_url, media_type FROM support_messages WHERE id = ?").get(req.params.mid);
  if (!m || !m.media_url) return res.status(404).json({ error: "No encontrado" });
  const r = await whatsapp.fetchMedia(m.media_url);
  if (!r) return res.status(502).json({ error: "No se pudo traer el archivo de WhatsApp" });
  res.set({ "Content-Type": m.media_type || r.type, "Cache-Control": "private, max-age=3600" }).send(r.buffer);
});

// Contestar como equipo: la conversación queda con el equipo (el asistente
// ya no se mete) hasta que se marque "Resuelto".
router.post("/admin/support/:id/reply", checkAdminPin, ownerOnly, async (req, res) => {
  const t = await adminThread(req.params.id, res);
  if (!t) return;
  const text = clean(req.body.text, 1000);
  if (!text) return res.status(400).json({ error: "Escribe la respuesta" });
  if (t.user_type === "whatsapp") {
    // Por WhatsApp: primero se manda; si WhatsApp no deja, no se guarda.
    const sent = await whatsapp.replyFromTeam(t.user_id, text);
    if (sent.error) return res.status(400).json({ error: sent.error });
    await addMessage(t.id, "equipo", text);
    await db.prepare("UPDATE support_threads SET mode = 'humano', needs_human = 0 WHERE id = ?").run(t.id);
    return res.json(await adminView(await adminThread(t.id, res)));
  }
  await addMessage(t.id, "equipo", text);
  await db.prepare("UPDATE support_threads SET mode = 'humano', needs_human = 0 WHERE id = ?").run(t.id);
  push.notifySupport(t.user_type, t.user_id, {
    kind: "ayuda", tag: "ayuda", url: t.user_type === "chofer" ? "/ayuda.html?como=chofer" : "/ayuda.html",
    title: "💬 MotoVecino te contestó", body: text.slice(0, 140),
  }).catch((e) => console.warn("[ayuda] aviso a la persona:", e.message));
  res.json(await adminView(await adminThread(t.id, res)));
});

// Resuelto: el asistente vuelve a contestar la próxima duda de esa persona.
router.post("/admin/support/:id/resolve", checkAdminPin, ownerOnly, async (req, res) => {
  const t = await adminThread(req.params.id, res);
  if (!t) return;
  await db.prepare("UPDATE support_threads SET mode = 'bot', needs_human = 0, handoff_reason = NULL WHERE id = ?").run(t.id);
  res.json(await adminView(await adminThread(t.id, res)));
});

// Pasarla a mano de Soporte a lugares nuevos, o al revés.
router.post("/admin/support/:id/tema", checkAdminPin, ownerOnly, async (req, res) => {
  const t = await adminThread(req.params.id, res);
  if (!t) return;
  await db.prepare("UPDATE support_threads SET tema = ?, tema_at = datetime('now') WHERE id = ?").run(req.body.tema === "lugar" ? "lugar" : "soporte", t.id);
  res.json(await adminView(await adminThread(t.id, res)));
});

// WhatsApp del 7972 (ver whatsappSupport.js): usa estas mismas piezas, así
// sus pláticas salen en la misma pestaña Soporte.
router.use(whatsapp.createRouter({ threadFor, messagesOf, addMessage, handOff, userContext, esperaLines }));

module.exports = router;
module.exports.userContext = userContext; // tools/test-asistente.js
