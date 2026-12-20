// Cancelar con el chofer cerca (19-dic-2026, ver rides.js /cancel y riderBlock.js):
// si el pasajero cancela cuando su chofer ya está a 500 m o menos (o ya llegó),
// cuenta como falta, el chofer se entera y sale en el panel. NUNCA contra producción.
//   BASE=http://localhost:3077 node tools/test-cancela-cerca.js
const path = require("node:path");
const fs = require("node:fs");
const WebSocket = require("ws");
const envFile = path.join(__dirname, "..", ".env");
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
const BASE = process.env.BASE || "http://localhost:3077";
if (!/^https?:\/\/(localhost|127\.0\.0\.1)[:/]/.test(BASE)) throw new Error("Esto solo se corre en localhost: " + BASE);
const ADMIN = process.env.ADMIN_PIN;
const db = require("../db");

const TEKAX = { lat: 20.2071, lng: -89.2809 };
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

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
  // Dirección propia: no gasta los límites que comparten las demás pruebas.
  const res = await fetch(BASE + "/api" + url, { method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": "10.77.0.52" }, body: JSON.stringify(body || {}) });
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
async function waitFor(ws, type, pred = () => true, ms = 3000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const m = ws.msgs.find((x) => x.type === type && pred(x));
    if (m) return m;
    await sleep(50);
  }
  return null;
}

const stamp = String(Date.now()).slice(-6);
const creados = { riders: [], drivers: [] };
const sockets = [];

async function main() {
  const mkDriver = async (n) => {
    const r = await post("/admin/drivers", { adminPin: ADMIN, name: `Chofer Cerca ${n} ${stamp}`, phone: `9978${n}${stamp}`.slice(0, 10), vehicle: "Prueba", acceptedLegal: true, vehicleType: "moto", photo: PNG });
    check(`alta chofer ${n}`, r.status === 201, r);
    creados.drivers.push(r.data.id);
    const ws = await socket(`role=driver&driverId=${r.data.id}&pin=${r.data.pin}`);
    sockets.push(ws);
    ws.send(JSON.stringify({ type: "location", lat: TEKAX.lat + 0.001, lng: TEKAX.lng }));
    ws.send(JSON.stringify({ type: "status", status: "disponible" }));
    return { ...r.data, ws };
  };
  const d1 = await mkDriver(1);
  const d2 = await mkDriver(2);
  await sleep(400);

  const reg = await post("/riders/register", { name: "Pasajero Cancela Cerca", phone: `96611${stamp}`.slice(0, 10), lat: TEKAX.lat, lng: TEKAX.lng });
  check("alta del pasajero", reg.status === 201, reg);
  creados.riders.push(reg.data.id);
  const R = { riderPhone: reg.data.phone, riderPin: reg.data.pin };
  const noShows = async () => Number((await db.prepare("SELECT no_show_count FROM riders WHERE id = ?").get(reg.data.id)).no_show_count);

  // Pide, el chofer acepta y se pone a `dLat` grados del punto (0.001 ≈ 111 m).
  const viaje = async (drv, dLat, { viejo = true, llegue = false, desde = 0.006 } = {}) => {
    // Al aceptar está a `desde` grados (0.006 ≈ 670 m) del punto.
    drv.ws.send(JSON.stringify({ type: "location", lat: TEKAX.lat + desde, lng: TEKAX.lng }));
    await sleep(300);
    const r = await post("/rides", { rider_phone: R.riderPhone, rider_pin: R.riderPin, pickup_lat: TEKAX.lat, pickup_lng: TEKAX.lng, dest_lat: TEKAX.lat + 0.01, dest_lng: TEKAX.lng, ride_type: "moto", offer_price: 30 });
    check("pide viaje", r.status === 201, r);
    const acc = await post(`/rides/${r.data.id}/accept`, { driverId: drv.id, pin: drv.pin });
    check("chofer acepta", acc.status === 200, acc);
    if (llegue) {
      const a = await post(`/rides/${r.data.id}/arrived`, { driverId: drv.id, pin: drv.pin });
      check("chofer marca llegué", a.status === 200, a);
    }
    // Simula que ya pasó más de un minuto desde que aceptó.
    if (viejo) await db.prepare("UPDATE rides SET updated_at = datetime('now', '-3 minutes') WHERE id = ?").run(r.data.id);
    drv.ws.send(JSON.stringify({ type: "location", lat: TEKAX.lat + dLat, lng: TEKAX.lng }));
    await sleep(300);
    return r.data.id;
  };
  const cancelar = (id) => post(`/rides/${id}/cancel`, { ...R, reason: "Pasajero canceló con chofer asignado" });
  const fila = (id) => db.prepare("SELECT status, cancelled_by, cancel_reason, late_cancel_m FROM rides WHERE id = ?").get(id);

  // 1) Chofer lejos (~1.1 km): cancelar no es falta.
  let id = await viaje(d1, 0.01);
  let c = await cancelar(id);
  let f = await fila(id);
  check("lejos: cancela bien", c.status === 200 && c.data.lateCancel === false, c);
  check("lejos: sin falta", f.late_cancel_m == null && f.cancel_reason === "Pasajero canceló con chofer asignado", f);
  check("lejos: el chofer recibe aviso normal", !!(await waitFor(d1.ws, "ride_cancelled", (m) => m.payload.rideId === id && m.payload.lateCancel === false)));
  check("lejos: contador sin cambio", (await noShows()) === 0);

  // 2) Chofer cerca pero recién aceptó (<1 min): no es falta.
  id = await viaje(d1, 0.002, { viejo: false });
  c = await cancelar(id);
  check("recién aceptado: no es falta", c.status === 200 && c.data.lateCancel === false && (await fila(id)).late_cancel_m == null, c);

  // 3) Chofer a ~220 m y ya pasó el minuto: falta.
  id = await viaje(d1, 0.002);
  c = await cancelar(id);
  f = await fila(id);
  check("cerca: cuenta como falta", c.status === 200 && c.data.lateCancel === true, c);
  check("cerca: guarda los metros", f.late_cancel_m >= 200 && f.late_cancel_m <= 240 && f.cancelled_by === "rider", f);
  check("cerca: motivo dice a cuántos metros", /^Pasajero canceló con el chofer a \d+ m$/.test(f.cancel_reason || ""), f);
  check("cerca: el chofer se entera de la falta", !!(await waitFor(d1.ws, "ride_cancelled", (m) => m.payload.rideId === id && m.payload.lateCancel === true)));
  check("cerca: contador del panel +1", (await noShows()) === 1);

  // 4) Envío (domicilio/mandado): el punto es el negocio, no cuenta.
  id = await viaje(d1, 0.001);
  await db.prepare("UPDATE rides SET service_kind = 'mandado' WHERE id = ?").run(id);
  c = await cancelar(id);
  check("envío: no es falta", c.status === 200 && c.data.lateCancel === false, c);

  // 5) El chofer cancela él mismo estando cerca: no le cuenta al pasajero.
  id = await viaje(d1, 0.001);
  c = await post(`/rides/${id}/cancel`, { driverId: d1.id, pin: d1.pin, reason: "Otro motivo" });
  check("chofer cancela: no es falta del pasajero", c.status === 200 && !c.data.lateCancel && (await fila(id)).late_cancel_m == null, c);
  await db.prepare("UPDATE drivers SET cooldown_until = NULL, status = 'disponible' WHERE id = ?").run(d1.id);

  // 6) Aceptó a ~330 m y nunca se movió (sigue a ~330 m): no hizo el camino, no es falta.
  id = await viaje(d1, 0.003, { desde: 0.003 });
  c = await cancelar(id);
  check("aceptó cerca y no se movió: no es falta", c.status === 200 && c.data.lateCancel === false && (await fila(id)).late_cancel_m == null, c);

  // 7) «Llegué» tocado antes de tiempo (GPS a ~2 km): no es falta.
  id = await viaje(d2, 0.02, { llegue: true, desde: 0.02 });
  c = await cancelar(id);
  check("«Llegué» con GPS lejos: no es falta", c.status === 200 && c.data.lateCancel === false && (await fila(id)).late_cancel_m == null, c);

  // 8) Ya llegó de verdad (GPS a ~50 m): falta. Antes, la consulta previa lo dice igual.
  id = await viaje(d2, 0.0005, { llegue: true });
  const chk = await post(`/rides/${id}/cancel-check`, R);
  check("consulta previa: dice que sería falta", chk.status === 200 && chk.data.lateCancel === true && chk.data.arrived === true, chk);
  const chkMal = await post(`/rides/${id}/cancel-check`, { riderPhone: R.riderPhone, riderPin: "0000" });
  check("consulta previa con PIN malo: no", chkMal.status === 401, chkMal);
  check("consulta previa no cancela nada", (await fila(id)).status === "llegue");
  c = await cancelar(id);
  f = await fila(id);
  check("ya llegó: cuenta como falta", c.status === 200 && c.data.lateCancel === true && f.late_cancel_m != null, { c, f });
  check("ya llegó: motivo", f.cancel_reason === "Pasajero canceló con el chofer ya en el punto", f);

  // 9) Consulta previa con chofer lejos: no sería falta.
  id = await viaje(d1, 0.01);
  const chkLejos = await post(`/rides/${id}/cancel-check`, R);
  check("consulta previa lejos: no sería falta", chkLejos.status === 200 && chkLejos.data.lateCancel === false, chkLejos);
  await cancelar(id);

  // 10) Panel: la lista nueva.
  const rep = await post("/admin/reports/cancelaciones", { adminPin: ADMIN });
  const mios = (rep.data?.cancelaCerca || []).filter((x) => x.rider_phone === R.riderPhone);
  check("panel: salen los 2 casos", rep.status === 200 && mios.length === 2, rep.data?.cancelaCerca);
  check("panel: dice el chofer", mios.some((x) => x.driver_name.includes("Cerca 1")) && mios.some((x) => x.driver_name.includes("Cerca 2")), mios);
  const sinPin = await post("/admin/reports/cancelaciones", { adminPin: "malo" });
  check("panel sin PIN: no", sinPin.status === 401 || sinPin.status === 403, sinPin);

  // 11) Tercera falta (2 choferes distintos): la cuenta se pausa.
  const lista = async () => (await post("/admin/riders/list", { adminPin: ADMIN })).data.find((x) => x.id === reg.data.id);
  check("con 2 faltas todavía no está pausado", (await lista())?.pausado === false);
  id = await viaje(d1, 0.003);
  c = await cancelar(id);
  check("tercera falta", c.data?.lateCancel === true, c);
  const pausa = await post("/rides", { rider_phone: R.riderPhone, rider_pin: R.riderPin, pickup_lat: TEKAX.lat, pickup_lng: TEKAX.lng, dest_lat: TEKAX.lat + 0.01, dest_lng: TEKAX.lng, ride_type: "moto", offer_price: 30 });
  check("3 faltas de 2 choferes: ya no puede pedir", pausa.status === 403 && pausa.data?.blocked === true && /cancelaste/.test(pausa.data?.error || ""), pausa);
  check("panel: sale pausado con 3 faltas", (await lista())?.pausado === true && Number((await lista())?.faltas) === 3, await lista());
  const desb = await post(`/admin/riders/${reg.data.id}/block`, { adminPin: ADMIN, block: false });
  check("desbloquear quita la pausa", desb.status === 200 && (await lista())?.pausado === false, desb);

  console.log(fail ? `NO: ${fail} fallaron, ${pass} bien` : `Todo bien (${pass})`);
}

async function limpiar() {
  for (const ws of sockets) try { ws.close(); } catch {}
  for (const id of creados.riders.filter(Boolean)) {
    await db.prepare("DELETE FROM rides WHERE rider_id = ?").run(id);
    await post(`/admin/riders/${id}/delete`, { adminPin: ADMIN });
  }
  for (const id of creados.drivers) await post(`/admin/drivers/${id}/delete`, { adminPin: ADMIN });
}

main()
  .catch((e) => { console.error(e); fail++; })
  .finally(async () => { await limpiar().catch((e) => console.error("limpieza:", e.message)); process.exit(fail ? 1 : 0); });
