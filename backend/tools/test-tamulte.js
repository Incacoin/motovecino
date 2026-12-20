// Prueba de Tamulté de las Sabanas, Tabasco (19-dic-2026): un mes sin costo.
// - El municipio se reconoce y su registro de choferes está abierto.
// - Tarifa por persona: $8 dentro, $15 a los pueblitos (2.5 km o más), hasta 5.
// - El pasajero paga como en Yucatán: precio + $2 de servicio. Hasta
//   feeFreeUntil el chofer se queda con los $2 (no debe nada); después los debe.
// - Tekax sigue igual ($2), y Tamulté y Tekax no se cruzan viajes.
//   BASE=http://localhost:3077 node tools/test-tamulte.js
const path = require("node:path");
process.loadEnvFile(path.join(__dirname, "..", ".env"));
const BASE = process.env.BASE || "http://localhost:3077";
if (!/^https?:\/\/(localhost|127\.0\.0\.1)[:/]/.test(BASE)) throw new Error("Esto solo se corre en localhost: " + BASE);
const ADMIN = process.env.ADMIN_PIN;
const { serviceFeeFor, semaforoFor, cityMinOffer, getCityById, feeFreeSqlCond, notFeeFreeSql, isFeeFreeRide } = require("../cities");
// Después del 20-ene-2027 la prueba ya terminó: lo que depende de "hoy" se
// revisa al revés (cuota $2) para que npm test no se quede en "NO subir".
const EN_PRUEBA = serviceFeeFor("tamulte") === 0;
const FEE = EN_PRUEBA ? 0 : 2;
const { rideFee } = require("../fees");
const { driverEarnings } = require("../earnings");

const C = { lat: 18.15883, lng: -92.78389 }; // villa de Tamulté
const ESTANCIA = { lat: 18.1354, lng: -92.7609 }; // La Estancia / Miramar (~3.6 km)
const T = { lat: 20.2071, lng: -89.2809 }; // Tekax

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
  // Dirección propia: así no gasta el tope de registros/intentos que comparten
  // las demás pruebas (si no, «mantenimiento», la última, se queda sin cupo → 429).
  const res = await fetch(BASE + "/api" + url, { method, headers: { "Content-Type": "application/json", "X-Forwarded-For": "10.77.0.61" }, body: body ? JSON.stringify(body) : undefined });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}
const post = (u, b) => api("POST", u, b);
const stamp = String(Date.now()).slice(-6);

