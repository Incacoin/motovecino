// Monedas MotoVecino, parte 2 (nov-2026): las monedas ganadas (puntos.js) se
// anotan en la blockchain, en el contrato chain/MonedaMotoVecino.sol.
//
// Cómo funciona:
//  - Cada persona tiene su dirección (su "billetera"), que sale de una llave
//    PÚBLICA maestra (PUNTOS_XPUB): pasajeros en la rama 0, choferes en la 1, negocios en la 2.
//    Como las monedas no se pueden pasar de una persona a otra, nadie necesita
//    la llave secreta de esas billeteras; el servidor NO guarda llaves de la gente.
//  - Una vez al día (o cuando el dueño lo pide en el admin) se juntan las
//    monedas que faltan por anotar y se mandan en UN solo envío (lote). Así se
//    gasta poco gas.
//  - Cada lote lleva un id único. Si algo falla a medias, se reintenta con el
//    mismo id: el contrato no paga dos veces el mismo lote.
//  - Si la blockchain no responde, las monedas siguen funcionando en la app
//    (viven en la base); se anotan en el siguiente intento.
//
// Variables (en Render, nunca en el código):
//   PUNTOS_CHAIN=1          interruptor de esta parte
//   PUNTOS_RPC_URL          nodo de la red (BSC Testnet: https://data-seed-prebsc-1-s1.bnbchain.org:8545)
//   PUNTOS_CHAIN_ID         número de la red (BSC Testnet = 97). Así no se queda preguntando si la red está caída.
//   PUNTOS_CONTRACT         dirección del contrato ya publicado
//   PUNTOS_MINTER_KEY       llave secreta de la cuenta de MotoVecino que anota (paga el gas)
//   PUNTOS_XPUB             llave pública maestra para las billeteras de la gente
//   PUNTOS_EXPLORER         opcional, p. ej. https://testnet.bscscan.com (botón "Ver en blockchain")
//   PUNTOS_CHAIN_NAME       opcional, p. ej. "BSC Testnet"
const crypto = require("node:crypto");
const { ethers } = require("ethers");
const { abi } = require("./chain/MonedaMotoVecino.json");
const { LOCAL_OFFSET, LOCAL_TODAY } = require("./earnings");

const MAX_PERSONAS_POR_LOTE = 200;
const HORA_LOTE = 3; // 3 a.m. hora de Yucatán

const env = (k) => (process.env[k] || "").trim();

// Red real (BSC = 56, Polygon = 137): dinero de verdad. Solo con permiso
// explícito, después de hablar con el abogado.
const REDES_REALES = new Set([1, 56, 137]);

function chainOn() {
  if (REDES_REALES.has(Number(env("PUNTOS_CHAIN_ID"))) && env("PUNTOS_RED_REAL") !== "si") return false;
  return env("PUNTOS_CHAIN") === "1" && !!env("PUNTOS_RPC_URL") && Number(env("PUNTOS_CHAIN_ID")) > 0 && ethers.isAddress(env("PUNTOS_CONTRACT")) &&
    !!env("PUNTOS_MINTER_KEY") && !!env("PUNTOS_XPUB");
}

let cached = null; // { key, provider, minter, contract, root }
function chain() {
  const key = [env("PUNTOS_RPC_URL"), env("PUNTOS_CHAIN_ID"), env("PUNTOS_CONTRACT"), env("PUNTOS_MINTER_KEY"), env("PUNTOS_XPUB")].join("|");
  if (cached && cached.key === key) return cached;
  const provider = new ethers.JsonRpcProvider(env("PUNTOS_RPC_URL"), Number(env("PUNTOS_CHAIN_ID")), { staticNetwork: true, cacheTimeout: -1 });
  // cacheTimeout -1: sin esto ethers guarda 250 ms el "número de turno" (nonce) y
  // dos envíos seguidos (lote de ganadas + lote de canjeadas) chocaban.
  const minter = new ethers.Wallet(env("PUNTOS_MINTER_KEY"), provider);
  const root = ethers.HDNodeWallet.fromExtendedKey(env("PUNTOS_XPUB"));
  if (root.privateKey) throw new Error("PUNTOS_XPUB debe ser la llave PÚBLICA (xpub), no la secreta");
  cached = { key, provider, minter, root, contract: new ethers.Contract(env("PUNTOS_CONTRACT"), abi, minter), addrs: new Map() };
  return cached;
}

