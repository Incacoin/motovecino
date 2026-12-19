// Monedas MotoVecino, parte 3 (nov-2026): canjear premios.
//  - 'viaje' (lo da MotoVecino, solo pasajeros, 18-dic-2026): "1 viaje sin la
//    cuota de $2". Queda 'listo' y se pega solo a su siguiente viaje en moto
//    (rides.sin_cuota = 1): el pasajero paga $2 menos y el chofer no le debe
//    la cuota de ese viaje a MotoVecino (fees.js). El chofer gana lo mismo.
//    Si ese viaje se cancela, el premio queda libre para el siguiente.
//  - 'cuota' (lo da MotoVecino, solo choferes): se aplica al instante como
//    saldo a favor (driver_credits). El saldo a favor ya se descuenta solo al
//    liquidar la cuota (register-trip-fees en routes/admin.js). Nunca sale efectivo.
//  - 'destacado' (MotoVecino, para negocios): el negocio sale primero en la
//    lista de su municipio `dias` días. Se aplica al instante.
//  - 'servicio' (MotoVecino, para negocios): algo que el equipo hace a mano
//    (p. ej. salir en nuestros Estados). Se descuenta al instante y le avisa al
//    dueño; en el admin queda "por atender" hasta que se marca hecho.
//  - 'aliado' (lo pone un negocio o taller): sale un código de 6 dígitos que
//    dura CODE_MIN minutos. Las monedas se descuentan hasta que el negocio lo
//    confirma en "Mi negocio". Si no se usa, vence y no se pierde nada.
// Cuidados:
//  - El saldo que se puede usar = saldo − códigos vivos (no se gasta dos veces).
//  - Tope por persona al mes (monthly_per_person) y cupo del mes (monthly_stock).
//  - Nivel mínimo (min_level) para premios especiales.
//  - Todo dentro de una transacción con la fila de la persona bloqueada (FOR UPDATE):
//    dos toques al mismo tiempo no canjean dos veces.
// Las monedas canjeadas se queman en la blockchain en el envío de la noche (puntosChain.js).
const crypto = require("node:crypto");
const { PUNTOS, levelOf, negociosOn, canjeAbierto, finInfo } = require("./puntos");
const { LOCAL_OFFSET } = require("./earnings");

const CODE_MIN = 15;
const MONTH = `date('now', '${LOCAL_OFFSET}', 'start of month')`;
const OWNER_TABLE = { rider: "riders", driver: "drivers", business: "businesses" };

// El nivel va por lo GANADO en total (canjear no te baja de nivel).
const levelIndex = (earned) => PUNTOS.LEVELS.findIndex((l) => l.name === levelOf(earned).level);

// Marca como vencidos los códigos viejos (de una persona, o de todos si no se dice).
async function expireOld(db, ownerType, ownerId) {
  if (ownerType) {
    await db
      .prepare("UPDATE puntos_canjes SET status = 'vencido' WHERE status = 'pendiente' AND owner_type = ? AND owner_id = ? AND expires_at < datetime('now')")
      .run(ownerType, ownerId);
  } else {
    await db.prepare("UPDATE puntos_canjes SET status = 'vencido' WHERE status = 'pendiente' AND expires_at < datetime('now')").run();
  }
}

// pre = { balance, earned } si ya se calcularon (summary()); así no se suman otra vez.
async function balances(db, ownerType, ownerId, pre) {
  if (pre && pre.balance != null && pre.earned != null) {
    const { reserved } = await db
      .prepare("SELECT COALESCE(SUM(cost), 0) AS reserved FROM puntos_canjes WHERE owner_type = ? AND owner_id = ? AND status = 'pendiente' AND expires_at >= datetime('now')")
      .get(ownerType, ownerId);
    return { balance: pre.balance, earned: pre.earned, reserved, available: pre.balance - reserved };
  }
  const r = await db
    .prepare(
      `SELECT COALESCE(SUM(amount), 0) AS balance, COALESCE(SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END), 0) AS earned,
         (SELECT COALESCE(SUM(cost), 0) FROM puntos_canjes WHERE owner_type = ? AND owner_id = ? AND status = 'pendiente' AND expires_at >= datetime('now')) AS reserved
       FROM puntos_movimientos WHERE owner_type = ? AND owner_id = ?`
    )
    .get(ownerType, ownerId, ownerType, ownerId);
  return { balance: r.balance, earned: r.earned, reserved: r.reserved, available: r.balance - r.reserved };
}