function unitChecks() {
  const tam = getCityById("tamulte");
  check("Tamulté existe en cities.js", !!tam && tam.feeFreeUntil === "2027-01-21 06:00:00");
  // Semáforo del viaje (20-dic): Ticul y los chicos 1/2 km; Tamulté 1.2/3 km.
  const sT = semaforoFor("ticul"), sM = semaforoFor("tamulte"), sX = semaforoFor(null), sZ = semaforoFor("no-existe");
  check("semáforo Ticul 1 km / 2 km", sT.cercaKm === 1 && sT.lejosKm === 2, sT);
  check("semáforo Tamulté 1.2 km / 3 km", sM.cercaKm === 1.2 && sM.lejosKm === 3, sM);
  check("semáforo sin municipio = 1 / 2", sX.cercaKm === 1 && sX.lejosKm === 2 && sZ.cercaKm === 1 && sZ.lejosKm === 2, [sX, sZ]);
  // Cuota por fecha (texto UTC, como created_at).
  check("cuota $0 dentro de la prueba", serviceFeeFor("tamulte", "2027-01-21 05:59:59") === 0);
  check("cuota $2 al terminar la prueba", serviceFeeFor("tamulte", "2027-01-21 06:00:00") === 2);
  check("cuota $2 después", serviceFeeFor("tamulte", "2027-03-01 12:00:00") === 2);
  check("fecha con T también sirve", serviceFeeFor("tamulte", "2027-01-10T10:00:00.000Z") === 0);
  check("Tekax siempre $2", serviceFeeFor("tekax", "2026-12-25 10:00:00") === 2 && serviceFeeFor("tekax") === 2);
  check("sin municipio = $2 (nunca regala)", serviceFeeFor(undefined) === 2 && serviceFeeFor(null, "2026-12-25 10:00:00") === 2 && serviceFeeFor("no-existe") === 2);
  // Lo que debe el chofer por viaje.
  check("rideFee Tamulté en prueba = 0", rideFee({ ride_type: "moto", city: "tamulte", created_at: "2026-12-25 10:00:00" }) === 0);
  check("rideFee Tamulté después = 2", rideFee({ ride_type: "moto", city: "tamulte", created_at: "2027-02-01 10:00:00" }) === 2);
  check("rideFee fila sin city = 2", rideFee({ ride_type: "moto" }) === 2);
  check("rideFee Tekax = 2", rideFee({ ride_type: "moto", city: "tekax", created_at: "2026-12-25 10:00:00" }) === 2);
  check("rideFee premio Monedas sigue en 0", rideFee({ ride_type: "moto", city: "tekax", sin_cuota: 1 }) === 0);
  // Lo que gana el chofer.
  check("en la prueba se queda con los $2: gana $42 de $42", driverEarnings({ ride_type: "moto", city: "tamulte", created_at: "2026-12-25 10:00:00", agreed_price: 42 }) === 42);
  check("después: gana $40 de $42", driverEarnings({ ride_type: "moto", city: "tamulte", created_at: "2027-02-01 10:00:00", agreed_price: 42 }) === 40);
  check("Tekax: gana $15 de $17", driverEarnings({ ride_type: "moto", city: "tekax", created_at: "2026-12-25 10:00:00", agreed_price: 17 }) === 15);
  // Mínimos (la prueba corre antes del 21-ene-2027, así que cuota $0).
  if (EN_PRUEBA) {
    check("mínimo 1 persona corto = $8 + $2", cityMinOffer(tam, 1, 0, 1) === 10);
    check("mínimo 5 personas corto = $40 + $2", cityMinOffer(tam, 5, 0, 1) === 42);
    check("mínimo a los pueblitos = $15 c/u + $2", cityMinOffer(tam, 2, 0, 3.6) === 32);
  }
  check("Tekax mínimo sigue en $17", cityMinOffer(getCityById("tekax"), 1, 0, 1) === 17);
  const cond = feeFreeSqlCond();
  check("condición SQL solo con Tamulté", cond === "(city = 'tamulte' AND created_at < '2027-01-21 06:00:00')", cond);
  check("filtro de premios con alias", notFeeFreeSql("x.") === " AND NOT ((x.city = 'tamulte' AND x.created_at < '2027-01-21 06:00:00'))", notFeeFreeSql("x."));
  check("viaje de la prueba no da premios", isFeeFreeRide({ city: "tamulte", created_at: "2026-12-25 10:00:00" }) === true);
  check("viaje después sí", isFeeFreeRide({ city: "tamulte", created_at: "2027-02-01 10:00:00" }) === false);
  check("Tekax sí da premios", isFeeFreeRide({ city: "tekax", created_at: "2026-12-25 10:00:00" }) === false);
  check("sin datos no se excluye", isFeeFreeRide({ city: "tamulte" }) === false && isFeeFreeRide(null) === false);
  // El precio del pasajero no cambia al terminar la prueba (siempre lleva los $2).
  check("el mínimo del pasajero no depende de la prueba", cityMinOffer(tam, 1, 0, 1) === 10);
}

