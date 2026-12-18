// Prueba (11-nov-2026) de Monedas MotoVecino parte 3 (puntosPremios.js): canjear premios.
//  - "$20 de saldo a favor" (chofer, 500; antes se llamaba "10 viajes sin cuota"): descuenta monedas y deja saldo a favor
//  - sin monedas suficientes no se canjea; el pasajero no ve premios de chofer
//  - tope por mes por persona; dos toques a la vez no canjean dos veces
//  - premio de aliado: código de 6 números; las monedas se reservan y se
//    descuentan hasta que el negocio confirma; otro negocio no lo puede usar;
//    el mismo código no sirve dos veces
//  - canjear no baja el nivel; PIN malo = no; solo el dueño da de alta premios
// Necesita la copia corriendo con PUNTOS_ACTIVOS=1 y DATABASE_URL (para darle
// monedas de prueba sin hacer 30 viajes).
//   node tools/test-puntos-premios.js
const path = require("node:path");
process.loadEnvFile(path.join(__dirname, "..", ".env"));
const BASE = process.env.BASE || "http://localhost:3077";
if (!/^https?:\/\/(localhost|127\.0\.0\.1)[:/]/.test(BASE)) throw new Error("Esto solo se corre en localhost: " + BASE);
if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL || "")) throw new Error("DATABASE_URL debe ser local");
const db = require("../db");
const { creditBalance } = require("../referrals");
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
const phone = (p) => `${p}0${stamp}`.slice(0, 10);

async function mkDriver(tag) {
  const r = await post("/admin/drivers", { adminPin: ADMIN, name: `Premios ${tag} ${stamp}`, phone: phone(tag), acceptedLegal: true, vehicleType: "moto" });
  if (!r.data?.id) throw new Error("no se creó chofer " + JSON.stringify(r.data));
  return r.data;
}
// Directo en la base: así no gasta el límite de 20 registros por hora que usan las otras pruebas.
async function mkRider(tag, name) {
  const pin = String(10000000 + Math.floor(Math.random() * 89999999)); // PIN único (la tabla no deja repetidos)
  const r = await db.prepare("INSERT INTO riders (name, phone, pin, city) VALUES (?, ?, ?, 'tekax')").run(name || `Pasajero premios ${tag}`, phone(tag), pin);
  return { id: Number(r.lastInsertRowid), phone: phone(tag), pin };
}
async function mkBusiness(tag, name) {
  const owner = await mkRider(tag, `Dueño ${name}`);
  const r = await post("/admin/businesses/save", { adminPin: ADMIN, phone: owner.phone, name: `${name} ${stamp}`, lat: T.lat, lng: T.lng });
  if (!r.data?.ok && !r.data?.id) throw new Error("no se creó negocio " + JSON.stringify(r.data));
  const b = await db.prepare("SELECT id FROM businesses WHERE rider_id = (SELECT id FROM riders WHERE phone = ?)").get(owner.phone);
  return { ...owner, businessId: b.id };
}
// Monedas de prueba directo en la base (en vez de 30 viajes).
async function give(type, id, n) {
  await db.prepare("INSERT INTO puntos_movimientos (owner_type, owner_id, kind, amount) VALUES (?, ?, 'prueba', ?)").run(type, id, n);
}
const T2 = { lat: 20.2071, lng: -89.2809 };
async function fullRide(rider, driver) {
  const ride = await post("/rides", { rider_phone: rider.phone, rider_pin: rider.pin, pickup_lat: T2.lat, pickup_lng: T2.lng, dest_lat: T2.lat + 0.01, dest_lng: T2.lng, ride_type: "moto", offer_price: 25 });
  const id = ride.data?.id;
  const D = { driverId: driver.id, pin: driver.pin };
  await post(`/rides/${id}/accept`, D);
  await post(`/rides/${id}/arrived`, D);
  await post(`/rides/${id}/start`, D);
  return post(`/rides/${id}/complete`, D);
}
const summ = (type, who) => post(`/puntos/${type}`, { phone: who.phone, pin: who.pin }).then((r) => r.data);
const canje = (type, who, premioId) => post(`/puntos/${type}/canjear`, { phone: who.phone, pin: who.pin, premioId });