async function usedThisMonth(db, premioId, ownerType, ownerId) {
  const r = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM puntos_canjes WHERE premio_id = ? AND owner_type = ? AND owner_id = ?
       AND (status IN ('usado', 'listo') OR (status = 'pendiente' AND expires_at >= datetime('now')))
       AND date(created_at, '${LOCAL_OFFSET}') >= ${MONTH}`
    )
    .get(premioId, ownerType, ownerId);
  return r.n || 0;
}

async function stockUsedThisMonth(db, premioId) {
  const r = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM puntos_canjes WHERE premio_id = ?
       AND (status IN ('usado', 'listo') OR (status = 'pendiente' AND expires_at >= datetime('now')))
       AND date(created_at, '${LOCAL_OFFSET}') >= ${MONTH}`
    )
    .get(premioId);
  return r.n || 0;
}

async function ownerCity(db, ownerType, ownerId) {
  const r = await db.prepare(`SELECT city FROM ${OWNER_TABLE[ownerType]} WHERE id = ?`).get(ownerId);
  return r ? r.city : null;
}

// Premios que ve esta persona: los de su tipo y de su municipio (o de todos).
// El premio de un aliado vale SOLO en el municipio de su negocio (aunque el
// premio no diga municipio): un pasajero de Ticul no ve el taller de Tekax.
async function catalog(db, ownerType, ownerId, pre) {
  await expireOld(db, ownerType, ownerId);
  const city = await ownerCity(db, ownerType, ownerId);
  const bal = await balances(db, ownerType, ownerId, pre);
  const lvl = levelIndex(bal.earned);
  const rows = await db
    .prepare(
      `SELECT p.id, p.kind, p.title, p.detail, p.cost, p.min_level, p.monthly_per_person, p.monthly_stock, p.business_id, b.name AS business_name
       FROM puntos_premios p LEFT JOIN businesses b ON b.id = p.business_id
       WHERE p.active = 1 AND p.estado = 'aprobado' AND p.audience IN (?, ?) AND (COALESCE(p.city, b.city) IS NULL OR COALESCE(p.city, b.city) = ?)
         AND (p.business_id IS NULL OR (b.active = 1 AND b.status = 'aprobado'))
         AND (p.business_id IS NULL OR p.business_id <> ?)
       ORDER BY p.cost, p.id`
    )
    .all(ownerType, ownerType === "business" ? "business" : "all", city || "", ownerType === "business" ? ownerId : 0);
  const codes = await db
    .prepare(
      `SELECT c.id, c.premio_id AS premioId, c.code, c.cost, c.expires_at AS expiresAt, p.title, b.name AS business
       FROM puntos_canjes c JOIN puntos_premios p ON p.id = c.premio_id LEFT JOIN businesses b ON b.id = p.business_id
       WHERE c.owner_type = ? AND c.owner_id = ? AND c.status = 'pendiente' AND c.expires_at >= datetime('now') ORDER BY c.id DESC`
    )
    .all(ownerType, ownerId);
  const conCodigo = new Set(codes.map((c) => c.premioId));
  // Cuántas veces se usó cada premio este mes (por esta persona y en total), en una sola consulta.
  const usos = new Map();
  if (rows.length) {
    const ids = rows.map((p) => p.id);
    const u = await db
      .prepare(
        `SELECT premio_id, COUNT(*) AS total, SUM(CASE WHEN owner_type = ? AND owner_id = ? THEN 1 ELSE 0 END) AS mio
         FROM puntos_canjes WHERE premio_id IN (${ids.map(() => "?").join(", ")})
           AND (status IN ('usado', 'listo') OR (status = 'pendiente' AND expires_at >= datetime('now')))
           AND date(created_at, '${LOCAL_OFFSET}') >= ${MONTH}
         GROUP BY premio_id`
      )
      .all(ownerType, ownerId, ...ids);
    for (const x of u) usos.set(x.premio_id, { total: Number(x.total) || 0, mio: Number(x.mio) || 0 });
  }
  const out = [];
  for (const p of rows) {
    // Monedas de negocios apagadas (PUNTOS_NEGOCIOS): ni premios de aliados ni los de negocio.
    if (!negociosOn() && (p.business_id || ownerType === "business")) continue;
    const uso = usos.get(p.id) || { total: 0, mio: 0 };
    const used = uso.mio;
    const stockLeft = p.monthly_stock == null ? null : Math.max(0, p.monthly_stock - uso.total);
    const blocked = !canjeAbierto() ? "fin" : conCodigo.has(p.id) ? "codigo" : ownerType !== "business" && lvl < p.min_level ? "nivel" : used >= p.monthly_per_person ? "mes" : stockLeft === 0 ? "agotado" : bal.available < p.cost ? "monedas" : null;
    out.push({
      id: p.id, kind: p.kind, title: p.title, detail: p.detail, cost: p.cost,
      business: p.business_name || null,
      minLevel: p.min_level ? PUNTOS.LEVELS[p.min_level]?.name : null,
      blocked, faltan: blocked === "monedas" ? p.cost - bal.available : 0,
    });
  }
  return { ...bal, premios: out, codes, ...(ownerType === "rider" ? { viajesSinCuota: await viajesSinCuota(db, ownerId) } : {}) };
}

