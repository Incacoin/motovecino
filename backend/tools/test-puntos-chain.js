// Prueba (11-nov-2026) de Monedas MotoVecino parte 2 (puntosChain.js):
//  - cada persona tiene su billetera (dirección) fija, distinta entre personas
//  - "anotar ahora" (solo dueño) manda las monedas pendientes en un lote
//  - lo de la blockchain cuadra EXACTO con la base
//  - si no hay nada nuevo no se manda nada; lo nuevo va en el siguiente lote
//  - el contrato no deja repetir un lote, ni anotar a otra cuenta, ni pasar monedas
// Necesita una blockchain de PRUEBA (local o testnet) y la copia corriendo con
// PUNTOS_ACTIVOS=1 y PUNTOS_CHAIN=1 (ver puntosChain.js).
//   node tools/test-puntos-chain.js
const path = require("node:path");
process.loadEnvFile(path.join(__dirname, "..", ".env"));
const { ethers } = require("ethers");
const { abi } = require("../chain/MonedaMotoVecino.json");
const BASE = process.env.BASE || "http://localhost:3077";
if (!/^https?:\/\/(localhost|127\.0\.0\.1)[:/]/.test(BASE)) throw new Error("Esto solo se corre en localhost: " + BASE);
const ADMIN = process.env.ADMIN_PIN;
const T = { lat: 20.2071, lng: -89.2809 };

