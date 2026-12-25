// Prueba del premio "1 viaje sin la cuota de $2" (Monedas, 18-dic-2026) y de
// que las monedas de negocios quedan apagadas sin PUNTOS_NEGOCIOS.
// Necesita la app corriendo en BASE (con PUNTOS_ACTIVOS=1) y DATABASE_URL de
// esa misma base de prueba.
//   BASE=http://localhost:3077 node tools/test-viaje-sin-cuota.js
const path = require("node:path");
process.loadEnvFile(path.join(__dirname, "..", ".env"));
const BASE = process.env.BASE || "http://localhost:3077";
for (const u of [BASE, process.env.DATABASE_URL]) {
  if (!/^(https?|postgres):\/\/([^@/]*@)?(localhost|127\.0\.0\.1)[:/]/.test(String(u))) throw new Error("Esto solo se corre en localhost: " + u);
}
const db = require("../db");
const { rideFee } = require("../fees");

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
async function post(u, b) {
  const r = await fetch(BASE + "/api" + u, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) });
  return { status: r.status, data: await r.json().catch(() => null) };
}
const stamp = String(Date.now()).slice(-6);
const phone = (p) => `${p}0${stamp}`.slice(0, 10);

async function mkDriver(tag, vehicleType = "moto") {
  const r = await post("/admin/drivers", { adminPin: ADMIN, name: `SinCuota ${tag} ${stamp}`, phone: phone(tag), acceptedLegal: true, vehicleType });
  if (r.status !== 201 && r.status !== 200) throw new Error("no se creó chofer " + JSON.stringify(r.data));
  return r.data;
}
// Directo en la base: no gasta el límite de registros por hora de las otras pruebas.
async function mkRider(tag) {
  const pin = String(10000000 + Math.floor(Math.random() * 89999999));
  const r = await db.prepare("INSERT INTO riders (name, phone, pin, city) VALUES (?, ?, ?, 'tekax')").run(`Pasajero ${tag}`, phone(tag), pin);
  return { id: Number(r.lastInsertRowid), phone: phone(tag), pin };
}
const give = (type, id, n) =>
  db.prepare("INSERT INTO puntos_movimientos (owner_type, owner_id, kind, amount) VALUES (?, ?, 'prueba', ?)").run(type, id, n);
const summ = (type, who) => post(`/puntos/${type}`, { phone: who.phone, pin: who.pin }).then((r) => r.data);
const pedir = (rider, type = "moto", extra = {}) =>
  post("/rides", {
    rider_phone: rider.phone, rider_pin: rider.pin, pickup_lat: T.lat, pickup_lng: T.lng,
    dest_lat: T.lat + 0.01, dest_lng: T.lng, ride_type: type, offer_price: type === "taxi" ? 120 : 25, ...extra,
  });
async function terminar(id, driver, type = "moto") {
  const D = { driverId: driver.id, pin: driver.pin };
  const acc = await post(`/rides/${id}/accept`, type === "taxi" ? { ...D, agreedPrice: 120 } : D);
  if (acc.status !== 200) return { step: "aceptar", ...acc };
  await post(`/rides/${id}/arrived`, D);
  await post(`/rides/${id}/start`, D);
  return post(`/rides/${id}/complete`, type === "taxi" ? { ...D, agreedPrice: 120 } : D);
}
const pendientes = (driver) => post(`/admin/drivers/${driver.id}/pending-fees`, { adminPin: ADMIN }).then((r) => r.data);