class CanjeError extends Error {
  constructor(msg, status = 400) { super(msg); this.status = status; }
}

async function newCode(db) {
  for (let i = 0; i < 20; i++) {
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
    if (!(await db.prepare("SELECT 1 AS x FROM puntos_canjes WHERE code = ? AND status = 'pendiente'").get(code))) return code;
  }
  throw new CanjeError("Intenta otra vez", 503);
}

// La persona toca "Canjear".
async function canjear(db, ownerType, ownerId, premioId) {
  if (!OWNER_TABLE[ownerType]) throw new CanjeError("Tipo de cuenta no válido");
  // Fin de la promoción (puntos.js): después del 30-abr-2027 ya no se canjea.
  if (!canjeAbierto()) throw new CanjeError(`El canje de monedas terminó el ${finInfo().canjeHasta}`, 409);
  await expireOld(db, ownerType, ownerId);
  return db.tx(async () => {
    // Bloquea a la persona mientras canjea (dos toques a la vez no pasan los dos).
    await db.prepare(`SELECT id FROM ${OWNER_TABLE[ownerType]} WHERE id = ? FOR UPDATE`).get(ownerId);
    // Candado también sobre el premio: dos personas no se llevan a la vez el último del cupo.
    const p = await db.prepare("SELECT * FROM puntos_premios WHERE id = ? AND active = 1 AND estado = 'aprobado' FOR UPDATE").get(Number(premioId) || 0);
    if (!p || !(p.audience === ownerType || (p.audience === "all" && ownerType !== "business"))) throw new CanjeError("Ese premio ya no está disponible", 404);
    if (!negociosOn() && (p.business_id || ownerType === "business")) throw new CanjeError("Ese premio ya no está disponible", 404);
    if (ownerType === "business" && p.business_id === ownerId) throw new CanjeError("Ese premio es de tu negocio", 409);
    const pBiz = p.business_id ? await db.prepare("SELECT city, active, status FROM businesses WHERE id = ?").get(p.business_id) : null;
    const pCity = p.city || (pBiz && pBiz.city) || null;
    if (pCity && pCity !== (await ownerCity(db, ownerType, ownerId))) throw new CanjeError("Ese premio no es de tu municipio", 404);
    if (p.business_id && !(pBiz && pBiz.active === 1 && pBiz.status === "aprobado")) throw new CanjeError("Ese negocio está en pausa", 409);
    const bal = await balances(db, ownerType, ownerId);
    if (ownerType !== "business" && levelIndex(bal.earned) < p.min_level) throw new CanjeError(`Este premio es desde nivel ${PUNTOS.LEVELS[p.min_level].name}`, 409);
    if (bal.available < p.cost) throw new CanjeError(`Te faltan ${p.cost - bal.available} monedas`, 409);
    if ((await usedThisMonth(db, p.id, ownerType, ownerId)) >= p.monthly_per_person) throw new CanjeError("Ya usaste este premio este mes", 409);
    if (p.monthly_stock != null && (await stockUsedThisMonth(db, p.id)) >= p.monthly_stock) throw new CanjeError("Se acabaron los de este mes", 409);

    if (p.kind === "viaje") {
      if (ownerType !== "rider") throw new CanjeError("Ese premio es para pasajeros", 409);
      const c = await db
        .prepare("INSERT INTO puntos_canjes (premio_id, owner_type, owner_id, cost, status) VALUES (?, ?, ?, ?, 'listo')")
        .run(p.id, ownerType, ownerId, p.cost);
      await db
        .prepare("INSERT INTO puntos_movimientos (owner_type, owner_id, kind, amount, canje_id) VALUES (?, ?, 'canje', ?, ?)")
        .run(ownerType, ownerId, -p.cost, c.lastInsertRowid);
      return { ok: true, kind: "viaje", title: p.title, listos: await viajesSinCuota(db, ownerId) };
    }

    if (p.kind === "cuota") {
      if (ownerType !== "driver" || !(p.credit_amount > 0)) throw new CanjeError("Ese premio es para choferes", 409);
      const c = await db
        .prepare("INSERT INTO puntos_canjes (premio_id, owner_type, owner_id, cost, status, used_at) VALUES (?, ?, ?, ?, 'usado', datetime('now'))")
        .run(p.id, ownerType, ownerId, p.cost);
      await db
        .prepare("INSERT INTO puntos_movimientos (owner_type, owner_id, kind, amount, canje_id) VALUES (?, ?, 'canje', ?, ?)")
        .run(ownerType, ownerId, -p.cost, c.lastInsertRowid);
      await db.prepare("INSERT INTO driver_credits (driver_id, amount, reason) VALUES (?, ?, ?)").run(ownerId, p.credit_amount, `Monedas: ${p.title}`);
      return { ok: true, kind: "cuota", title: p.title, credit: p.credit_amount };
    }

    if (p.kind === "destacado" || p.kind === "servicio") {
      if (ownerType !== "business") throw new CanjeError("Ese premio es para negocios", 409);
      const c = await db
        .prepare("INSERT INTO puntos_canjes (premio_id, owner_type, owner_id, cost, status, used_at) VALUES (?, ?, ?, ?, 'usado', datetime('now'))")
        .run(p.id, ownerType, ownerId, p.cost);
      await db
        .prepare("INSERT INTO puntos_movimientos (owner_type, owner_id, kind, amount, canje_id) VALUES (?, ?, 'canje', ?, ?)")
        .run(ownerType, ownerId, -p.cost, c.lastInsertRowid);
      if (p.kind === "destacado") {
        const dias = Math.max(1, Math.min(60, Number(p.dias) || 7));
        // Si ya estaba destacado, se suman los días al final.
        await db
          .prepare(
            `UPDATE businesses SET destacado_hasta = datetime(CASE WHEN destacado_hasta > datetime('now') THEN destacado_hasta ELSE datetime('now') END, '+${dias} days') WHERE id = ?`
          )
          .run(ownerId);
        const b = await db.prepare("SELECT destacado_hasta AS hasta FROM businesses WHERE id = ?").get(ownerId);
        return { ok: true, kind: "destacado", title: p.title, hasta: b.hasta };
      }
      return { ok: true, kind: "servicio", title: p.title, canjeId: Number(c.lastInsertRowid) };
    }

    const code = await newCode(db);
    const c = await db
      .prepare(`INSERT INTO puntos_canjes (premio_id, owner_type, owner_id, cost, code, expires_at) VALUES (?, ?, ?, ?, ?, datetime('now', '+${CODE_MIN} minutes'))`)
      .run(p.id, ownerType, ownerId, p.cost, code);
    const row = await db.prepare("SELECT expires_at AS expiresAt FROM puntos_canjes WHERE id = ?").get(c.lastInsertRowid);
    const biz = p.business_id ? await db.prepare("SELECT name FROM businesses WHERE id = ?").get(p.business_id) : null;
    return { ok: true, kind: "aliado", title: p.title, business: biz ? biz.name : null, code, expiresAt: row.expiresAt, minutes: CODE_MIN };
  });
}