async function main() {
  const chofer = await mkDriver("9810");
  const pasajero = await mkRider("9820");
  const taller = await mkBusiness("9830", "Taller prueba");
  const otroNeg = await mkBusiness("9840", "Otro negocio");

  // --- Premio de MotoVecino: cuota ---
  let s = await summ("driver", chofer);
  const cuota = s.canje?.premios?.find((p) => p.kind === "cuota");
  check("chofer ve '$20 de saldo a favor'", cuota && cuota.cost === 500, s.canje);
  check("sin monedas: bloqueado 'monedas'", cuota?.blocked === "monedas" && cuota.faltan === 500, cuota);
  const sp = await summ("rider", pasajero);
  check("pasajero NO ve el premio de cuota", !sp.canje.premios.some((p) => p.kind === "cuota"), sp.canje.premios);
  const r0 = await canje("driver", chofer, cuota.id);
  check("canjear sin monedas = no", r0.status === 409, r0);
  const rP = await canje("rider", pasajero, cuota.id);
  check("pasajero no puede canjear premio de chofer", rP.status === 404, rP);
  const rPin = await post("/puntos/driver/canjear", { phone: chofer.phone, pin: "0000", premioId: cuota.id });
  check("PIN malo = no", rPin.status === 404 || rPin.status === 429, rPin);

  await give("driver", chofer.id, 1050);
  const credAntes = await creditBalance(db, chofer.id);
  // Dos toques al mismo tiempo: solo debe pasar uno a la vez y el saldo cuadrar.
  const [a, b] = await Promise.all([canje("driver", chofer, cuota.id), canje("driver", chofer, cuota.id)]);
  check("dos toques a la vez: los dos ok (le alcanza para 2 y el tope es 2 al mes)", a.status === 200 && b.status === 200, [a, b]);
  s = await summ("driver", chofer);
  check("saldo: 1050 − 1000 = 50", s.balance === 50, s.balance);
  check("nivel NO baja al canjear (ganó 1050 → de oro)", s.level === "Vecino de oro" && s.earned === 1050, [s.level, s.earned]);
  check("saldo a favor: +$40 (2 × $20)", (await creditBalance(db, chofer.id)) - credAntes === 40, await creditBalance(db, chofer.id));
  check("movimiento dice el premio", s.moves[0].amount === -500 && /saldo a favor/.test(s.moves[0].premio || ""), s.moves[0]);
  await give("driver", chofer.id, 500);
  const r3 = await canje("driver", chofer, cuota.id);
  check("tope del mes (2) = no", r3.status === 409 && /mes/.test(r3.data.error), r3);
  s = await summ("driver", chofer);
  check("en la lista sale 'ya lo usaste este mes'", s.canje.premios.find((p) => p.id === cuota.id).blocked === "mes");

  // --- Alta de premio de aliado (solo dueño) ---
  const sinPin = await post("/admin/puntos/premios/save", { adminPin: "malo", title: "x", cost: 50, businessId: taller.businessId });
  check("alta de premio sin PIN de dueño = no", sinPin.status === 401 || sinPin.status === 403, sinPin);
  const sinBiz = await post("/admin/puntos/premios/save", { adminPin: ADMIN, title: "Sin negocio", cost: 50 });
  check("premio de aliado sin negocio = no", sinBiz.status === 400, sinBiz);
  const alta = await post("/admin/puntos/premios/save", {
    adminPin: ADMIN, businessId: taller.businessId, title: "<b>Lavado</b> de moto", detail: "De lunes a viernes", cost: 100, audience: "all", monthlyStock: 5,
  });
  check("alta de premio ok", alta.status === 200 && alta.data.id, alta);
  const lista = await post("/admin/puntos/premios/list", { adminPin: ADMIN });
  const pz = lista.data.premios.find((p) => p.id === alta.data.id);
  check("se guarda sin < >", pz && pz.title === "bLavado/b de moto", pz);

  // --- Pasajero canjea con código ---
  await give("rider", pasajero.id, 150);
  let s2 = await summ("rider", pasajero);
  const lav = s2.canje.premios.find((p) => p.id === alta.data.id);
  check("pasajero ve el premio del taller", lav && /Taller prueba/.test(lav.business || "") && !lav.blocked, lav);
  const c1 = await canje("rider", pasajero, lav.id);
  check("canje de aliado: código de 6 números", c1.status === 200 && /^\d{6}$/.test(c1.data.code) && c1.data.minutes === 15, c1);
  s2 = await summ("rider", pasajero);
  check("el código aún NO descuenta (saldo 150) pero reserva (disponible 50)", s2.balance === 150 && s2.canje.available === 50 && s2.canje.codes.length === 1, s2.canje);
  const c2 = await canje("rider", pasajero, lav.id);
  check("no se puede sacar otro con lo reservado", c2.status === 409, c2);

  const mal = await post("/business/puntos/confirmar", { phone: taller.phone, pin: taller.pin, code: "123" });
  check("código corto = no", mal.status === 400, mal);
  const ajeno = await post("/business/puntos/confirmar", { phone: otroNeg.phone, pin: otroNeg.pin, code: c1.data.code });
  check("otro negocio NO puede usar el código", ajeno.status === 404, ajeno);
  const bs = await post("/business/puntos", { phone: taller.phone, pin: taller.pin });
  check("el taller ve su premio", bs.status === 200 && bs.data.premios.some((p) => p.id === lav.id), bs.data);
  const ok = await post("/business/puntos/confirmar", { phone: taller.phone, pin: taller.pin, code: c1.data.code });
  check("taller confirma: ok con nombre de pila, sin teléfono", ok.status === 200 && ok.data.name === "Pasajero" && !JSON.stringify(ok.data).includes(pasajero.phone), ok);
  const otraVez = await post("/business/puntos/confirmar", { phone: taller.phone, pin: taller.pin, code: c1.data.code });
  check("el mismo código no sirve dos veces", otraVez.status === 404, otraVez);
  s2 = await summ("rider", pasajero);
  check("después de confirmar: saldo 50, sin códigos", s2.balance === 50 && s2.canje.codes.length === 0, s2.canje);
  const bs2 = await post("/business/puntos", { phone: taller.phone, pin: taller.pin });
  check("el taller ve 1 canje este mes", Number(bs2.data.canjesMes) === 1, bs2.data);

  // --- Código vencido: no se pierde nada ---
  await give("rider", pasajero.id, 100);
  const c3 = await canje("rider", pasajero, lav.id);
  check("tope del mes del aliado (1 por persona)", c3.status === 409, c3);
  await db.prepare("UPDATE puntos_canjes SET created_at = datetime('now', '-40 days') WHERE owner_type = 'rider' AND owner_id = ?").run(pasajero.id);
  const c4 = await canje("rider", pasajero, lav.id);
  check("mes nuevo: sí deja", c4.status === 200, c4);
  await db.prepare("UPDATE puntos_canjes SET expires_at = datetime('now', '-1 minutes') WHERE code = ? AND status = 'pendiente'").run(c4.data.code);
  s2 = await summ("rider", pasajero);
  check("código vencido: se libera (disponible 150) y no descuenta", s2.balance === 150 && s2.canje.available === 150 && !s2.canje.codes.length, s2.canje);
  const tarde = await post("/business/puntos/confirmar", { phone: taller.phone, pin: taller.pin, code: c4.data.code });
  check("código vencido no se puede confirmar", tarde.status === 404, tarde);

  // --- Pausar el premio: desaparece ---
  await post("/admin/puntos/premios/save", { adminPin: ADMIN, id: lav.id, title: pz.title, cost: 100, active: false });
  s2 = await summ("rider", pasajero);
  check("premio pausado ya no sale", !s2.canje.premios.some((p) => p.id === lav.id));

  // --- Arreglos de la revisión (11-nov) ---
  // Precio vacío: se rechaza (antes quedaba en 10 monedas)
  const vacio = await post("/admin/puntos/premios/save", { adminPin: ADMIN, id: lav.id, title: pz.title, cost: "" });
  check("precio vacío = no (no queda en 10)", vacio.status === 400, vacio);
  const sigue = (await post("/admin/puntos/premios/list", { adminPin: ADMIN })).data.premios.find((p) => p.id === lav.id);
  check("el precio sigue en 100", sigue.cost === 100, sigue);

  // Códigos equivocados: el negocio se frena aunque su PIN sea correcto
  await post("/admin/puntos/premios/save", { adminPin: ADMIN, id: lav.id, title: pz.title, cost: 100, active: true });
  const codigosMalos = [];
  for (let i = 0; i < 9; i++) {
    codigosMalos.push((await post("/business/puntos/confirmar", { phone: otroNeg.phone, pin: otroNeg.pin, code: String(100000 + i) })).status);
  }
  // Ese negocio ya llevaba 1 código malo (la prueba de "otro negocio" de arriba): 7 + 1 = 8.
  check("8 códigos malos y luego se frena (429)", codigosMalos.slice(0, 7).every((x) => x === 404) && codigosMalos.slice(7).every((x) => x === 429), codigosMalos);
  const otroSigue = await post("/business/puntos", { phone: otroNeg.phone, pin: otroNeg.pin });
  check("el negocio frenado igual puede ver su sección (su PIN no se bloquea)", otroSigue.status === 200, otroSigue);

  // Eliminar negocio con premio: ya no falla, y su premio se pausa
  const tallerB = await mkBusiness("9850", "Taller borrar");
  const pzB = await post("/admin/puntos/premios/save", { adminPin: ADMIN, businessId: tallerB.businessId, title: "Premio para borrar", cost: 50 });
  await give("rider", pasajero.id, 50);
  const cB = await canje("rider", pasajero, pzB.data.id);
  await post("/business/puntos/confirmar", { phone: tallerB.phone, pin: tallerB.pin, code: cB.data.code });
  const del = await post(`/admin/businesses/${tallerB.businessId}/delete`, { adminPin: ADMIN });
  check("eliminar negocio con premio y canje = ok", del.status === 200, del);
  const pzBorr = (await post("/admin/puntos/premios/list", { adminPin: ADMIN })).data.premios.find((p) => p.id === pzB.data.id);
  check("su premio queda pausado", pzBorr && pzBorr.active === 0, pzBorr);

  // Eliminar pasajero con monedas y viaje completado: ya no falla
  const pBorrar = await mkRider("9860", "Pasajero borrar");
  const r1 = await fullRide(pBorrar, chofer);
  check("viaje completado (para borrar)", r1.status === 200, r1);
  const del2 = await post(`/admin/riders/${pBorrar.id}/delete`, { adminPin: ADMIN, forceDeleteConfirmedTestTrips: 1 });
  check("eliminar pasajero con monedas = ok", del2.status === 200, del2);
  const quedan = await db.prepare("SELECT COUNT(*) AS n FROM puntos_movimientos WHERE owner_type = 'rider' AND owner_id = ?").get(pBorrar.id);
  check("sus monedas se quedan guardadas (cuadran con la blockchain)", Number(quedan.n) > 0, quedan);

  // Tope por pareja: aunque el pasajero ya llegó a su tope del día, el chofer
  // no sigue ganando con ese mismo pasajero
  const amigo = await mkRider("9870", "Amigo tope");
  const chofer2 = await mkDriver("9880");
  for (let i = 0; i < 10; i++) {
    await db.prepare("INSERT INTO puntos_movimientos (owner_type, owner_id, kind, amount) VALUES ('rider', ?, 'viaje', 10)").run(amigo.id);
  }
  const ganas = [];
  for (let i = 0; i < 4; i++) ganas.push((await fullRide(amigo, chofer2)).data?.coinsEarned);
  check("chofer: 3 viajes con el mismo pasajero y ya no gana (aunque el pasajero esté en su tope)", ganas.join(",") === "10,10,10,0", ganas);

  // --- 2 minutos y 300 metros (con los números de verdad, no los de prueba) ---
  const { viajeNoValido, awardRide, repasoPuntos } = require("../puntos");
  const MIN = { seg: 120, metros: 300 };
  const fin = "2026-11-11 15:00:00", finMs = Date.parse("2026-11-11T15:00:00Z");
  const base = { completed_at: fin, start_lat: 20.2071, start_lng: -89.2809 };
  check("viaje de 3 min y 1 km = sí", viajeNoValido({ ...base, started_at_ms: finMs - 180000, end_lat: 20.2161, end_lng: -89.2809 }, MIN) === null);
  check("viaje de 90 segundos = no", viajeNoValido({ ...base, started_at_ms: finMs - 90000, end_lat: 20.2161, end_lng: -89.2809 }, MIN) === "corto");
  check("viaje de 3 min pero la moto no se movió (150 m) = no", viajeNoValido({ ...base, started_at_ms: finMs - 180000, end_lat: 20.20845, end_lng: -89.2809 }, MIN) === "cerca");
  check("sin ubicación de la moto = no", viajeNoValido({ ...base, started_at_ms: finMs - 180000, end_lat: null, end_lng: null }, MIN) === "sin_ubicacion");

  // Con el servidor: un viaje de 10 segundos sin moverse no da monedas; uno de
  // 3 min y 1 km sí. Se llama awardRide aquí mismo con los mínimos de verdad.
  const pReal = await mkRider("9890", "Pasajero real");
  const chofer3 = await mkDriver("9891");
  const rr = await fullRide(pReal, chofer3);
  const rideId = (await db.prepare("SELECT id FROM rides WHERE rider_phone = ? ORDER BY id DESC LIMIT 1").get(pReal.phone)).id;
  await db.prepare("DELETE FROM puntos_movimientos WHERE ride_id = ?").run(rideId);
  process.env.PUNTOS_VIAJE_MIN_SEG = "120";
  process.env.PUNTOS_VIAJE_MIN_METROS = "300";
  await db.prepare("UPDATE rides SET started_at_ms = ?, start_lat = 20.2071, start_lng = -89.2809, end_lat = 20.2072, end_lng = -89.2809, completed_at = datetime('now') WHERE id = ?").run(Date.now() - 10000, rideId);
  const g1 = await awardRide(db, rideId);
  check("viaje de 10 s sin moverse = 0 monedas", g1.rider === 0 && g1.driver === 0, g1);
  check("y queda marcado como revisado", (await db.prepare("SELECT puntos_revisado FROM rides WHERE id = ?").get(rideId)).puntos_revisado === 1);
  await db.prepare("UPDATE rides SET started_at_ms = ?, end_lat = 20.2161, puntos_revisado = 0, completed_at = datetime('now', '-10 minutes') WHERE id = ?").run(Date.now() - 13 * 60000, rideId);
  // El repaso de cada hora lo recoge (falló algo al terminar → se queda en 0)
  const nRep = await repasoPuntos(db);
  const g2 = await db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS m FROM puntos_movimientos WHERE ride_id = ?").get(rideId);
  check("repaso: viaje de 3 min y 1 km da monedas a los dos (10 + 10)", nRep >= 1 && Number(g2.n) === 2 && Number(g2.m) === 20, [nRep, g2, rr.status]);
  check("el repaso no paga dos veces", (await repasoPuntos(db)) === 0);
  process.env.PUNTOS_VIAJE_MIN_SEG = "0";
  process.env.PUNTOS_VIAJE_MIN_METROS = "0";

  // --- Cupo del mes: dos personas a la vez por el ÚLTIMO premio → solo uno ---
  const tallerC = await mkBusiness("9892", "Taller cupo");
  const pzC = await post("/admin/puntos/premios/save", { adminPin: ADMIN, businessId: tallerC.businessId, title: "Último del cupo", cost: 50, monthlyStock: 1 });
  const pA = await mkRider("9893", "Cupo A"), pB = await mkRider("9894", "Cupo B");
  await give("rider", pA.id, 50); await give("rider", pB.id, 50);
  const [ca, cb] = await Promise.all([canje("rider", pA, pzC.data.id), canje("rider", pB, pzC.data.id)]);
  check("cupo de 1: dos a la vez → uno sí y uno no", [ca.status, cb.status].sort().join(",") === "200,409", [ca, cb]);

  // Lo público no trae teléfonos ni PIN
  const txt = JSON.stringify([s, s2]);
  check("no se filtran teléfonos/PIN", !txt.includes(taller.phone) && !txt.includes(pasajero.phone) && !txt.includes(String(chofer.pin)));

  await db.close();
  console.log(`\n${pass} bien, ${fail} mal`);
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => { console.error(e); try { await db.close(); } catch {} process.exit(1); });