async function main() {
  // ---------- La cuenta (fees.js) ----------
  check("cuota normal moto = 2", rideFee({ ride_type: "moto", agreed_price: 25 }) === 2);
  check("moto sin cuota = 0", rideFee({ ride_type: "moto", agreed_price: 25, sin_cuota: 1 }) === 0);
  check("taxi no usa el premio", rideFee({ ride_type: "taxi", agreed_price: 100, sin_cuota: 1 }) === 6);

  const rider = await mkRider("971");
  const moto = await mkDriver("972");
  await give("rider", rider.id, 250);

  // ---------- Catálogo del pasajero ----------
  let s = await summ("rider", rider);
  check("monedas prendidas", s && s.active === true, s);
  const premio = s.canje.premios.find((p) => p.kind === "viaje");
  check("sale el premio '1 viaje sin la cuota de $2' a 100", premio && premio.cost === 100 && /sin la cuota de \$2/.test(premio.title), s.canje.premios);
  check("el pasajero no ve el premio de choferes", !s.canje.premios.some((p) => p.kind === "cuota"));
  check("todavía no tiene viajes sin cuota", s.canje.viajesSinCuota === 0, s.canje);

  // Un viaje sin premio paga cuota normal.
  const r0 = await pedir(rider);
  check("viaje sin premio: sin_cuota vacío", r0.status === 201 && !Number(r0.data.sin_cuota), r0.data);
  await post(`/rides/${r0.data.id}/cancel`, { riderPhone: rider.phone, riderPin: rider.pin });

  // ---------- Canjear ----------
  const c1 = await post("/puntos/rider/canjear", { phone: rider.phone, pin: rider.pin, premioId: premio.id });
  check("canje ok", c1.status === 200 && c1.data.kind === "viaje" && c1.data.listos === 1, c1.data);
  s = await summ("rider", rider);
  check("se descontaron 100 (quedan 150)", s.balance === 150, s);
  check("1 viaje sin cuota listo", s.canje.viajesSinCuota === 1, s.canje);

  // ---------- Se pega al siguiente viaje; si se cancela, queda libre ----------
  const r1 = await pedir(rider);
  check("viaje con premio: sin_cuota = 1", r1.status === 201 && Number(r1.data.sin_cuota) === 1, r1.data);
  check("ya no está libre mientras el viaje sigue", (await summ("rider", rider)).canje.viajesSinCuota === 0);
  await post(`/rides/${r1.data.id}/cancel`, { riderPhone: rider.phone, riderPin: rider.pin });
  check("viaje cancelado: el premio vuelve a estar libre", (await summ("rider", rider)).canje.viajesSinCuota === 1);

  const r2 = await pedir(rider);
  check("el siguiente viaje toma el premio", Number(r2.data.sin_cuota) === 1, r2.data);
  const done = await terminar(r2.data.id, moto);
  check("viaje con premio se completa", done.status === 200, done);
  const ride2 = await db.prepare("SELECT agreed_price, driver_earnings, sin_cuota FROM rides WHERE id = ?").get(r2.data.id);
  check("chofer gana lo mismo (25 - 2 = 23)", Number(ride2.driver_earnings) === 23 && Number(ride2.sin_cuota) === 1, ride2);
  const canje = await db.prepare("SELECT status, used_at FROM puntos_canjes WHERE ride_id = ?").get(r2.data.id);
  check("el premio quedó usado", canje && canje.status === "usado" && canje.used_at, canje);
  check("ya no le quedan viajes sin cuota", (await summ("rider", rider)).canje.viajesSinCuota === 0);
  let pf = await pendientes(moto);
  check("el chofer no debe cuota de ese viaje", pf && pf.count === 1 && pf.amount === 0, pf);

  // ---------- Revisión 18-dic: enlace compartido sin la ubicación exacta de la moto ----------
  await db.prepare("UPDATE rides SET start_lat = 20.2, start_lng = -89.2, end_lat = 20.21, end_lng = -89.21 WHERE id = ?").run(r2.data.id);
  const tok = (await db.prepare("SELECT share_token FROM rides WHERE id = ?").get(r2.data.id)).share_token;
  const shared = await fetch(`${BASE}/api/rides/${r2.data.id}?t=${encodeURIComponent(tok)}`).then((r) => r.json()).catch(() => null);
  check("enlace compartido abre el viaje", shared && Number(shared.id) === r2.data.id, shared);
  check("enlace compartido NO trae start/end lat-lng", shared && !["start_lat", "start_lng", "end_lat", "end_lng", "puntos_revisado"].some((k) => k in shared), shared && Object.keys(shared));
  // Cerrar el viaje deja marcado "falta dar monedas" en el mismo UPDATE (el repaso lo encuentra).
  check("viaje terminado: monedas revisadas (puntos_revisado no queda vacío)", (await db.prepare("SELECT puntos_revisado FROM rides WHERE id = ?").get(r2.data.id)).puntos_revisado != null);

  // ---------- Revisión 18-dic: un viaje agendado NO se come el premio ----------
  {
    const c9 = await post("/puntos/rider/canjear", { phone: rider.phone, pin: rider.pin, premioId: premio.id });
    check("canje para la prueba de agendado", c9.status === 200, c9.data);
    const { insertRide } = require("../routes/rides");
    const fake = await db.prepare("SELECT COALESCE(MAX(id), 0) + 900000 AS id FROM rides").get();
    const body = { pickup_lat: T.lat, pickup_lng: T.lng, dest_lat: T.lat + 0.01, dest_lng: T.lng, ride_type: "moto" };
    const rb = await insertRide({ id: rider.id, name: "Pasajero agendado", phone: rider.phone }, body, { city: "tekax", offerPrice: 25, cleanServiceKind: "pasaje" }, Number(fake.id));
    check("viaje agendado: sin_cuota vacío", rb && !Number(rb.sin_cuota), rb);
    check("viaje agendado: el premio sigue libre", (await summ("rider", rider)).canje.viajesSinCuota === 1);
    await db.prepare("UPDATE rides SET status = 'cancelado', booking_id = NULL WHERE id = ?").run(rb.id);
    // Con las monedas APAGADAS, el premio ya canjeado se respeta igual.
    const guardOn = process.env.PUNTOS_ACTIVOS;
    process.env.PUNTOS_ACTIVOS = "0";
    const ro = await insertRide({ id: rider.id, name: "Pasajero", phone: rider.phone }, body, { city: "tekax", offerPrice: 25, cleanServiceKind: "pasaje" }, null);
    check("monedas apagadas: el premio canjeado se aplica igual", ro && Number(ro.sin_cuota) === 1, ro);
    process.env.PUNTOS_ACTIVOS = guardOn;
    await post(`/rides/${ro.id}/cancel`, { riderPhone: rider.phone, riderPin: rider.pin });
    // Para no cambiar las cuentas de abajo: se deshace este canje.
    await db.prepare("DELETE FROM puntos_canjes WHERE id = (SELECT MAX(id) FROM puntos_canjes WHERE owner_type = 'rider' AND owner_id = ?)").run(rider.id);
    await db.prepare("DELETE FROM puntos_movimientos WHERE id = (SELECT MAX(id) FROM puntos_movimientos WHERE owner_type = 'rider' AND owner_id = ? AND amount = -100)").run(rider.id);
  }

  // Viaje normal después: vuelve a pagar $2.
  const r3 = await pedir(rider);
  check("sin premio: viaje normal", r3.status === 201 && !Number(r3.data.sin_cuota), r3.data);
  await terminar(r3.data.id, moto);
  pf = await pendientes(moto);
  check("ese sí debe $2", pf.count === 2 && pf.amount === 2, pf);
  const list = await post("/admin/drivers/list", { adminPin: ADMIN });
  const row = (list.data?.drivers || list.data || []).find?.((d) => d.id === moto.id);
  check("lista de choferes del admin: debe $2", row && Number(row.pending_fee_amount) === 2 && Number(row.pending_rides) === 2, row && { a: row.pending_fee_amount, n: row.pending_rides });
  const pay = await post(`/admin/drivers/${moto.id}/register-trip-fees`, { adminPin: ADMIN });
  check("cobrar cuotas: se cobran $2 por los 2 viajes", pay.status === 200, pay.data);
  const pago = await db.prepare("SELECT amount FROM driver_payments WHERE driver_id = ? ORDER BY id DESC LIMIT 1").get(moto.id);
  check("el pago anotado es de $2", pago && Number(pago.amount) === 2, pago);

  // ---------- Taxi no usa el premio ----------
  await post("/puntos/rider/canjear", { phone: rider.phone, pin: rider.pin, premioId: premio.id });
  const taxi = await mkDriver("973", "taxi");
  const rt = await pedir(rider, "taxi");
  check("taxi: no toma el premio", rt.status === 201 && !Number(rt.data.sin_cuota), rt.data);
  check("y el premio sigue libre", (await summ("rider", rider)).canje.viajesSinCuota === 1);
  await post(`/rides/${rt.data.id}/cancel`, { riderPhone: rider.phone, riderPin: rider.pin });

  // ---------- Tope de 4 al mes ----------
  await give("rider", rider.id, 1000);
  let last;
  // ya lleva 2 (el del viaje y el del taxi): 2 más = 4
  for (let i = 0; i < 2; i++) last = await post("/puntos/rider/canjear", { phone: rider.phone, pin: rider.pin, premioId: premio.id });
  check("4 canjes en el mes: ok", last.status === 200, last.data);
  const quinto = await post("/puntos/rider/canjear", { phone: rider.phone, pin: rider.pin, premioId: premio.id });
  check("el 5º del mes no se puede", quinto.status === 409, quinto.data);

  // ---------- Chofer: no puede canjear el premio del pasajero; el suyo es $20 de saldo ----------
  await give("driver", moto.id, 600);
  const sd = await summ("driver", moto);
  check("el chofer no ve el premio del pasajero", !sd.canje.premios.some((p) => p.kind === "viaje"), sd.canje.premios);
  const dp = sd.canje.premios.find((p) => p.kind === "cuota");
  check("premio chofer: 500 = $20 de saldo a favor", dp && dp.cost === 500 && /\$20 de saldo a favor/.test(dp.title), dp);
  const robo = await post("/puntos/driver/canjear", { phone: moto.phone, pin: moto.pin, premioId: premio.id });
  check("chofer no canjea el premio del pasajero", robo.status === 404 || robo.status === 409, robo);
  const cd = await post("/puntos/driver/canjear", { phone: moto.phone, pin: moto.pin, premioId: dp.id });
  check("chofer canjea $20", cd.status === 200 && cd.data.credit === 20, cd.data);
  const cred = await db.prepare("SELECT COALESCE(SUM(amount), 0) AS s FROM driver_credits WHERE driver_id = ?").get(moto.id);
  check("quedó $20 de saldo a favor", Number(cred.s) === 20, cred);

  // ---------- Negocios apagados sin PUNTOS_NEGOCIOS (en este proceso) ----------
  const { catalog } = require("../puntosPremios");
  const guard = process.env.PUNTOS_NEGOCIOS;
  const biz = await db.prepare("SELECT id FROM businesses WHERE active = 1 AND status = 'aprobado' AND city = (SELECT city FROM riders WHERE id = ?) ORDER BY id LIMIT 1").get(rider.id);
  const pz = await db
    .prepare("INSERT INTO puntos_premios (kind, audience, title, cost, business_id, estado) VALUES ('aliado', 'all', ?, 50, ?, 'aprobado')")
    .run(`Aliado prueba ${stamp}`, biz ? biz.id : null);
  delete process.env.PUNTOS_NEGOCIOS;
  const sinNeg = await catalog(db, "rider", rider.id);
  check("sin PUNTOS_NEGOCIOS: no se ven premios de aliados", !sinNeg.premios.some((p) => p.id === Number(pz.lastInsertRowid)), sinNeg.premios.map((p) => p.title));
  check("sin PUNTOS_NEGOCIOS: el pasajero sí ve su premio", sinNeg.premios.some((p) => p.kind === "viaje"));
  if (biz) {
    const bizCat = await catalog(db, "business", biz.id);
    check("sin PUNTOS_NEGOCIOS: el negocio no tiene premios", bizCat.premios.length === 0, bizCat.premios);
  }
  process.env.PUNTOS_NEGOCIOS = "1";
  process.env.PUNTOS_ACTIVOS = "1";
  if (biz) {
    const conNeg = await catalog(db, "rider", rider.id);
    check("con PUNTOS_NEGOCIOS=1: sí se ve el aliado", conNeg.premios.some((p) => p.id === Number(pz.lastInsertRowid)), conNeg.premios.map((p) => p.title));
  }
  if (guard === undefined) delete process.env.PUNTOS_NEGOCIOS; else process.env.PUNTOS_NEGOCIOS = guard;
  await db.prepare("DELETE FROM puntos_premios WHERE id = ?").run(pz.lastInsertRowid);

  // ---------- Fecha de fin (18-dic): ganar hasta 31-mar-2027, canjear hasta 30-abr-2027 ----------
  {
    const P = require("../puntos");
    const PP = require("../puntosPremios");
    const f = P.finInfo();
    check("fin: ganar hasta el 31 de marzo de 2027", f.ganarHasta === "31 de marzo de 2027", f);
    check("fin: canjear hasta el 30 de abril de 2027", f.canjeHasta === "30 de abril de 2027", f);
    check("fin: 31-mar 23:59 en Yucatán todavía da monedas", P.ganarAbierto(Date.parse("2027-04-01T05:59:00Z")) === true);
    check("fin: 1-abr 00:00 en Yucatán ya no da", P.ganarAbierto(Date.parse("2027-04-01T06:00:00Z")) === false);
    check("fin: 30-abr todavía se canjea", P.canjeAbierto(Date.parse("2027-05-01T05:59:00Z")) === true && P.canjeAbierto(Date.parse("2027-05-01T06:00:00Z")) === false);
    const s0 = await summ("rider", rider);
    check("Mis monedas trae la fecha de fin", s0 && s0.fin && s0.fin.ganarHasta === "31 de marzo de 2027", s0 && s0.fin);
    // Pasajero y chofer nuevos (sin topes del día). Antes de la fecha sí da monedas.
    const r9 = await mkRider("981");
    const d9 = await mkDriver("982");
    const rf = await pedir(r9);
    const dn = await terminar(rf.data.id, d9);
    check("fin: viaje para la prueba se completa", dn.status === 200, dn);
    check("fin: antes de la fecha el viaje sí da monedas", dn.data && dn.data.coinsEarned === 10, dn.data);
    // Simula que ya pasó la fecha (solo en este proceso de prueba).
    const gG = process.env.PUNTOS_FIN_GANAR, gC = process.env.PUNTOS_FIN_CANJE;
    process.env.PUNTOS_FIN_GANAR = "2020-01-01T00:00:00Z";
    process.env.PUNTOS_FIN_CANJE = "2020-01-01T00:00:00Z";
    await db.prepare("DELETE FROM puntos_movimientos WHERE ride_id = ?").run(rf.data.id);
    await db.prepare("UPDATE rides SET puntos_revisado = 0 WHERE id = ?").run(rf.data.id);
    const aw = await P.awardRide(db, rf.data.id);
    check("fin: después del 31-mar el viaje no da monedas", aw.rider === 0 && aw.driver === 0, aw);
    let msg = "";
    try { await PP.canjear(db, "rider", rider.id, premio.id); } catch (e) { msg = e.message; }
    check("fin: después del 30-abr no se puede canjear", /terminó/.test(msg), msg);
    const catFin = await PP.catalog(db, "rider", rider.id);
    check("fin: los premios salen apagados («Terminó la promoción»)", catFin.premios.length > 0 && catFin.premios.every((p) => p.blocked === "fin"), catFin.premios.map((p) => p.blocked));
    const vf = await P.vencerMonedas(db, null);
    check("fin: ya no se avisa ni se vencen monedas", vf.avisos === 0 && vf.vencidas === 0, vf);
    const sf = await P.summary(db, "rider", rider.id);
    check("fin: sin aviso de «se vencen»", sf.vence === null && sf.fin.ganarAbierto === false, { vence: sf.vence, fin: sf.fin });
    if (gG === undefined) delete process.env.PUNTOS_FIN_GANAR; else process.env.PUNTOS_FIN_GANAR = gG;
    if (gC === undefined) delete process.env.PUNTOS_FIN_CANJE; else process.env.PUNTOS_FIN_CANJE = gC;
  }

  console.log(`\n${pass} bien, ${fail} mal`);
  await db.close();
  process.exit(fail ? 1 : 0);
}
main().catch(async (e) => { console.error(e); try { await db.close(); } catch {} process.exit(1); });
