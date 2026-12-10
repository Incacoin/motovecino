// «Tu chofer ya llegó» (10-dic-2026): «Ya voy» del pasajero y «Avisar otra
// vez» del chofer, por la conexión en vivo. NUNCA contra producción.
//   BASE=http://localhost:3077 node tools/test-ya-llego.js
const path = require("node:path");
const WebSocket = require("ws");
process.loadEnvFile(path.join(__dirname, "..", ".env"));

const BASE = process.env.BASE || "http://localhost:3077";
if (!/^https?:\/\/(localhost|127\.0\.0\.1)[:/]/.test(BASE)) throw new Error("Esto solo se corre en localhost: " + BASE);
const ADMIN = process.env.ADMIN_PIN;
const TEKAX = { lat: 20.2071, lng: -89.2809 };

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
  const res = await fetch(BASE + "/api" + url, { method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": "10.77.0.41" }, body: JSON.stringify(body) });
  // Dirección propia: así no gasta el tope de registros/intentos de las otras pruebas.
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}
function socket(query) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${BASE.replace("http", "ws")}/ws?${query}`);
    ws.msgs = [];
    ws.on("message", (raw) => ws.msgs.push(JSON.parse(raw.toString())));
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(ws, type, ms = 3000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const m = ws.msgs.find((x) => x.type === type);
    if (m) return m;
    await sleep(50);
  }
  return null;
}
const count = (ws, type) => ws.msgs.filter((m) => m.type === type).length;

const stamp = String(Date.now()).slice(-6);
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

async function main() {
  const d = await post("/admin/drivers", { adminPin: ADMIN, name: `Llego Prueba ${stamp}`, phone: `99944${stamp}`.slice(0, 10), vehicle: "Prueba", acceptedLegal: true, vehicleType: "moto", photo: PNG });
  check("alta chofer", d.status === 201 && d.data.pin, d);
  const drv = d.data;
  const reg = await post("/riders/register", { name: "Pasajera Llego", phone: `98844${stamp}`.slice(0, 10) });
  check("registro pasajero", reg.status === 201, reg);
  const rider = reg.data;

  const dws = await socket(`role=driver&driverId=${drv.id}&pin=${drv.pin}`);
  dws.send(JSON.stringify({ type: "location", lat: TEKAX.lat + 0.001, lng: TEKAX.lng }));
  dws.send(JSON.stringify({ type: "status", status: "disponible" }));
  await sleep(500);

  const ride = await post("/rides", {
    rider_phone: rider.phone, rider_pin: rider.pin, pickup_lat: TEKAX.lat, pickup_lng: TEKAX.lng,
    dest_lat: TEKAX.lat + 0.01, dest_lng: TEKAX.lng, ride_type: "moto", offer_price: 17,
  });
  check("pedir viaje", ride.status === 201, ride);
  const R = ride.data;
  const rws = await socket(`role=rider&rideId=${R.id}&t=${R.share_token}`);
  const acc = await post(`/rides/${R.id}/accept`, { driverId: drv.id, pin: drv.pin });
  check("aceptar", acc.status === 200, acc);
  await waitFor(rws, "ride_accepted");

  // Antes de «Ya llegué» no hace nada ni el «Ya voy» ni el «Avisar otra vez».
  rws.send(JSON.stringify({ type: "coming" }));
  dws.send(JSON.stringify({ type: "nudge" }));
  await sleep(700);
  check("«Ya voy» antes de llegar: el chofer no recibe nada", count(dws, "rider_coming") === 0);
  check("«Avisar otra vez» antes de llegar: el pasajero no recibe nada", count(rws, "driver_nudge") === 0 && count(dws, "nudge_sent") === 0);

  const arr = await post(`/rides/${R.id}/arrived`, { driverId: drv.id, pin: drv.pin });
  check("llegué", arr.status === 200, arr);
  check("pasajero recibe «llegó»", !!(await waitFor(rws, "status_change")));

  dws.send(JSON.stringify({ type: "nudge" }));
  const nudge = await waitFor(rws, "driver_nudge");
  check("«Avisar otra vez» le llega al pasajero", !!nudge, rws.msgs.map((m) => m.type));
  check("el chofer sabe que se mandó", !!(await waitFor(dws, "nudge_sent")));
  dws.send(JSON.stringify({ type: "nudge" }));
  const wait = await waitFor(dws, "nudge_wait");
  check("segundo aviso seguido: se pide esperar", wait && wait.payload.inMs > 0 && wait.payload.inMs <= 30000, wait);
  await sleep(300);
  check("segundo aviso seguido: NO le vuelve a sonar al pasajero", count(rws, "driver_nudge") === 1, count(rws, "driver_nudge"));

  rws.send(JSON.stringify({ type: "coming" }));
  const coming = await waitFor(dws, "rider_coming");
  check("«Ya voy» le llega al chofer", coming && coming.payload.rideId === R.id, coming);
  for (let i = 0; i < 5; i++) rws.send(JSON.stringify({ type: "coming" }));
  await sleep(700);
  check("«Ya voy» apretado muchas veces: al chofer le llega una sola vez", count(dws, "rider_coming") === 1, count(dws, "rider_coming"));

  // Alguien con un token falso no se puede conectar al viaje.
  const bad = new WebSocket(`${BASE.replace("http", "ws")}/ws?role=rider&rideId=${R.id}&t=malo`);
  const code = await new Promise((r) => bad.on("close", (c) => r(c)));
  check("token falso: se cierra la conexión", code === 4004, code);

  const st = await post(`/rides/${R.id}/start`, { driverId: drv.id, pin: drv.pin });
  check("iniciar viaje", st.status === 200, st);
  const before = count(dws, "rider_coming");
  rws.send(JSON.stringify({ type: "coming" }));
  await sleep(500);
  check("«Ya voy» con el viaje ya iniciado: no hace nada", count(dws, "rider_coming") === before);
  await post(`/rides/${R.id}/complete`, { driverId: drv.id, pin: drv.pin });

  dws.close();
  rws.close();
  console.log(fail ? `NO: ${fail} fallaron, ${pass} bien` : `Todo bien (${pass})`);
}

main()
  .catch((e) => { fail++; console.log("✗ error:", e.message); })
  .finally(() => process.exit(fail ? 1 : 0));