// El negocio escribe el código en "Mi negocio". Solo vale para SUS premios.
// Regresa solo el nombre de pila de la persona (para confirmar que es ella), nunca su teléfono.
async function confirmar(db, businessId, code) {
  const clean = String(code || "").replace(/\D/g, "");
  if (clean.length !== 6) throw new CanjeError("El código tiene 6 números");
  await expireOld(db);
  return db.tx(async () => {
    const c = await db
      .prepare(
        `SELECT c.*, p.title FROM puntos_canjes c JOIN puntos_premios p ON p.id = c.premio_id
         WHERE c.code = ? AND c.status = 'pendiente' AND c.expires_at >= datetime('now') AND p.business_id = ? FOR UPDATE OF c`
      )
      .get(clean, businessId);
    if (!c) throw new CanjeError("Código no válido o ya vencido", 404);
    await db.prepare(`SELECT id FROM ${OWNER_TABLE[c.owner_type]} WHERE id = ? FOR UPDATE`).get(c.owner_id);
    const { balance } = await balances(db, c.owner_type, c.owner_id);
    if (balance < c.cost) throw new CanjeError("A esa persona ya no le alcanzan las monedas", 409);
    await db.prepare("UPDATE puntos_canjes SET status = 'usado', used_at = datetime('now') WHERE id = ?").run(c.id);
    await db
      .prepare("INSERT INTO puntos_movimientos (owner_type, owner_id, kind, amount, canje_id) VALUES (?, ?, 'canje', ?, ?)")
      .run(c.owner_type, c.owner_id, -c.cost, c.id);
    const who = await db.prepare(`SELECT name FROM ${OWNER_TABLE[c.owner_type]} WHERE id = ?`).get(c.owner_id);
    const name = c.owner_type === "business" ? String(who?.name || "").trim() : String(who?.name || "").trim().split(/\s+/)[0];
    return { ok: true, title: c.title, name: name || "Cliente" };
  });
}

