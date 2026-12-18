// Prueba (12-nov-2026) de Monedas MotoVecino: envíos de negocios, monedas del
// negocio, premios para negocios y vencimiento.
//  - envío de negocio entregado: chofer +10, negocio +5, cliente (si pidió por la app) +10
//  - envío sin pedido (cliente de WhatsApp): solo chofer y negocio
//  - no gana nadie si el chofer es el dueño (mismo teléfono); el cliente no gana si es el dueño
//  - tope del negocio (20 al día) y negocio+chofer (8 al día)
//  - mandado de pasajero: cuenta como viaje
//  - el negocio ve sus monedas y canjea "Destacado una semana" (sale primero en la lista)
//    y "Sale en los Estados" (queda por atender en el admin)
//  - el negocio canjea premios de OTROS aliados (código) pero no los suyos
//  - vencimiento: aviso 1 vez y a los 90 días sin usar la app se vencen; con código vivo no
// Necesita la copia corriendo con PUNTOS_ACTIVOS=1 y DATABASE_URL.
//   node tools/test-puntos-envios.js
const path = require("node:path");
process.loadEnvFile(path.join(__dirname, "..", ".env"));
const BASE = process.env.BASE || "http://localhost:3077";
if (!/^https?:\/\/(localhost|127\.0\.0\.1)[:/]/.test(BASE)) throw new Error("Esto solo se corre en localhost: " + BASE);
if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL || "")) throw new Error("DATABASE_URL debe ser local");
const db = require("../db");
const { BUSINESS_MIN_PRODUCTS } = require("../constants");
const { awardRide, vencerMonedas, PUNTOS } = require("../puntos");
const ADMIN = process.env.ADMIN_PIN;
const T = { lat: 20.2071, lng: -89.2809 };

