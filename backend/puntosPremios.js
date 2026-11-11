// Monedas MotoVecino, parte 3 (nov-2026): canjear premios.
//  - 'cuota' (lo da MotoVecino, solo choferes): se aplica al instante como
//    saldo a favor (driver_credits). El saldo a favor ya se descuenta solo al
//    liquidar la cuota (register-trip-fees en routes/admin.js). Nunca sale efectivo.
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
const { PUNTOS, levelOf } = require("./puntos");
const { LOCAL_OFFSET } = require("./earnings");

const CODE_MIN = 15;
const MONTH = `date('now', '${LOCAL_OFFSET}', 'start of month')`;
const OWNER_TABLE = { rider: "riders", driver: "drivers" };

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
       AND (status = 'usado' OR (status = 'pendiente' AND expires_at >= datetime('now')))
       AND date(created_at, '${LOCAL_OFFSET}') >= ${MONTH}`
    )
    .get(premioId, ownerType, ownerId);
  return r.n || 0;
}

async function stockUsedThisMonth(db, premioId) {
  const r = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM puntos_canjes WHERE premio_id = ?
       AND (status = 'usado' OR (status = 'pendiente' AND expires_at >= datetime('now')))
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
async function catalog(db, ownerType, ownerId, pre) {
  await expireOld(db, ownerType, ownerId);
  const city = await ownerCity(db, ownerType, ownerId);
  const bal = await balances(db, ownerType, ownerId, pre);
  const lvl = levelIndex(bal.earned);
  const rows = await db
    .prepare(
      `SELECT p.id, p.kind, p.title, p.detail, p.cost, p.min_level, p.monthly_per_person, p.monthly_stock, b.name AS business_name
       FROM puntos_premios p LEFT JOIN businesses b ON b.id = p.business_id
       WHERE p.active = 1 AND p.audience IN (?, 'all') AND (p.city IS NULL OR p.city = ?)
         AND (p.business_id IS NULL OR b.active = 1)
       ORDER BY p.cost, p.id`
    )
    .all(ownerType, city || "");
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
           AND (status = 'usado' OR (status = 'pendiente' AND expires_at >= datetime('now')))
           AND date(created_at, '${LOCAL_OFFSET}') >= ${MONTH}
         GROUP BY premio_id`
      )
      .all(ownerType, ownerId, ...ids);
    for (const x of u) usos.set(x.premio_id, { total: Number(x.total) || 0, mio: Number(x.mio) || 0 });
  }
  const out = [];
  for (const p of rows) {
    const uso = usos.get(p.id) || { total: 0, mio: 0 };
    const used = uso.mio;
    const stockLeft = p.monthly_stock == null ? null : Math.max(0, p.monthly_stock - uso.total);
    const blocked = conCodigo.has(p.id) ? "codigo" : lvl < p.min_level ? "nivel" : used >= p.monthly_per_person ? "mes" : stockLeft === 0 ? "agotado" : bal.available < p.cost ? "monedas" : null;
    out.push({
      id: p.id, kind: p.kind, title: p.title, detail: p.detail, cost: p.cost,
      business: p.business_name || null,
      minLevel: p.min_level ? PUNTOS.LEVELS[p.min_level]?.name : null,
      blocked, faltan: blocked === "monedas" ? p.cost - bal.available : 0,
    });
  }
  return { ...bal, premios: out, codes };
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
  await expireOld(db, ownerType, ownerId);
  return db.tx(async () => {
    // Bloquea a la persona mientras canjea (dos toques a la vez no pasan los dos).
    await db.prepare(`SELECT id FROM ${OWNER_TABLE[ownerType]} WHERE id = ? FOR UPDATE`).get(ownerId);
    // Candado también sobre el premio: dos personas no se llevan a la vez el último del cupo.
    const p = await db.prepare("SELECT * FROM puntos_premios WHERE id = ? AND active = 1 FOR UPDATE").get(Number(premioId) || 0);
    if (!p || !(p.audience === ownerType || p.audience === "all")) throw new CanjeError("Ese premio ya no está disponible", 404);
    if (p.city && p.city !== (await ownerCity(db, ownerType, ownerId))) throw new CanjeError("Ese premio no es de tu municipio", 404);
    if (p.business_id && !(await db.prepare("SELECT 1 AS x FROM businesses WHERE id = ? AND active = 1").get(p.business_id))) {
      throw new CanjeError("Ese negocio está en pausa", 409);
    }
    const bal = await balances(db, ownerType, ownerId);
    if (levelIndex(bal.earned) < p.min_level) throw new CanjeError(`Este premio es desde nivel ${PUNTOS.LEVELS[p.min_level].name}`, 409);
    if (bal.available < p.cost) throw new CanjeError(`Te faltan ${p.cost - bal.available} monedas`, 409);
    if ((await usedThisMonth(db, p.id, ownerType, ownerId)) >= p.monthly_per_person) throw new CanjeError("Ya usaste este premio este mes", 409);
    if (p.monthly_stock != null && (await stockUsedThisMonth(db, p.id)) >= p.monthly_stock) throw new CanjeError("Se acabaron los de este mes", 409);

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
    return { ok: true, title: c.title, name: String(who?.name || "").trim().split(/\s+/)[0] || "Cliente" };
  });
}

// Para "Mi negocio": sus premios activos y los canjes que ha confirmado.
async function businessSummary(db, businessId) {
  const premios = await db
    .prepare("SELECT id, title, cost, active FROM puntos_premios WHERE business_id = ? ORDER BY id")
    .all(businessId);
  const { mes } = await db
    .prepare(
      `SELECT COUNT(*) AS mes FROM puntos_canjes c JOIN puntos_premios p ON p.id = c.premio_id
       WHERE p.business_id = ? AND c.status = 'usado' AND date(c.used_at, '${LOCAL_OFFSET}') >= ${MONTH}`
    )
    .get(businessId);
  return { premios, canjesMes: mes };
}

// El premio de MotoVecino para choferes: 300 monedas = 10 viajes sin cuota
// ($20 de saldo a favor). Se crea al arrancar si no existe.
async function seedPremios(db) {
  await db
    .prepare(
      `INSERT INTO puntos_premios (kind, audience, title, detail, cost, credit_amount, monthly_per_person)
       SELECT 'cuota', 'driver', '10 viajes sin cuota', 'Tus siguientes 10 viajes no pagan la cuota de $2 (en taxi: $20 menos de comisión).', 300, 20, 2
       WHERE NOT EXISTS (SELECT 1 FROM puntos_premios WHERE kind = 'cuota')`
    )
    .run();
}

module.exports = { catalog, canjear, confirmar, businessSummary, seedPremios, CanjeError, CODE_MIN };