// Para "Mi negocio": sus premios (propuestos, aprobados y rechazados) y los
// canjes que ha confirmado este mes.
async function businessSummary(db, businessId) {
  const premios = await db
    .prepare(
      `SELECT id, title, detail, cost, active, estado, audience, monthly_stock AS "monthlyStock", valor_pesos AS "valorPesos", motivo_rechazo AS "motivo", pausado_por AS "pausadoPor"
       FROM puntos_premios WHERE business_id = ? ORDER BY CASE estado WHEN 'aprobado' THEN 0 WHEN 'propuesto' THEN 1 ELSE 2 END, id DESC LIMIT 20`
    )
    .all(businessId);
  const { mes } = await db
    .prepare(
      `SELECT COUNT(*) AS mes FROM puntos_canjes c JOIN puntos_premios p ON p.id = c.premio_id
       WHERE p.business_id = ? AND c.status = 'usado' AND date(c.used_at, '${LOCAL_OFFSET}') >= ${MONTH}`
    )
    .get(businessId);
  return { premios, canjesMes: mes, maxPremios: MAX_PREMIOS_NEGOCIO };
}

// El negocio propone su premio. Queda "propuesto" (no lo ve nadie) hasta que el
// dueño de MotoVecino lo aprueba y le pone cuántas monedas cuesta.
const MAX_PREMIOS_NEGOCIO = 3; // aprobados + propuestos, por negocio
const cleanTxt = (v, n) => String(v ?? "").replace(/[<>]/g, "").replace(/\s+/g, " ").trim().slice(0, n);
async function proponer(db, business, body) {
  if (business.status !== "aprobado") throw new CanjeError("Tu negocio todavía está en revisión", 409);
  const b = body || {};
  const title = cleanTxt(b.title, 60);
  if (title.length < 3) throw new CanjeError("Escribe qué premio vas a dar");
  const detail = cleanTxt(b.detail, 160) || null;
  const audience = ["rider", "driver", "all", "business"].includes(b.audience) ? b.audience : "all";
  const valor = Math.round(Number(b.valorPesos));
  if (!Number.isFinite(valor) || valor < 1 || valor > 5000) throw new CanjeError("Escribe cuánto vale más o menos en pesos");
  let stock = null;
  if (b.monthlyStock !== "" && b.monthlyStock != null) {
    stock = Math.round(Number(b.monthlyStock));
    if (!Number.isFinite(stock) || stock < 1 || stock > 1000) throw new CanjeError("¿Cuántos puedes dar al mes? Escribe un número o déjalo vacío");
  }
  return db.tx(async () => {
    // Candado sobre el negocio: dos toques a la vez no pasan del tope.
    await db.prepare("SELECT id FROM businesses WHERE id = ? FOR UPDATE").get(business.id);
    const { n } = await db
      .prepare("SELECT COUNT(*) AS n FROM puntos_premios WHERE business_id = ? AND estado IN ('propuesto', 'aprobado')")
      .get(business.id);
    if (Number(n) >= MAX_PREMIOS_NEGOCIO) {
      throw new CanjeError(`Puedes tener hasta ${MAX_PREMIOS_NEGOCIO} premios. Para cambiar uno, escríbenos al 997 973 9422.`, 409);
    }
    const r = await db
      .prepare(
        `INSERT INTO puntos_premios (kind, audience, title, detail, cost, business_id, city, monthly_per_person, monthly_stock, active, estado, valor_pesos)
         VALUES ('aliado', ?, ?, ?, 0, ?, ?, 1, ?, 0, 'propuesto', ?)`
      )
      .run(audience, title, detail, business.id, null, stock, valor); // city NULL: vale el municipio del negocio
    return { ok: true, id: Number(r.lastInsertRowid), title };
  });
}