// Dirección de la billetera de una persona. Siempre sale la misma.
function walletAddress(ownerType, ownerId) {
  const c = chain();
  const k = ownerType + ":" + ownerId;
  let a = c.addrs.get(k);
  if (!a) {
    const branch = ownerType === "driver" ? 1 : ownerType === "business" ? 2 : 0; // negocio: rama 2
    a = c.root.deriveChild(branch).deriveChild(Number(ownerId)).address;
    if (c.addrs.size > 50000) c.addrs.clear();
    c.addrs.set(k, a);
  }
  return a;
}

// Lo que se ve en "Mis monedas": su billetera y cuántas ya están anotadas.
// No pregunta a la blockchain (así abrir la pantalla no alenta nada): lo
// anotado sale de los lotes que ya quedaron confirmados.
async function walletInfo(db, ownerType, ownerId) {
  if (!chainOn()) return null;
  const address = walletAddress(ownerType, ownerId);
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(p.amount), 0) AS onchain FROM puntos_movimientos p
       JOIN puntos_lotes l ON l.lote_id = p.onchain_batch AND l.status = 'ok'
       WHERE p.owner_type = ? AND p.owner_id = ?`
    )
    .get(ownerType, ownerId);
  const explorer = env("PUNTOS_EXPLORER").replace(/\/+$/, "");
  return {
    address,
    network: env("PUNTOS_CHAIN_NAME") || "Blockchain",
    onchain: row.onchain,
    explorerUrl: /^https:\/\//.test(explorer) ? `${explorer}/token/${env("PUNTOS_CONTRACT")}?a=${address}` : null,
  };
}

async function sendLote(db, loteId) {
  const rows = await db
    .prepare(
      `SELECT owner_type, owner_id, SUM(amount) AS total FROM puntos_movimientos
       WHERE onchain_batch = ? GROUP BY owner_type, owner_id ORDER BY owner_type, owner_id`
    )
    .all(loteId);
  // Lote "mint" = monedas ganadas; lote "burn" = monedas canjeadas por premios.
  const lote = await db.prepare("SELECT kind FROM puntos_lotes WHERE lote_id = ?").get(loteId);
  const kind = lote && lote.kind === "burn" ? "burn" : "mint";
  const burn = kind === "burn";
  const personas = rows
    .map((r) => ({ ...r, total: burn ? -r.total : r.total }))
    .filter((r) => r.total > 0);
  const total = personas.reduce((s, r) => s + r.total, 0);
  await db.prepare("UPDATE puntos_lotes SET personas = ?, total = ? WHERE lote_id = ?").run(personas.length, total, loteId);
  if (!personas.length) {
    await db.prepare("UPDATE puntos_lotes SET status = 'ok', done_at = datetime('now') WHERE lote_id = ?").run(loteId);
    return { loteId, kind, status: "ok", personas: 0, total: 0 };
  }
  const { contract, provider } = chain();
  try {
    // ¿Ya se había anotado (el envío pasó pero no supimos la respuesta)?
    if (await contract.loteHecho(loteId)) {
      await db.prepare("UPDATE puntos_lotes SET status = 'ok', error = NULL, done_at = datetime('now') WHERE lote_id = ?").run(loteId);
      return { loteId, kind, status: "ok", personas: personas.length, total, yaEstaba: true };
    }
    // ¿Hay un envío anterior de este lote que todavía no sale (red lenta)? Entonces
    // se espera; NO se manda otro (sería gas tirado y se atoraría).
    const prev = await db.prepare("SELECT tx_hash FROM puntos_lotes WHERE lote_id = ?").get(loteId);
    if (prev && prev.tx_hash) {
      const rc0 = await provider.getTransactionReceipt(prev.tx_hash);
      if (rc0 && rc0.status === 1) {
        await db.prepare("UPDATE puntos_lotes SET status = 'ok', error = NULL, done_at = datetime('now') WHERE lote_id = ?").run(loteId);
        return { loteId, kind, status: "ok", personas: personas.length, total, tx: prev.tx_hash };
      }
      if (!rc0 && (await provider.getTransaction(prev.tx_hash))) {
        await db.prepare("UPDATE puntos_lotes SET status = 'reintentar', error = 'esperando a la red' WHERE lote_id = ?").run(loteId);
        return { loteId, kind, status: "reintentar", error: "esperando a la red" };
      }
    }
    const addrs = personas.map((r) => walletAddress(r.owner_type, r.owner_id));
    const amts = personas.map((r) => BigInt(r.total));
    const tx = burn ? await contract.quemarLote(loteId, addrs, amts) : await contract.anotarLote(loteId, addrs, amts);
    await db.prepare("UPDATE puntos_lotes SET tx_hash = ?, intentos = intentos + 1 WHERE lote_id = ?").run(tx.hash, loteId);
    const rc = await tx.wait(1, 180_000);
    if (!rc || rc.status !== 1) throw new Error("la blockchain rechazó el envío");
    await db.prepare("UPDATE puntos_lotes SET status = 'ok', error = NULL, done_at = datetime('now') WHERE lote_id = ?").run(loteId);
    return { loteId, kind, status: "ok", personas: personas.length, total, tx: tx.hash };
  } catch (e) {
    const msg = String(e.shortMessage || e.message || e).slice(0, 300);
    await db.prepare("UPDATE puntos_lotes SET status = 'reintentar', error = ? WHERE lote_id = ?").run(msg, loteId);
    console.error("[puntos-chain] lote", loteId.slice(0, 10), msg);
    return { loteId, kind, status: "reintentar", error: msg };
  }
}

let running = false;

// Reintenta los lotes pendientes y, si nuevos = true, arma lotes con lo que
// falta por anotar. Regresa la lista de lo que pasó.
async function runLote(db, { nuevos = true } = {}) {
  if (!chainOn()) return { skipped: "apagado" };
  if (running) return { skipped: "ocupado" };
  running = true;
  const results = [];
  try {
    const pend = await db.prepare("SELECT lote_id FROM puntos_lotes WHERE status IN ('enviando', 'reintentar') ORDER BY id").all();
    for (const l of pend) results.push(await sendLote(db, l.lote_id));
    // Si un lote de GANADAS sigue fallando, no se arma nada encima. Si solo falla
    // uno de CANJEADAS, las ganadas sí se siguen anotando (así esa quema se
    // arregla sola en el siguiente intento, en vez de trabar todo).
    const falla = new Set(results.filter((r) => r.status !== "ok").map((r) => r.kind));
    if (!nuevos || falla.has("mint")) return { results };
    // Primero lo ganado y DESPUÉS lo canjeado: así nadie queda en negativo en
    // la blockchain (sus monedas ya están anotadas antes de quemarlas).
    for (const kind of falla.has("burn") ? ["mint"] : ["mint", "burn"]) {
      // Solo se quema a quien ya tiene TODAS sus ganadas confirmadas en la
      // blockchain: así nunca se pide quemar más de lo que tiene allá.
      const sign = kind === "mint" ? "amount > 0"
        : `amount < 0 AND NOT EXISTS (
             SELECT 1 FROM puntos_movimientos g LEFT JOIN puntos_lotes gl ON gl.lote_id = g.onchain_batch
             WHERE g.owner_type = puntos_movimientos.owner_type AND g.owner_id = puntos_movimientos.owner_id
               AND g.amount > 0 AND (g.onchain_batch IS NULL OR gl.status IS DISTINCT FROM 'ok'))`;
      for (let vuelta = 0; vuelta < 20; vuelta++) {
        const owners = await db
          .prepare(
            `SELECT owner_type, owner_id FROM puntos_movimientos
             WHERE onchain_batch IS NULL AND ${sign}
             GROUP BY owner_type, owner_id ORDER BY MIN(id) LIMIT ?`
          )
          .all(MAX_PERSONAS_POR_LOTE);
        if (!owners.length) break;
        const loteId = "0x" + crypto.randomBytes(32).toString("hex");
        await db.tx(async () => {
          await db.prepare("INSERT INTO puntos_lotes (lote_id, kind) VALUES (?, ?)").run(loteId, kind);
          for (const o of owners) {
            await db
              .prepare(`UPDATE puntos_movimientos SET onchain_batch = ? WHERE onchain_batch IS NULL AND ${sign} AND owner_type = ? AND owner_id = ?`)
              .run(loteId, o.owner_type, o.owner_id);
          }
        });
        const r = await sendLote(db, loteId);
        results.push(r);
        if (r.status !== "ok") return { results };
      }
    }
    return { results };
  } finally {
    running = false;
  }
}

function yucatanHour() {
  return Number(new Date().toLocaleString("en-US", { timeZone: "America/Merida", hour: "numeric", hour12: false })) % 24;
}

// Cada hora: reintenta lo pendiente; a partir de las 3 a.m. arma el lote del día
// (si hoy después de las 3 a.m. todavía no hay uno: un "Anotar ahora" de la
// madrugada no cancela el de las 3).
async function tick(db) {
  if (!chainOn()) return;
  try {
    const desde = String(HORA_LOTE).padStart(2, "0");
    const hoy = await db
      .prepare(`SELECT 1 AS x FROM puntos_lotes WHERE datetime(created_at, '${LOCAL_OFFSET}') >= ${LOCAL_TODAY} || ' ${desde}:00:00' LIMIT 1`)
      .get();
    await runLote(db, { nuevos: !hoy && yucatanHour() >= HORA_LOTE });
  } catch (e) {
    console.error("[puntos-chain]", e.message);
  }
}

function startPuntosChainSchedule(db) {
  setTimeout(() => tick(db), 60_000);
  setInterval(() => tick(db), 60 * 60 * 1000);
}

// Para el admin (solo dueño): cómo va la blockchain.
async function chainStatus(db) {
  const on = chainOn();
  const out = { on, network: env("PUNTOS_CHAIN_NAME") || null, contract: env("PUNTOS_CONTRACT") || null };
  const pend = await db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS m FROM puntos_movimientos WHERE onchain_batch IS NULL AND amount > 0").get();
  out.porAnotar = { movimientos: pend.n, monedas: pend.m };
  const quem = await db.prepare("SELECT COUNT(*) AS n, COALESCE(-SUM(amount), 0) AS m FROM puntos_movimientos WHERE onchain_batch IS NULL AND amount < 0").get();
  out.porQuemar = { movimientos: quem.n, monedas: quem.m };
  out.lotes = await db
    .prepare("SELECT lote_id AS loteId, kind, status, personas, total, tx_hash AS txHash, error, intentos, created_at AS createdAt, done_at AS doneAt FROM puntos_lotes ORDER BY id DESC LIMIT 10")
    .all();
  if (on) {
    try {
      const { minter, provider, contract } = chain();
      out.minter = minter.address;
      out.gasBnb = ethers.formatEther(await provider.getBalance(minter.address));
      out.totalSupply = Number(await contract.totalSupply());
    } catch (e) {
      out.chainError = String(e.shortMessage || e.message).slice(0, 200);
    }
  }
  return out;
}

module.exports = { chainOn, walletAddress, walletInfo, runLote, startPuntosChainSchedule, chainStatus, REDES_REALES };