let pass = 0;
let fail = 0;
function check(label, cond, extra) {
  if (cond) pass++;
  else {
    fail++;
    console.log("✗", label, extra !== undefined ? JSON.stringify(extra, (k, v) => (typeof v === "bigint" ? String(v) : v)).slice(0, 300) : "");
  }
}
async function post(url, body) {
  const res = await fetch(BASE + "/api" + url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}
const stamp = String(Date.now()).slice(-6);
const phone = (p) => `${p}0${stamp}`.slice(0, 10);

async function mkDriver(tag, vehicleType) {
  const r = await post("/admin/drivers", { adminPin: ADMIN, name: `Cadena ${tag} ${stamp}`, phone: phone(tag), acceptedLegal: true, vehicleType });
  if (!r.data?.id) throw new Error("no se creó chofer " + JSON.stringify(r.data));
  return r.data;
}
async function mkRider(tag) {
  const r = await post("/riders/register", { name: `Pasajero cadena ${tag}`, phone: phone(tag) });
  if (!r.data?.pin) throw new Error("no se creó pasajero " + JSON.stringify(r.data));
  return r.data;
}
async function fullRide(rider, driver, type = "moto") {
  const price = type === "taxi" ? 120 : 25;
  const ride = await post("/rides", {
    rider_phone: rider.phone, rider_pin: rider.pin, pickup_lat: T.lat, pickup_lng: T.lng,
    dest_lat: T.lat + 0.01, dest_lng: T.lng, ride_type: type, offer_price: price,
  });
  const id = ride.data.id;
  const D = { driverId: driver.id, pin: driver.pin };
  await post(`/rides/${id}/accept`, type === "taxi" ? { ...D, agreedPrice: price } : D);
  await post(`/rides/${id}/arrived`, D);
  await post(`/rides/${id}/start`, D);
  return post(`/rides/${id}/complete`, type === "taxi" ? { ...D, agreedPrice: price } : D);
}

async function main() {
  if (process.env.PUNTOS_CHAIN !== "1") throw new Error("Falta PUNTOS_CHAIN=1 en .env");
  const provider = new ethers.JsonRpcProvider(process.env.PUNTOS_RPC_URL);
  const net = await provider.getNetwork();
  if (net.chainId === 56n) throw new Error("Esto es BSC REAL: la prueba solo se corre en red de prueba");
  const coin = new ethers.Contract(process.env.PUNTOS_CONTRACT, abi, provider);
  const minter = new ethers.Wallet(process.env.PUNTOS_MINTER_KEY, provider);

  const moto = await mkDriver("9710", "moto");
  const taxi = await mkDriver("9720", "taxi");
  const rider = await mkRider("9730");
  const rider2 = await mkRider("9740");

  const s0 = (await post("/puntos/rider", { phone: rider.phone, pin: rider.pin })).data;
  check("trae su billetera", s0.wallet && ethers.isAddress(s0.wallet.address), s0.wallet);
  const s0b = (await post("/puntos/rider", { phone: rider.phone, pin: rider.pin })).data;
  check("la billetera siempre es la misma", s0b.wallet?.address === s0.wallet?.address);
  const sR2 = (await post("/puntos/rider", { phone: rider2.phone, pin: rider2.pin })).data;
  const sD = (await post("/puntos/driver", { phone: moto.phone, pin: moto.pin })).data;
  check("cada persona tiene billetera distinta", new Set([s0.wallet?.address, sR2.wallet?.address, sD.wallet?.address]).size === 3);

  // Sin PIN de admin / PIN malo: no
  const noAdmin = await post("/admin/puntos/anotar-ahora", { adminPin: "malo" });
  check("anotar sin PIN de dueño = no", noAdmin.status === 401 || noAdmin.status === 403, noAdmin);

  await fullRide(rider, moto);
  await fullRide(rider, taxi, "taxi");
  await fullRide(rider2, moto);

  const st1 = (await post("/admin/puntos/status", { adminPin: ADMIN })).data;
  check("estado: prendido y con pendientes", st1.on === true && st1.porAnotar.monedas >= 80, st1);

  const a1 = await post("/admin/puntos/anotar-ahora", { adminPin: ADMIN });
  const okLotes = (a1.data?.results || []).filter((r) => r.status === "ok");
  check("anotar ahora: lote ok", a1.status === 200 && okLotes.length >= 1 && !(a1.data.results || []).some((r) => r.status !== "ok"), a1.data);

  const st2 = (await post("/admin/puntos/status", { adminPin: ADMIN })).data;
  check("ya no queda nada por anotar", st2.porAnotar.monedas === 0, st2.porAnotar);
  check("el lote guarda su tx", st2.lotes[0]?.status === "ok" && /^0x[0-9a-f]{64}$/.test(st2.lotes[0]?.txHash || ""), st2.lotes[0]);

  // Lo de la blockchain = lo de la base
  const s1 = (await post("/puntos/rider", { phone: rider.phone, pin: rider.pin })).data;
  const onR = await coin.balanceOf(s1.wallet.address);
  check("pasajero: blockchain = app (40)", s1.balance === 40 && onR === 40n && s1.wallet.onchain === 40, { app: s1.balance, chain: onR, onchain: s1.wallet.onchain });
  const d1 = (await post("/puntos/driver", { phone: moto.phone, pin: moto.pin })).data;
  check("mototaxista: blockchain = app (20)", (await coin.balanceOf(d1.wallet.address)) === 20n && d1.balance === 20);
  const t1 = (await post("/puntos/driver", { phone: taxi.phone, pin: taxi.pin })).data;
  check("taxista: blockchain = app (30)", (await coin.balanceOf(t1.wallet.address)) === 30n);
  const sumDb = st2.lotes.filter((l) => l.status === "ok").reduce((s, l) => s + (l.kind === "burn" ? -l.total : l.total), 0);
  check("total de la moneda = suma de lotes", Number(await coin.totalSupply()) >= sumDb && st2.totalSupply === Number(await coin.totalSupply()), { sumDb, ts: st2.totalSupply });

  // Sin nada nuevo: no se manda nada
  const a2 = await post("/admin/puntos/anotar-ahora", { adminPin: ADMIN });
  check("sin pendientes no manda lote", a2.status === 200 && (a2.data.results || []).length === 0, a2.data);

  // Viaje nuevo: queda pendiente y luego se anota
  await fullRide(rider, taxi, "taxi");
  const s2 = (await post("/puntos/rider", { phone: rider.phone, pin: rider.pin })).data;
  check("viaje nuevo: app 70, blockchain sigue en 40", s2.balance === 70 && s2.wallet.onchain === 40, [s2.balance, s2.wallet.onchain]);
  await post("/admin/puntos/anotar-ahora", { adminPin: ADMIN });
  check("después de anotar: blockchain 70", (await coin.balanceOf(s1.wallet.address)) === 70n);

  // Canje: las monedas canjeadas se quitan (queman) también en la blockchain.
  const db = require("../db");
  await db.prepare("INSERT INTO puntos_movimientos (owner_type, owner_id, kind, amount) VALUES ('driver', ?, 'prueba', 300)").run(moto.id);
  const cat = (await post("/puntos/driver", { phone: moto.phone, pin: moto.pin })).data;
  const cuota = cat.canje.premios.find((p) => p.kind === "cuota");
  const cj = await post("/puntos/driver/canjear", { phone: moto.phone, pin: moto.pin, premioId: cuota.id });
  check("canje de cuota ok", cj.status === 200, cj);
  const st3 = (await post("/admin/puntos/status", { adminPin: ADMIN })).data;
  check("estado: 300 por quemar", st3.porQuemar?.monedas === 300, st3.porQuemar);
  const a3 = await post("/admin/puntos/anotar-ahora", { adminPin: ADMIN });
  const kinds = (a3.data.results || []).map((r) => r.kind + ":" + r.status);
  check("primero anota y luego quema", kinds.join(",") === "mint:ok,burn:ok", a3.data);
  const d3 = (await post("/puntos/driver", { phone: moto.phone, pin: moto.pin })).data;
  check("después del canje: blockchain = app (20)", (await coin.balanceOf(d3.wallet.address)) === 20n && d3.balance === 20 && d3.wallet.onchain === 20, [d3.balance, d3.wallet.onchain]);
  const st4 = (await post("/admin/puntos/status", { adminPin: ADMIN })).data;
  check("ya no queda nada por quemar", st4.porQuemar.monedas === 0 && st4.lotes[0].kind === "burn");
  await db.close();

  // Reglas del contrato
  const loteViejo = st2.lotes[0].loteId;
  let repetido = false;
  try { await coin.connect(minter).anotarLote.staticCall(loteViejo, [s1.wallet.address], [5n]); } catch { repetido = true; }
  check("contrato: no deja repetir un lote", repetido);
  const intruso = ethers.Wallet.createRandom().connect(provider);
  let ajeno = false;
  try { await coin.connect(intruso).anotarLote.staticCall(ethers.hexlify(ethers.randomBytes(32)), [intruso.address], [1000n]); } catch { ajeno = true; }
  check("contrato: otra cuenta no puede crear monedas", ajeno);
  let ajenoQuema = false;
  try { await coin.connect(intruso).quemar.staticCall(s1.wallet.address, 10n, ethers.ZeroHash); } catch { ajenoQuema = true; }
  check("contrato: otra cuenta no puede quemar", ajenoQuema);
  const fns = abi.filter((x) => x.type === "function").map((x) => x.name);
  check("contrato: no existe pasar monedas (transfer/approve)", !fns.includes("transfer") && !fns.includes("transferFrom") && !fns.includes("approve"), fns);
  check("contrato: 0 decimales, símbolo MVC", Number(await coin.decimals()) === 0 && (await coin.symbol()) === "MVC");

  // La respuesta pública no trae llaves ni teléfonos
  const txt = JSON.stringify(s2);
  check("no se filtran llaves", !txt.includes(process.env.PUNTOS_MINTER_KEY.slice(2, 20)) && !txt.includes("xpub") && !txt.includes(moto.phone));

  console.log(`\n${pass} bien, ${fail} mal`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