// El negocio pausa o vuelve a prender un premio que ya está aprobado
// Uno propuesto (sin revisar) o rechazado se quita: nunca tuvo canjes.
async function pausar(db, business, premioId, active) {
  const p = await db
    .prepare("SELECT id, estado, pausado_por FROM puntos_premios WHERE id = ? AND business_id = ?")
    .get(Number(premioId) || 0, business.id);
  if (!p) throw new CanjeError("No encontrado", 404);
  if (p.estado === "propuesto" || p.estado === "rechazado") {
    const r = await db.prepare("DELETE FROM puntos_premios WHERE id = ? AND business_id = ? AND estado IN ('propuesto', 'rechazado') AND active = 0").run(p.id, business.id);
    // Si justo lo aprobaron en ese momento, no se borró: que el negocio lo sepa.
    if (!r.changes) throw new CanjeError("Ese premio ya cambió. Abre otra vez esta pantalla.", 409);
    return { ok: true, retirado: true };
  }
  if (p.estado !== "aprobado") throw new CanjeError("Ese premio no está aprobado", 409);
  if (active && p.pausado_por === "dueno") {
    throw new CanjeError("MotoVecino pausó este premio. Escríbenos al 997 973 9422 para volver a prenderlo.", 409);
  }
  // Candado: si MotoVecino lo pausa en este mismo momento, el negocio no lo prende.
  const r = await db
    .prepare(`UPDATE puntos_premios SET active = ?, pausado_por = ? WHERE id = ? AND estado = 'aprobado' ${active ? "AND COALESCE(pausado_por, '') <> 'dueno'" : ""}`)
    .run(active ? 1 : 0, active ? null : "negocio", p.id);
  if (!r.changes) throw new CanjeError("Ese premio ya cambió. Abre otra vez esta pantalla.", 409);
  return { ok: true, active: !!active };
}