let pass = 0;
let fail = 0;
function check(label, cond, extra) {
  if (cond) pass++;
  else {
    fail++;
    console.log("✗", label, extra !== undefined ? JSON.stringify(extra).slice(0, 300) : "");
  }
}
async function post(url, body) {
  const res = await fetch(BASE + "/api" + url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}
const stamp = String(Date.now()).slice(-6);
let seq = 0;
const phone = (p) => `${p}${String(seq++).padStart(2, "0")}${stamp}`.slice(0, 10);

async function mkRider(tag, name) {
  const pin = String(10000000 + Math.floor(Math.random() * 89999999));
  const ph = phone(tag);
  const r = await db.prepare("INSERT INTO riders (name, phone, pin, city) VALUES (?, ?, ?, 'tekax')").run(name || `Cliente envíos ${tag}`, ph, pin);
  return { id: Number(r.lastInsertRowid), phone: ph, pin };
}
async function mkDriver(tag, ph) {
  const r = await post("/admin/drivers", { adminPin: ADMIN, name: `Envíos ${tag} ${stamp}`, phone: ph || phone(tag), acceptedLegal: true, vehicleType: "moto" });
  if (!r.data?.id) throw new Error("no se creó chofer " + JSON.stringify(r.data));
  return r.data;
}
async function mkBusiness(tag, name) {
  const owner = await mkRider(tag, `Dueño ${name}`);
  await post("/admin/businesses/save", { adminPin: ADMIN, phone: owner.phone, name: `${name} ${stamp}`, lat: T.lat, lng: T.lng });
  const b = await db.prepare("SELECT id FROM businesses WHERE rider_id = ?").get(owner.id);
  await db.prepare("UPDATE businesses SET logo = 'prueba-logo', cover = 'prueba-portada', status = 'aprobado', active = 1, is_open = 1, city = 'tekax' WHERE id = ?").run(b.id);
  for (let i = 0; i < BUSINESS_MIN_PRODUCTS; i++) {
    await db.prepare("INSERT INTO menu_items (business_id, name, price, photo, available) VALUES (?, ?, 50, 'prueba-foto', 1)").run(b.id, `Producto ${i}`);
  }
  return { ...owner, ownerId: owner.id, businessId: b.id, name: `${name} ${stamp}` };
}
const biz = (b) => ({ phone: b.phone, pin: b.pin });

// Envío ya entregado (de verdad: 3 min y ~1 km de la moto).
async function envio(b, driverId, { clientId = null, kind = "domicilio", businessId = b ? b.businessId : null, riderId } = {}) {
  let orderId = null;
  if (clientId) {
    const o = await db
      .prepare("INSERT INTO business_orders (business_id, rider_id, city, kind, delivery_offer, dest_lat, dest_lng, status) VALUES (?, ?, 'tekax', 'menu', 25, ?, ?, 'entregado')")
      .run(businessId, clientId, T.lat + 0.01, T.lng);
    orderId = Number(o.lastInsertRowid);
  }
  const rid = riderId || clientId || (b && b.ownerId);
  const who = await db.prepare("SELECT name, phone FROM riders WHERE id = ?").get(rid);
  const r = await db
    .prepare(
      `INSERT INTO rides (rider_name, rider_phone, rider_id, pickup_lat, pickup_lng, ride_type, city, service_kind, business_id, order_id, driver_id, status,
         started_at_ms, completed_at, start_lat, start_lng, end_lat, end_lng)
       VALUES (?, ?, ?, ?, ?, 'moto', 'tekax', ?, ?, ?, ?, 'completado', ?, datetime('now'), ?, ?, ?, ?)`
    )
    .run(who.name, who.phone, rid, T.lat, T.lng, kind, businessId, orderId, driverId, Date.now() - 180000, T.lat, T.lng, T.lat + 0.009, T.lng);
  return awardRide(db, Number(r.lastInsertRowid));
}
const saldo = async (type, id) => Number((await db.prepare("SELECT COALESCE(SUM(amount), 0) AS s FROM puntos_movimientos WHERE owner_type = ? AND owner_id = ?").get(type, id)).s);

async function main() {
  await db.prepare("INSERT INTO food_settings (city, enabled) VALUES ('tekax', 1) ON CONFLICT (city) DO UPDATE SET enabled = 1").run();
  const taq = await mkBusiness("61", "Taquería envíos");
  const cliente = await mkRider("62", "Cliente app");
  const chofer = await mkDriver("63");

  // --- Envío con pedido de la app: los tres ganan ---
  const g1 = await envio(taq, chofer.id, { clientId: cliente.id });
  check("envío con pedido: chofer +10, negocio +5, cliente +10", g1.driver === 10 && g1.business === 5 && g1.rider === 10, g1);
  // --- Envío de un cliente de WhatsApp (sin pedido): solo chofer y negocio ---
  const g2 = await envio(taq, chofer.id);
  check("envío sin pedido: chofer +10, negocio +5, cliente 0 (el dueño no gana como cliente)", g2.driver === 10 && g2.business === 5 && g2.rider === 0, g2);
  // --- El chofer es el mismo dueño (mismo teléfono): nadie gana ---
  const due = await mkBusiness("64", "Negocio del chofer");
  const choferDueno = await mkDriver("65", due.phone);
  const g3 = await envio(due, choferDueno.id, { clientId: cliente.id });
  check("chofer = dueño del negocio: nadie gana", g3.driver === 0 && g3.business === 0 && g3.rider === 0, g3);
  // --- El cliente es el dueño: el cliente no gana ---
  const g4 = await envio(taq, chofer.id, { clientId: taq.ownerId });
  check("cliente = dueño: el cliente no gana (chofer y negocio sí)", g4.rider === 0 && g4.driver === 10 && g4.business === 5, g4);
  // --- No paga dos veces el mismo envío ---
  const rideDoble = (await db.prepare("SELECT id FROM rides WHERE business_id = ? ORDER BY id DESC LIMIT 1").get(taq.businessId)).id;
  await db.prepare("UPDATE rides SET puntos_revisado = 0 WHERE id = ?").run(rideDoble);
  const g5 = await awardRide(db, rideDoble);
  check("el mismo envío no paga dos veces", g5.driver === 0 && g5.business === 0, g5);

  // --- Tope negocio + mismo chofer: 8 al día ---
  const tope = await mkBusiness("66", "Negocio tope");
  const ch2 = await mkDriver("67");
  const ganados = [];
  for (let i = 0; i < 9; i++) ganados.push((await envio(tope, ch2.id)).business);
  check("negocio + mismo chofer: 8 al día y luego ya no", ganados.slice(0, 8).every((x) => x === 5) && ganados[8] === 0, ganados);
  // (el chofer comparte su tope de 10 al día con los viajes)
  check("el chofer llegó a 8 envíos con monedas (de su tope de 10)", (await saldo("driver", ch2.id)) === 80);
  // --- Tope del negocio: 20 al día con distintos choferes ---
  const tope20 = await mkBusiness("68", "Negocio 20");
  let nBiz = 0;
  for (let i = 0; i < 3; i++) {
    const c = await mkDriver("69" + i);
    for (let k = 0; k < 8; k++) nBiz += (await envio(tope20, c.id)).business > 0 ? 1 : 0;
  }
  check("negocio: máximo 20 envíos con monedas al día", nBiz === PUNTOS.NEGOCIO_DAILY_CAP, nBiz);

  // --- Mandado que pide un pasajero: cuenta como viaje ---
  const pasa = await mkRider("70", "Pasajero mandado");
  const ch3 = await mkDriver("71");
  const gm = await envio(null, ch3.id, { kind: "mandado", businessId: null, riderId: pasa.id });
  check("mandado de pasajero: pasajero +10 y chofer +10", gm.rider === 10 && gm.driver === 10 && gm.business === 0, gm);

  // --- El negocio ve sus monedas ---
  let m = await post("/puntos/business", biz(taq));
  check("negocio ve sus monedas (5+5+5 = 15)", m.status === 200 && m.data.balance === 15, m.data && m.data.balance);
  check("dice +5 por envío y tope 20", m.data.perTrip.negocio === 5 && m.data.dailyCap === 20, m.data.perTrip);
  check("movimiento dice 'envío'", m.data.moves.length === 3 && m.data.moves.every((x) => x.envio === 1), m.data.moves);
  check("trae cuándo se vencen (90 días)", m.data.vence && m.data.vence.dias >= 89 && m.data.venceMeses === 3, m.data.vence);
  const dest = m.data.canje.premios.find((p) => p.kind === "destacado");
  const serv = m.data.canje.premios.find((p) => p.kind === "servicio");
  check("negocio ve 'Destacado una semana' y 'Sale en los Estados'", dest && serv && dest.cost === 200 && serv.cost === 300, m.data.canje.premios.map((p) => [p.kind, p.title]));
  check("negocio NO ve '10 viajes sin cuota'", !m.data.canje.premios.some((p) => p.kind === "cuota"));
  const pinMalo = await post("/puntos/business", { phone: taq.phone, pin: "00000000" });
  check("PIN malo = no", pinMalo.status === 401 || pinMalo.status === 429, pinMalo);
  const noNeg = await post("/puntos/business", biz(cliente));
  check("pasajero que no es negocio = no", noNeg.status === 403, noNeg);
  // pasajero/chofer no ven premios de negocio
  const sc = (await post("/puntos/rider", biz(cliente))).data;
  check("pasajero no ve premios de negocios", !sc.canje.premios.some((p) => ["destacado", "servicio"].includes(p.kind)));
  const cc = await post("/puntos/rider/canjear", { ...biz(cliente), premioId: dest.id });
  check("pasajero no puede canjear 'Destacado'", cc.status === 404, cc);

  // --- Canjear Destacado: sale primero en la lista ---
  const otroBiz = await mkBusiness("72", "AAA Antes");
  const lista = async () => (await (await fetch(BASE + "/api/food/businesses?city=tekax")).json()).businesses;
  const pos = (L, id) => L.findIndex((b) => b.id === id);
  let L = await lista();
  check("antes: taquería sin destacado", !L.find((b) => b.id === taq.businessId).destacado);
  const sinMon = await post("/puntos/business/canjear", { ...biz(taq), premioId: dest.id });
  check("sin monedas suficientes = no", sinMon.status === 409, sinMon);
  await db.prepare("INSERT INTO puntos_movimientos (owner_type, owner_id, kind, amount) VALUES ('business', ?, 'prueba', 600)").run(taq.businessId);
  const cd = await post("/puntos/business/canjear", { ...biz(taq), premioId: dest.id });
  check("canjea Destacado: ok con fecha", cd.status === 200 && cd.data.kind === "destacado" && cd.data.hasta, cd);
  L = await lista();
  const lt = L.find((b) => b.id === taq.businessId);
  check("lista: trae 'destacado'", lt && lt.destacado === true, lt);
  check("lista: el destacado sale antes que los demás abiertos", pos(L, taq.businessId) < pos(L, otroBiz.businessId), L.slice(0, 5).map((b) => b.name));
  const h1 = (await db.prepare("SELECT destacado_hasta AS h FROM businesses WHERE id = ?").get(taq.businessId)).h;
  const cd2 = await post("/puntos/business/canjear", { ...biz(taq), premioId: dest.id });
  const h2 = (await db.prepare("SELECT destacado_hasta AS h FROM businesses WHERE id = ?").get(taq.businessId)).h;
  const diasMas = (Date.parse(h2.replace(" ", "T") + "Z") - Date.parse(h1.replace(" ", "T") + "Z")) / 86400000;
  check("2o Destacado: se suman 7 días más", cd2.status === 200 && Math.round(diasMas) === 7, [h1, h2]);
  const cd3 = await post("/puntos/business/canjear", { ...biz(taq), premioId: dest.id });
  check("3er Destacado en el mes = no (máximo 2)", cd3.status === 409, cd3);
  m = await post("/puntos/business", biz(taq));
  check("saldo 615 − 400 = 215 y dice 'destacado hasta'", m.data.balance === 215 && m.data.destacadoHasta, [m.data.balance, m.data.destacadoHasta]);

  // --- Sale en los Estados: por atender en el admin ---
  await db.prepare("INSERT INTO puntos_movimientos (owner_type, owner_id, kind, amount) VALUES ('business', ?, 'prueba', 100)").run(taq.businessId);
  const cs = await post("/puntos/business/canjear", { ...biz(taq), premioId: serv.id });
  check("canjea 'Sale en los Estados'", cs.status === 200 && cs.data.kind === "servicio", cs);
  let sv = await post("/admin/puntos/servicios/list", { adminPin: ADMIN });
  const mio = sv.data.servicios.find((x) => x.id === cs.data.canjeId);
  check("admin lo ve por atender, con negocio", mio && !mio.atendidoAt && mio.business === taq.name, mio);
  const sinDueno = await post("/admin/puntos/servicios/list", {});
  check("lista por atender sin PIN = no", sinDueno.status === 401 || sinDueno.status === 403, sinDueno);
  const hecho = await post("/admin/puntos/servicios/hecho", { adminPin: ADMIN, id: cs.data.canjeId });
  const hecho2 = await post("/admin/puntos/servicios/hecho", { adminPin: ADMIN, id: cs.data.canjeId });
  check("marcar hecho: ok y no dos veces", hecho.status === 200 && hecho2.status === 404, [hecho, hecho2]);

  // --- El negocio canjea premios de OTROS aliados, no los suyos ---
  const taller = await mkBusiness("73", "Taller aliado");
  const pT = await post("/admin/puntos/premios/save", { adminPin: ADMIN, businessId: taller.businessId, title: "Revisión de moto de reparto", cost: 50, audience: "business" });
  const pPropio = await post("/admin/puntos/premios/save", { adminPin: ADMIN, businessId: taq.businessId, title: "Taco gratis", cost: 20, audience: "business" });
  const pGente = await post("/admin/puntos/premios/save", { adminPin: ADMIN, businessId: taller.businessId, title: "Lavado para pasajeros y choferes", cost: 30, audience: "all" });
  m = await post("/puntos/business", biz(taq));
  check("premio 'pasajeros y choferes' NO le sale al negocio", !m.data.canje.premios.some((p) => p.id === pGente.data.id));
  const cg = await post("/puntos/business/canjear", { ...biz(taq), premioId: pGente.data.id });
  check("ni lo puede canjear", cg.status === 404, cg);
  check("negocio ve el premio del taller", m.data.canje.premios.some((p) => p.id === pT.data.id));
  check("negocio NO ve su propio premio", !m.data.canje.premios.some((p) => p.id === pPropio.data.id));
  const propio = await post("/puntos/business/canjear", { ...biz(taq), premioId: pPropio.data.id });
  check("no puede canjear su propio premio", propio.status === 409 || propio.status === 404, propio);
  await db.prepare("INSERT INTO puntos_movimientos (owner_type, owner_id, kind, amount) VALUES ('business', ?, 'prueba', 100)").run(taq.businessId);
  const ct = await post("/puntos/business/canjear", { ...biz(taq), premioId: pT.data.id });
  check("canjea el del taller: código de 6 números", ct.status === 200 && /^\d{6}$/.test(ct.data.code), ct);
  const conf = await post("/business/puntos/confirmar", { ...biz(taller), code: ct.data.code });
  check("el taller confirma y ve el nombre del negocio", conf.status === 200 && conf.data.name === taq.name, conf);

  // --- Vencimiento ---
  const viejo = await mkRider("74", "Pasajero viejo");
  await db.prepare("INSERT INTO puntos_movimientos (owner_type, owner_id, kind, amount, created_at) VALUES ('rider', ?, 'prueba', 70, datetime('now', '-80 days'))").run(viejo.id);
  const avisos = [];
  const sinCel = await mkRider("77", "Pasajero sin avisos");
  await db.prepare("INSERT INTO puntos_movimientos (owner_type, owner_id, kind, amount, created_at) VALUES ('rider', ?, 'prueba', 40, datetime('now', '-80 days'))").run(sinCel.id);
  await db.prepare("INSERT INTO support_push_subs (user_type, user_id, endpoint, p256dh, auth) VALUES ('rider', ?, 'https://fcm.googleapis.com/fcm/send/prueba-vence', 'x', 'y')").run(viejo.id);
  const fakePush = { notifySupport: async (t, id, msg) => avisos.push([t, id, msg]), notifyBusiness: async (id, msg) => avisos.push(["business", id, msg]) };
  await vencerMonedas(db, fakePush);
  const mioAviso = avisos.filter((a) => a[0] === "rider" && a[1] === viejo.id);
  check("a los 80 días: 1 aviso con fecha", mioAviso.length === 1 && /Se vencen el/.test(mioAviso[0][2].body) && /70 monedas/.test(mioAviso[0][2].body), mioAviso);
  check("el aviso abre la app del pasajero", mioAviso[0] && mioAviso[0][2].url === "/pasajero.html");
  check("sin celular para avisar: no se marca como avisado (lo ve en la app)",
    !avisos.some((a) => a[1] === sinCel.id) && !(await db.prepare("SELECT 1 AS x FROM puntos_avisos_vence WHERE owner_type = 'rider' AND owner_id = ?").get(sinCel.id)));
  avisos.length = 0;
  await vencerMonedas(db, fakePush);
  check("no avisa dos veces", !avisos.some((a) => a[0] === "rider" && a[1] === viejo.id));
  check("todavía no se vencen", (await saldo("rider", viejo.id)) === 70);
  const sv1 = (await post("/puntos/rider", biz(viejo))).data;
  check("Mis monedas trae 'se vencen' en ~10 días", sv1.vence && sv1.vence.dias >= 9 && sv1.vence.dias <= 11, sv1.vence);
  await db.prepare("UPDATE puntos_movimientos SET created_at = datetime('now', '-91 days') WHERE owner_type = 'rider' AND owner_id = ?").run(viejo.id);
  await vencerMonedas(db, fakePush);
  check("a los 91 días sin usar la app: se vencen (saldo 0)", (await saldo("rider", viejo.id)) === 0);
  const sv2 = (await post("/puntos/rider", biz(viejo))).data;
  check("movimiento 'vencidas' de −70", sv2.moves[0].kind === "vencidas" && sv2.moves[0].amount === -70, sv2.moves[0]);
  check("ya sin aviso de vencimiento", sv2.vence === null, sv2.vence);
  await vencerMonedas(db, fakePush);
  check("no se vence dos veces", (await db.prepare("SELECT COUNT(*) AS n FROM puntos_movimientos WHERE owner_type = 'rider' AND owner_id = ? AND kind = 'vencidas'").get(viejo.id)).n == 1);
  // con uso reciente no se vence
  const activo = await mkRider("75", "Pasajero activo");
  await db.prepare("INSERT INTO puntos_movimientos (owner_type, owner_id, kind, amount, created_at) VALUES ('rider', ?, 'prueba', 50, datetime('now', '-100 days'))").run(activo.id);
  await db.prepare("INSERT INTO puntos_movimientos (owner_type, owner_id, kind, amount, created_at) VALUES ('rider', ?, 'prueba', 10, datetime('now', '-5 days'))").run(activo.id);
  await vencerMonedas(db, fakePush);
  check("usó la app hace 5 días: no se vence nada (60)", (await saldo("rider", activo.id)) === 60);
  // con código de canje vivo no se vence
  const conCod = await mkRider("76", "Pasajero con código");
  await db.prepare("INSERT INTO puntos_movimientos (owner_type, owner_id, kind, amount, created_at) VALUES ('rider', ?, 'prueba', 60, datetime('now', '-95 days'))").run(conCod.id);
  const cod = await post("/puntos/rider/canjear", { ...biz(conCod), premioId: pGente.data.id });
  check("saca código con monedas viejas", cod.status === 200, cod);
  await vencerMonedas(db, fakePush);
  check("con código vivo no se vencen", (await saldo("rider", conCod.id)) === 60);
  // negocio: el aviso va por el aviso de negocio
  await db.prepare("INSERT INTO puntos_movimientos (owner_type, owner_id, kind, amount, created_at) VALUES ('business', ?, 'prueba', 40, datetime('now', '-80 days'))").run(otroBiz.businessId);
  await db.prepare("INSERT INTO business_push_subs (business_id, endpoint, p256dh, auth) VALUES (?, ?, 'x', 'y')").run(otroBiz.businessId, `https://fcm.googleapis.com/fcm/send/prueba-biz-${stamp}`);
  avisos.length = 0;
  await vencerMonedas(db, fakePush);
  const avBiz = avisos.find((a) => a[0] === "business" && a[1] === otroBiz.businessId);
  check("negocio: aviso de negocio que dice 'Pide un envío'", avBiz && /Pide un envío/.test(avBiz[2].body), avBiz);

  // Nada público trae teléfonos ni PIN
  const txt = JSON.stringify([L, m.data]);
  check("no se filtran teléfonos/PIN", !txt.includes(taq.phone) && !txt.includes(cliente.phone) && !txt.includes(String(taq.pin)));

  await db.close();
  console.log(`\n${pass} bien, ${fail} mal`);
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => { console.error(e); try { await db.close(); } catch {} process.exit(1); });