async function main() {
  unitChecks();

  const res = await api("GET", `/cities/resolve?lat=${C.lat}&lng=${C.lng}`);
  const o = res.data && res.data.cityOffer;
  check("Tamulté se reconoce", res.data.city === "tamulte" && res.data.zone === "in" && res.data.label === "Tamulté", res.data);
  check("Tamulté: registro abierto", res.data.inService === true, res.data);
  check("Tamulté: $8 por persona + $2 de servicio, hasta 5", o && o.minOffer === 8 && o.serviceFee === 2 && o.maxAdults === 5 && o.maxChildren === 0 && o.minOfferLong === 15, o);
  const est = await api("GET", `/cities/resolve?lat=${ESTANCIA.lat}&lng=${ESTANCIA.lng}`);
  check("La Estancia es Tamulté", est.data.city === "tamulte" && est.data.zone === "in", est.data);
  const lejos = await api("GET", "/cities/resolve?lat=18.2200&lng=-92.7839"); // ~6.8 km al norte
  check("a 6.8 km ya no es Tamulté", lejos.data.city !== "tamulte", lejos.data);
  const tk = await api("GET", `/cities/resolve?lat=${T.lat}&lng=${T.lng}`);
  check("Tekax sigue con cuota $2", tk.data.city === "tekax" && tk.data.cityOffer && tk.data.cityOffer.serviceFee === 2, tk.data);

  const login = await post("/admin/login", { adminPin: ADMIN, adminZone: "tamulte" });
  check("el dueño ve el cajón Tamulté", login.status === 200 && login.data.city === "tamulte" && login.data.zones.some((z) => z.id === "tamulte"), login.data);
  const zs = login.data.zones || [];
  check("selector por estado: Tamulté en Tabasco, Tekax en Yucatán", zs.find((z) => z.id === "tamulte")?.state === "Tabasco" && zs.find((z) => z.id === "tekax")?.state === "Yucatán", zs);
  const mc = await post("/admin/drivers", { adminPin: ADMIN, adminZone: "tamulte", name: `Moto Tamulte ${stamp}`, phone: `93200${stamp}`.slice(0, 10), acceptedLegal: true, vehicleType: "moto" });
  check("alta de mototaxista en Tamulté", mc.status === 201 || mc.status === 200, mc);
  const moto = mc.data;
  const mt = (await post("/admin/drivers", { adminPin: ADMIN, name: `Moto Tekax T${stamp}`, phone: `93300${stamp}`.slice(0, 10), acceptedLegal: true, vehicleType: "moto" })).data;
  const reg = await post("/riders/register", { name: "Pasajero Tamulte", phone: `93400${stamp}`.slice(0, 10) });
  const R = { rider_phone: reg.data.phone, rider_pin: reg.data.pin };
  const dest = { dest_lat: C.lat + 0.005, dest_lng: C.lng }; // ~0.55 km

  const low = await post("/rides", { ...R, pickup_lat: C.lat, pickup_lng: C.lng, ...dest, ride_type: "moto", offer_price: 9 });
  check("Tamulté: menos del mínimo no", low.status === 400, low);
  const six = await post("/rides", { ...R, pickup_lat: C.lat, pickup_lng: C.lng, ...dest, ride_type: "moto", passengers: 6, offer_price: 60 });
  check("Tamulté: 6 personas no", six.status === 400, six);
  const lowFar = await post("/rides", { ...R, pickup_lat: C.lat, pickup_lng: C.lng, dest_lat: ESTANCIA.lat, dest_lng: ESTANCIA.lng, ride_type: "moto", offer_price: 16 });
  check("a La Estancia menos de $15 no", lowFar.status === 400, lowFar);
  const r = await post("/rides", { ...R, pickup_lat: C.lat, pickup_lng: C.lng, ...dest, ride_type: "moto", passengers: 5, offer_price: 42 });
  check("Tamulté: 5 personas por $42", r.status === 201 && r.data.city === "tamulte", r.data);

  const fromTekax = await post(`/rides/${r.data.id}/accept`, { driverId: mt.id, pin: mt.pin });
  check("un mototaxi de Tekax no toma viajes de Tamulté", fromTekax.status >= 400, fromTekax);
  const acc = await post(`/rides/${r.data.id}/accept`, { driverId: moto.id, pin: moto.pin });
  check("el mototaxista de Tamulté acepta", acc.status === 200, acc);
  await post(`/rides/${r.data.id}/arrived`, { driverId: moto.id, pin: moto.pin });
  await post(`/rides/${r.data.id}/start`, { driverId: moto.id, pin: moto.pin });
  const done = await post(`/rides/${r.data.id}/complete`, { driverId: moto.id, pin: moto.pin });
  check("en la prueba gana los $42 completos", done.status === 200 && done.data.todayEarned === 42 - FEE, done.data);

  const fees = await post(`/admin/drivers/${moto.id}/pending-fees`, { adminPin: ADMIN, adminZone: "tamulte" });
  check("le debe la cuota de hoy a MotoVecino", fees.status === 200 && fees.data.count === 1 && fees.data.amount === FEE, fees.data);
  const list = await post("/admin/drivers/list", { adminPin: ADMIN, adminZone: "tamulte" });
  const row = Array.isArray(list.data) ? list.data.find((d) => d.id === moto.id) : null;
  check("lista de choferes: pendiente = cuota de hoy", row && Number(row.pending_fee_amount) === FEE && Number(row.pending_rides) === 1, row);
  const prof = await post("/drivers/profile", { phone: moto.phone, pin: moto.pin });
  check("perfil del chofer: cuota de hoy", prof.status === 200 && prof.data.serviceFee === FEE && prof.data.pendingRidesAmount === FEE, prof.data);
  check("perfil del chofer de Tamulté: semáforo 1.2 / 3 km", prof.data?.semaforo?.cercaKm === 1.2 && prof.data?.semaforo?.lejosKm === 3, prof.data?.semaforo);

  const stats = await post("/admin/stats", { adminPin: ADMIN, adminZone: "tamulte" });
  const t = stats.data && stats.data.trial;
  check("contador de la meta en el Inicio", t && t.goalDrivers === 20 && t.goalRides === 200 && t.drivers >= 1 && t.rides >= (EN_PRUEBA ? 1 : 0), t);
  const statsTk = await post("/admin/stats", { adminPin: ADMIN, adminZone: "tekax" });
  check("Tekax no tiene contador", statsTk.status === 200 && statsTk.data.trial === null, statsTk.data && statsTk.data.trial);

  const rt = await post("/rides", { ...R, pickup_lat: T.lat, pickup_lng: T.lng, dest_lat: T.lat + 0.01, dest_lng: T.lng, ride_type: "moto", offer_price: 17 });
  const fromTam = await post(`/rides/${rt.data.id}/accept`, { driverId: moto.id, pin: moto.pin });
  check("el de Tamulté no toma viajes de Tekax", fromTam.status >= 400, fromTam);
  const acT = await post(`/rides/${rt.data.id}/accept`, { driverId: mt.id, pin: mt.pin });
  await post(`/rides/${rt.data.id}/arrived`, { driverId: mt.id, pin: mt.pin });
  await post(`/rides/${rt.data.id}/start`, { driverId: mt.id, pin: mt.pin });
  const doneT = await post(`/rides/${rt.data.id}/complete`, { driverId: mt.id, pin: mt.pin });
  check("Tekax sigue: gana $15 de $17", acT.status === 200 && doneT.status === 200 && doneT.data.todayEarned === 15, doneT.data);
  const feesT = await post(`/admin/drivers/${mt.id}/pending-fees`, { adminPin: ADMIN });
  check("Tekax sigue: debe $2", feesT.status === 200 && feesT.data.amount === 2, feesT.data);
  const profT = await post("/drivers/profile", { phone: mt.phone, pin: mt.pin });
  check("perfil del chofer de Tekax: semáforo 1 / 2 km", profT.data?.semaforo?.cercaKm === 1 && profT.data?.semaforo?.lejosKm === 2, profT.data?.semaforo);

  console.log(`\n${fail ? "✗" : "✓"} ${pass} bien, ${fail} mal`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error("✗ La prueba se cayó:", e); process.exit(1); });