// "Apareces primero": qué negocios de este municipio tienen premio que un
// PASAJERO puede canjear hoy (la lista de negocios es de pasajeros): activo,
// aprobado, para pasajeros o todos, de un negocio de ese municipio y sin agotar
// el cupo del mes. Con businessId, solo ese negocio (pantalla del negocio).
// Regresa Map businessId -> { title, cost } (el más barato).
async function aliadosDe(db, city, businessId) {
  const rows = await db
    .prepare(
      `SELECT p.business_id, p.title, p.cost FROM puntos_premios p JOIN businesses b ON b.id = p.business_id
       WHERE p.kind = 'aliado' AND p.active = 1 AND p.estado = 'aprobado' AND p.audience IN ('rider', 'all')
         AND COALESCE(p.city, b.city) = ? ${businessId ? "AND p.business_id = ?" : ""}
         AND (p.monthly_stock IS NULL OR p.monthly_stock > (SELECT COUNT(*) FROM puntos_canjes c WHERE c.premio_id = p.id
           AND (c.status = 'usado' OR (c.status = 'pendiente' AND c.expires_at >= datetime('now')))
           AND date(c.created_at, '${LOCAL_OFFSET}') >= ${MONTH}))
       ORDER BY p.cost, p.id`
    )
    .all(...(businessId ? [city || "", businessId] : [city || ""]));
  const out = new Map();
  for (const r of rows) if (!out.has(r.business_id)) out.set(r.business_id, { title: r.title, cost: r.cost });
  return out;
}

