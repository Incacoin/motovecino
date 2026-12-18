// Prueba (11-nov-2026) de las Monedas MotoVecino, parte 1 (puntos.js):
//  - al completar un viaje de moto, pasajero y chofer ganan 10; taxi 30
//  - el mismo viaje no paga dos veces
//  - cuentas de prueba no ganan; mismo teléfono pasajero/chofer no gana
//  - tope por pareja (3 al día) y por persona (10 al día)
//  - saldo con PIN malo = no autorizado; no se filtran teléfonos
// Necesita la copia corriendo con PUNTOS_ACTIVOS=1.
//   BASE=http://localhost:3077 node tools/test-puntos.js
const path = require("node:path");
process.loadEnvFile(path.join(__dirname, "..", ".env"));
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
    console.log("✗", label, extra !== undefined ? JSON.stringify(extra).slice(0, 300) : "");
  }
}
async function api(method, url, body) {
  const res = await fetch(BASE + "/api" + url, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}
const post = (u, b) => api("POST", u, b);
const stamp = String(Date.now()).slice(-6);
const phone = (p) => `${p}0${stamp}`.slice(0, 10);

async function mkDriver(tag, vehicleType) {
  const r = await post("/admin/drivers", { adminPin: ADMIN, name: `Puntos ${tag} ${stamp}`, phone: phone(tag), acceptedLegal: true, vehicleType });
  if (r.status !== 201 && r.status !== 200) throw new Error("no se creó chofer " + JSON.stringify(r.data));
  return r.data;
}
// Directo en la base (como test-puntos-premios): así no gasta el límite de
// 20 registros por hora que ya usan las otras pruebas de `npm test`.
const db = require("../db");
async function mkRider(tag, ph) {
  const pin = String(10000000 + Math.floor(Math.random() * 89999999)); // PIN único (la tabla no deja repetidos)
  const p = ph || phone(tag);
  const r = await db.prepare("INSERT INTO riders (name, phone, pin, city) VALUES (?, ?, ?, 'tekax')").run(`Pasajero ${tag}`, p, pin);
  return { id: Number(r.lastInsertRowid), name: `Pasajero ${tag}`, phone: p, pin };
}

// Pide, acepta, llega, inicia y completa un viaje. Regresa la respuesta de "completar".
async function fullRide(rider, driver, type = "moto") {
  const price = type === "taxi" ? 120 : 25;
  const ride = await post("/rides", {
    rider_phone: rider.phone, rider_pin: rider.pin, pickup_lat: T.lat, pickup_lng: T.lng,
    dest_lat: T.lat + 0.01, dest_lng: T.lng, ride_type: type, offer_price: price,
  });
  if (ride.status !== 201) return { step: "pedir", ...ride };
  const id = ride.data.id;
  const D = { driverId: driver.id, pin: driver.pin };
  const acc = await post(`/rides/${id}/accept`, type === "taxi" ? { ...D, agreedPrice: price } : D);
  if (acc.status !== 200) return { step: "aceptar", ...acc };
  await post(`/rides/${id}/arrived`, D);
  await post(`/rides/${id}/start`, D);
  const comp = await post(`/rides/${id}/complete`, type === "taxi" ? { ...D, agreedPrice: price } : D);
  return { ...comp, id };
}

const riderCoins = (r) => post("/puntos/rider", { phone: r.phone, pin: r.pin });
const driverCoins = (d) => post("/puntos/driver", { phone: d.phone, pin: d.pin });

async function main() {
  const moto = await mkDriver("961", "moto");
  const taxi = await mkDriver("962", "taxi");
  const rider = await mkRider("963");

  // Al empezar: activo y en cero
  const s0 = await riderCoins(rider);
  check("saldo inicial 0 y activo", s0.status === 200 && s0.data.active === true && s0.data.balance === 0, s0);
  check("nivel inicial Vecino", s0.data.level === "Vecino" && s0.data.nextAt === 300, s0.data);

  // Viaje de moto: +10 cada uno
  const c1 = await fullRide(rider, moto);
  check("completar moto", c1.status === 200, c1);
  check("chofer ve +10 al completar", c1.data?.coinsEarned === 10, c1.data);
  const s1 = await riderCoins(rider);
  check("pasajero tiene 10", s1.data.balance === 10, s1.data);
  const d1 = await driverCoins(moto);
  check("chofer tiene 10", d1.data.balance === 10, d1.data);
  check("movimiento dice moto", d1.data.moves?.[0]?.rideType === "moto" && d1.data.moves[0].amount === 10, d1.data.moves);
  check("no se filtran teléfonos", !JSON.stringify(s1.data).includes(moto.phone) && !JSON.stringify(d1.data).includes(rider.phone));

  // Completar otra vez el mismo viaje no paga dos veces
  const again = await post(`/rides/${c1.id}/complete`, { driverId: moto.id, pin: moto.pin });
  check("re-completar = rechazado", again.status !== 200, again);
  check("sigue en 10", (await riderCoins(rider)).data.balance === 10);

  // Taxi: +20 cada uno
  const c2 = await fullRide(rider, taxi, "taxi");
  check("completar taxi", c2.status === 200 && c2.data.coinsEarned === 20, c2);
  check("pasajero tiene 30", (await riderCoins(rider)).data.balance === 30);
  check("taxista tiene 20", (await driverCoins(taxi)).data.balance === 20);

  // PIN malo
  const bad = await post("/puntos/rider", { phone: rider.phone, pin: "000000" });
  check("PIN malo = 404", bad.status === 404, bad);
  const empty = await post("/puntos/driver", {});
  check("sin datos = 400", empty.status === 400, empty);

  // Tope por pareja: mismo pasajero + mismo moto, 3 al día (ya lleva 1)
  await fullRide(rider, moto);
  await fullRide(rider, moto);
  const c5 = await fullRide(rider, moto);
  check("4o viaje con el mismo chofer: completa pero sin monedas", c5.status === 200 && c5.data.coinsEarned === 0, c5.data);
  check("pasajero 50 (tope pareja)", (await riderCoins(rider)).data.balance === 50);

  // Tope por persona: 10 viajes con monedas al día (ya lleva 4: 3 moto + 1 taxi)
  const extras = [];
  for (const tag of ["964", "965"]) extras.push(await mkDriver(tag, "moto"));
  extras.push(taxi);
  let n = 0;
  for (const d of extras) for (let i = 0; i < 3; i++) { const r = await fullRide(rider, d, d === taxi ? "taxi" : "moto"); if (r.status === 200) n++; }
  const sCap = await riderCoins(rider);
  check("9 viajes más completados", n === 9, n);
  check("pasajero llegó a 10 viajes con monedas", sCap.data.todayTrips === 10, sCap.data);
  // 50 + 6 motos nuevas (+60); los 3 taxis ya pasan del tope → 0
  check("tope diario respetado: 110", sCap.data.balance === 110, sCap.data);

  // Cuenta de prueba: no gana
  const testRider = await mkRider("966");
  const lr = await post("/admin/riders/list", { adminPin: ADMIN });
  const trow = (lr.data?.riders || lr.data || []).find?.((x) => x.phone === testRider.phone);
  if (trow) await post(`/admin/riders/${trow.id}/test-account`, { adminPin: ADMIN, esPrueba: true });
  const freshMoto = await mkDriver("967", "moto");
  const ct = await fullRide(testRider, freshMoto);
  check("pasajero de prueba: completa", ct.status === 200, ct);
  check("pasajero de prueba no gana", trow && (await riderCoins(testRider)).data.balance === 0, trow);
  check("y el chofer tampoco en ese viaje", (await driverCoins(freshMoto)).data.balance === 0);

  // Mismo teléfono pasajero/chofer: no gana
  const selfRider = await mkRider("self", freshMoto.phone);
  const cs = await fullRide(selfRider, freshMoto);
  check("viaje consigo mismo: completa", cs.status === 200, cs);
  check("viaje consigo mismo: sin monedas", (await driverCoins(freshMoto)).data.balance === 0);

  console.log(`\n${pass} bien, ${fail} mal`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