// Los premios de MotoVecino (18-dic-2026, decisión del dueño):
//  - chofer: 500 monedas = $20 de saldo a favor.
//  - pasajero: 100 monedas = 1 viaje sin la cuota de $2 (hasta 4 al mes).
// Se crean al arrancar si no existen.
async function seedPremios(db) {
  await db
    .prepare(
      `INSERT INTO puntos_premios (kind, audience, title, detail, cost, credit_amount, monthly_per_person)
       SELECT 'cuota', 'driver', '$20 de saldo a favor', 'Se descuenta solo de lo que entregas a MotoVecino por tus viajes.', 500, 20, 2
       WHERE NOT EXISTS (SELECT 1 FROM puntos_premios WHERE kind = 'cuota')`
    )
    .run();
  // Nombre viejo (nov-2026) → el de ahora. Mismo premio: 500 monedas = $20.
  await db
    .prepare(
      `UPDATE puntos_premios SET title = '$20 de saldo a favor', detail = 'Se descuenta solo de lo que entregas a MotoVecino por tus viajes.'
       WHERE kind = 'cuota' AND title = '10 viajes sin cuota'`
    )
    .run();
  await db
    .prepare(
      `INSERT INTO puntos_premios (kind, audience, title, detail, cost, monthly_per_person)
       SELECT 'viaje', 'rider', '1 viaje sin la cuota de $2', 'Se aplica solo en tu siguiente viaje en mototaxi: pagas $2 menos.', 100, 4
       WHERE NOT EXISTS (SELECT 1 FROM puntos_premios WHERE kind = 'viaje')`
    )
    .run();
  // Para negocios (12-nov-2026): visibilidad que da MotoVecino (no cuesta dinero).
  await db
    .prepare(
      `INSERT INTO puntos_premios (kind, audience, title, detail, cost, dias, monthly_per_person)
       SELECT 'destacado', 'business', 'Destacado una semana', 'Tu negocio sale hasta arriba en la lista de tu municipio por 7 días.', 200, 7, 2
       WHERE NOT EXISTS (SELECT 1 FROM puntos_premios WHERE kind = 'destacado')`
    )
    .run();
  await db
    .prepare(
      `INSERT INTO puntos_premios (kind, audience, title, detail, cost, monthly_per_person)
       SELECT 'servicio', 'business', 'Sale en los Estados de MotoVecino', 'Publicamos tu negocio en nuestros Estados de WhatsApp. Te escribimos para pedirte la foto.', 300, 1
       WHERE NOT EXISTS (SELECT 1 FROM puntos_premios WHERE kind = 'servicio')`
    )
    .run();
}

// --- "1 viaje sin la cuota de $2" (kind 'viaje') ---
// Premios 'listo' del pasajero que todavía no están pegados a un viaje vivo
// (sin viaje, o su viaje se canceló).
const LIBRE_SQL = `FROM puntos_canjes c JOIN puntos_premios p ON p.id = c.premio_id LEFT JOIN rides r ON r.id = c.ride_id
  WHERE c.owner_type = 'rider' AND c.owner_id = ? AND c.status = 'listo' AND p.kind = 'viaje' AND (c.ride_id IS NULL OR r.status = 'cancelado')`;
async function viajesSinCuota(db, riderId) {
  const r = await db.prepare(`SELECT COUNT(*) AS n ${LIBRE_SQL}`).get(riderId);
  return Number(r && r.n) || 0;
}
// Al pedir un viaje en moto: si el pasajero tiene uno, se pega a este viaje.
// Regresa true si este viaje va sin cuota. Nunca debe tumbar el pedido.
async function aplicarViajeSinCuota(db, riderId, rideId) {
  if (!riderId || !rideId) return false;
  return db.tx(async () => {
    await db.prepare("SELECT id FROM riders WHERE id = ? FOR UPDATE").get(riderId);
    const c = await db.prepare(`SELECT c.id ${LIBRE_SQL} ORDER BY c.id LIMIT 1`).get(riderId);
    if (!c) return false;
    await db.prepare("UPDATE puntos_canjes SET ride_id = ? WHERE id = ?").run(rideId, c.id);
    await db.prepare("UPDATE rides SET sin_cuota = 1 WHERE id = ?").run(rideId);
    return true;
  });
}
// Al terminar el viaje: el premio queda 'usado'. Si por algo ya no estaba
// pegado a este viaje, el viaje vuelve a pagar cuota normal (nunca gratis sin premio).
async function usarViajeSinCuota(db, rideId) {
  const u = await db
    .prepare("UPDATE puntos_canjes SET status = 'usado', used_at = datetime('now') WHERE ride_id = ? AND status = 'listo'")
    .run(rideId);
  if (!u.changes) await db.prepare("UPDATE rides SET sin_cuota = 0 WHERE id = ? AND sin_cuota = 1").run(rideId);
  return u.changes > 0;
}

module.exports = { viajesSinCuota, aplicarViajeSinCuota, usarViajeSinCuota, catalog, canjear, confirmar, businessSummary, proponer, pausar, aliadosDe, seedPremios, CanjeError, CODE_MIN, MAX_PREMIOS_NEGOCIO };
