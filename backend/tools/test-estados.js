// Los 32 estados, lista de espera y «Fuera de zona» (24-dic-2026).
// Solo en localhost:  BASE=http://localhost:3077 ADMIN_PIN=... node tools/test-estados.js
const path = require("node:path");
try { process.loadEnvFile(path.join(__dirname, "..", ".env")); } catch {}
const BASE = process.env.BASE || "http://localhost:3077";
if (!/^https?:\/\/(localhost|127\.0\.0\.1)[:/]/.test(BASE)) throw new Error("Esto solo se corre en localhost: " + BASE);
const ADMIN = process.env.ADMIN_PIN;
const { estadoAt, ESTADOS_LISTA } = require("../estados");
const { municipiosDe } = require("../municipios");
const db = require("../db");

let pass = 0, fail = 0;
function check(label, cond, extra) {
  if (cond) pass++;
  else { fail++; console.log("✗", label, extra !== undefined ? JSON.stringify(extra).slice(0, 300) : ""); }
}
async function call(method, url, body, ip = "10.77.0.62") {
  const res = await fetch(BASE + "/api" + url, { method, headers: { "Content-Type": "application/json", "X-Forwarded-For": ip }, body: body ? JSON.stringify(body) : undefined });
  let data = null; try { data = await res.json(); } catch {}
  return { status: res.status, data };
}
const post = (url, body, ip) => call("POST", url, body, ip);
const stamp = String(Date.now()).slice(-6);
const CAMPECHE = { lat: 19.845, lng: -90.525 }, MERIDA = { lat: 20.967, lng: -89.623 }, TICUL = { lat: 20.39528, lng: -89.53389 };
const TEKAX = { lat: 20.2071, lng: -89.2809 }, CUSCO = { lat: -13.53, lng: -71.97 }, TAMULTE = { lat: 18.15883, lng: -92.78389 };

// La capital de cada estado y los puntos difíciles (rayas, islas, frontera).
const PUNTOS = {
  aguascalientes: [[21.882, -102.296]], "baja-california": [[32.624, -115.452], [32.52, -117.03], [31.855, -116.625]], "baja-california-sur": [[24.142, -110.31]],
  campeche: [[19.845, -90.525], [20.371, -90.051], [19.744, -89.844], [18.643, -91.83]], chiapas: [[16.753, -93.115], [17.51, -91.982], [17.866, -93.147]],
  chihuahua: [[28.635, -106.089], [31.69, -106.424]], cdmx: [[19.4326, -99.1332], [19.27, -99.005]], coahuila: [[25.423, -101.0], [25.54, -103.42]],
  colima: [[19.243, -103.725], [19.05, -104.31]], durango: [[24.027, -104.653], [25.57, -103.49]], edomex: [[19.29, -99.656], [19.4, -99.014], [19.601, -99.05]],
  guanajuato: [[21.019, -101.257]], guerrero: [[17.551, -99.5], [16.853, -99.823], [16.848, -99.9084], [16.831, -99.904]], hidalgo: [[20.101, -98.759]], jalisco: [[20.677, -103.347], [20.653, -105.225]],
  michoacan: [[19.703, -101.192]], morelos: [[18.921, -99.234]], nayarit: [[21.504, -104.895], [20.7, -105.297]], "nuevo-leon": [[25.686, -100.316]],
  oaxaca: [[17.06, -96.725]], puebla: [[19.041, -98.206]], queretaro: [[20.588, -100.39]], "quintana-roo": [[18.5, -88.305], [21.161, -86.851], [21.235, -86.731], [20.51, -86.947], [21.523, -87.378]],
  "san-luis-potosi": [[22.151, -100.976]], sinaloa: [[24.809, -107.394], [23.249, -106.411]], sonora: [[29.073, -110.956], [28.82, -111.95], [31.31, -113.55]], tabasco: [[17.989, -92.947], [18.159, -92.784], [18.534, -92.647]],
  tamaulipas: [[23.737, -99.146], [22.255, -97.868]], tlaxcala: [[19.318, -98.237]], veracruz: [[19.543, -96.91], [18.138, -94.435], [19.19, -96.133]],
  yucatan: [[20.967, -89.623], [20.478, -90.08], [20.126, -88.921], [21.516, -87.678], [20.859, -90.4], [20.655, -87.937]], zacatecas: [[22.771, -102.583]],
};

async function main() {
  check("son 32 estados", ESTADOS_LISTA.length === 32 && Object.keys(PUNTOS).length === 32, ESTADOS_LISTA.length);
  for (const [id, pts] of Object.entries(PUNTOS)) for (const [lat, lng] of pts) check(`${id} ${lat},${lng}`, estadoAt(lat, lng)?.id === id, estadoAt(lat, lng));
  for (const [n, lat, lng] of [["San Diego", 32.72, -117.16], ["Laredo TX", 27.53, -99.49], ["El Paso", 31.77, -106.49], ["Belice", 17.5, -88.2], ["Nogales AZ", 31.345, -110.93], ["Brownsville", 25.93, -97.48], ["Corozal", 18.39, -88.39], ["Ciudad Tecún Umán", 14.68, -92.13], ["Cusco", -13.53, -71.97]]) check(n + " no es México", estadoAt(lat, lng) === null, estadoAt(lat, lng));
  check("sin ubicación = null", estadoAt(NaN, NaN) === null);

  // Lo que ve la app al abrir.
  const resolve = async (p) => (await call("GET", `/cities/resolve?lat=${p.lat}&lng=${p.lng}`)).data;
  let r = await resolve(CAMPECHE);
  check("Campeche: nombre del estado y sin servicio", r.city === null && r.zone === "out" && r.estado?.label === "Campeche" && r.inYucatan === false, r);
  r = await resolve(MERIDA);
  check("Mérida: Yucatán y sin servicio", r.zone === "out" && r.estado?.id === "yucatan" && r.inYucatan === true, r);
  r = await resolve(TICUL);
  check("Ticul sigue igual", r.city === "ticul" && r.zone === "in" && r.label === "Ticul", r);
  r = await resolve(TAMULTE);
  check("Tamulté sigue igual", r.city === "tamulte" && r.zone === "in" && r.estado?.id === "tabasco", r);
  r = await resolve(CUSCO);
  check("otro país: sin estado", r.estado === null && r.inYucatan === false, r);

  // Estados y municipios.
  const get = async (u) => call("GET", u);
  const es = (await get("/estados")).data.estados;
  check("lista de 32 estados, Yucatán y Tabasco ya llegamos", es.length === 32 && es.filter((x) => x.activos).map((x) => x.id).sort().join() === "tabasco,yucatan", es.filter((x) => x.activos));
  check("Tabasco «En prueba», Yucatán no", es.filter((x) => x.prueba).map((x) => x.id).join() === "tabasco", es.filter((x) => x.prueba));
  let total = 0;
  const ids = new Set();
  for (const x of ESTADOS_LISTA) { const l = municipiosDe(x.id); total += l.length; l.forEach((m) => ids.add(m.id)); check("sin nombres repetidos en " + x.id, new Set(l.map((m) => m.name)).size === l.length); }
  check("2,478 municipios sin repetir", total === 2478 && ids.size === 2478, total);
  const yuc = (await get("/estados/yucatan/municipios")).data;
  const st1 = (n) => yuc.municipios.find((m) => m.name === n)?.status;
  check("Yucatán: 106 y cada quien con su estado", yuc.municipios.length === 106 && st1("Ticul") === "servicio" && ["Tekax", "Oxkutzcab", "Akil", "Celestún"].every((n) => st1(n) === "sumando") && st1("Mérida") === "nuevo", ["Ticul", "Tekax", "Mérida"].map(st1));
  const centro = (await get("/municipios/27004")).data.municipio;
  check("Centro, Tabasco: en prueba y dice que solo Tamulté", centro.status === "prueba" && /Tamulté/.test(centro.nota), centro);
  check("estado o municipio que no existe = 404", (await get("/estados/marte/municipios")).status === 404 && (await get("/municipios/99999")).status === 404 && (await get("/estados/constructor/municipios")).status === 404);

  // Lista de espera.
  const CHAMP = "04004", CALK = "04001";
  const tel = "9811" + stamp;
  const nCh = async (id) => (await get("/municipios/" + id)).data.municipio.choferes;
  const antes = await nCh(CHAMP);
  const base = { kind: "pasajero", name: "Ana <b>Pech</b>", phone: tel, municipioId: CHAMP };
  const cho = { ...base, kind: "chofer", vehiculo: "mototaxi", conoce: 4, encargado: true, localidad: " <i>Hool</i> " };
  let e = await post("/espera", base);
  check("se anota", e.status === 201 && e.data.estado === "Campeche" && e.data.municipio.name === "Champotón", e);
  check("un pasajero no sube la cuenta de choferes", (await nCh(CHAMP)) === antes);
  e = await post("/espera", cho);
  const clave = e.data.clave;
  check("chofer: sube la cuenta", e.status === 201 && e.data.municipio.choferes === antes + 1 && e.data.municipio.status === "juntando" && e.data.meta.abrir === 10, e);
  e = await post("/espera", cho);
  check("el mismo chofer otra vez no cuenta doble", e.data.municipio.choferes === antes + 1, e);
  e = await post("/espera", { ...cho, name: "Otro", municipioId: CALK, encargado: false });
  const intacto = await db.prepare("SELECT * FROM lista_espera WHERE phone = ? AND kind = 'chofer'").get(tel);
  check("otro celular no mueve ni cambia al chofer, y no se le dice", e.status === 201 && /^[a-f0-9]{32}$/.test(e.data.clave) && e.data.clave !== clave && intacto.municipio === "Champotón" && Number(intacto.encargado) === 1, intacto);
  await post("/espera", { ...cho, phone: "9816" + stamp, municipioId: "31011" });
  const yj = (await get("/estados")).data.estados.find((x) => x.id === "yucatan").juntando;
  const yl = (await get("/estados/yucatan/municipios")).data.municipios.filter((m) => m.status === "juntando").length;
  check("«juntando» de Yucatán = los que salen adentro (Celestún no cuenta)", yj === yl, [yj, yl]);
  await post("/espera", { ...cho, clave, municipioId: CALK, conoce: "999", encargado: "si" });
  check("su propio celular sí lo cambia de municipio", (await nCh(CHAMP)) === antes && (await nCh(CALK)) >= 1);
  for (const [n, bad] of [["sin tipo", { kind: "x" }], ["sin nombre", { name: " " }], ["teléfono malo", { phone: "123" }], ["sin municipio", { municipioId: "" }], ["municipio inventado", { municipioId: "99999" }], ["municipio que no es texto", { municipioId: { a: 1 } }], ["Ticul (ya hay servicio)", { municipioId: "31089" }], ["chofer sin vehículo", { kind: "chofer" }]])
    check("rechaza " + n, (await post("/espera", { ...base, ...bad })).status === 400);
  const mine = await db.prepare("SELECT * FROM lista_espera WHERE phone = ? ORDER BY kind").all(tel);
  check("una fila por tipo, limpia y con topes", mine.length === 2 && mine[0].municipio === "Calkiní" && Number(mine[0].conoce) === 99 && Number(mine[0].encargado) === 0 && !/[<>]/.test(mine[1].name), mine);
  check("al público no sale nadie, solo la cuenta", !JSON.stringify((await get("/estados/campeche/municipios")).data).includes(tel) && !/phone|encargado|conoce|localidad|Hool/.test(JSON.stringify((await get("/municipios/" + CALK)).data)));
  let last = 0;
  for (let i = 0; i < 21; i++) last = (await post("/espera", { ...base, kind: "x" }, "10.77.0.63")).status;
  check("tope por IP = 429", last === 429, last);

  // Cuentas fuera de zona.
  const reg = async (n, p, geo) => (await post("/riders/register", { name: n, phone: p + stamp, ...geo })).data;
  const camp = await reg("De Campeche", "9812", CAMPECHE), sin = await reg("Sin GPS", "9813", {}), tkx = await reg("De Tekax", "9814", TEKAX), pe = await reg("De Cusco", "9815", CUSCO);
  const col = async (id) => db.prepare("SELECT city, city_located, estado FROM riders WHERE id = ?").get(id);
  check("Campeche guarda el estado", (await col(camp.id)).estado === "campeche", await col(camp.id));
  check("otro país = otro", (await col(pe.id)).estado === "otro");
  check("Tekax no guarda estado", (await col(tkx.id)).estado === null);
  await post("/riders/locate", { phone: sin.phone, pin: sin.pin, ...MERIDA });
  check("sin GPS que luego abre en Mérida: Yucatán", (await col(sin.id)).estado === "yucatan", await col(sin.id));

  const list = async () => (await post("/admin/riders/list", { adminPin: ADMIN, adminZone: "tekax" })).data;
  let L = await list();
  const f = (id) => L.find((x) => x.id === id);
  check("admin Tekax: marca los de fuera", f(camp.id)?.fuera === true && f(camp.id).estado === "Campeche" && f(tkx.id)?.fuera === false, [f(camp.id), f(tkx.id)]);
  const z = await post("/admin/fuera-zona/list", { adminPin: ADMIN });
  const c = z.data.estados.find((x) => x.id === "campeche");
  check("cuadro por estado", z.status === 200 && c && c.cuentas >= 1 && c.pasajeros >= 1 && c.choferes >= 1, z.data && z.data.estados);
  const mc = z.data.municipios.find((x) => x.id === CALK);
  check("admin: de qué comisaría son", mc && mc.partes.some((p) => /Hool/.test(p.name) && !/[<>]/.test(p.name)) && mc.partes.reduce((a, p) => a + p.n, 0) === mc.choferes, mc);
  check("admin: municipios por choferes", mc && mc.choferes >= 1 && z.data.municipios.every((x, i, l) => !i || l[i - 1].choferes >= x.choferes) && z.data.meta.abrir === 10, z.data.municipios);
  const st = await post("/admin/stats", { adminPin: ADMIN, adminZone: "tekax" });
  const by = (id) => (st.data.byCity || []).find((x) => x.city === id);
  const n = await db.prepare("SELECT COUNT(*) AS n FROM riders WHERE es_prueba = 0").get();
  check("resumen: renglón Fuera de zona y nadie se pierde", by("fuera")?.label === "Fuera de zona" && by("fuera").riders >= 3 && st.data.byCity.reduce((a, x) => a + x.riders, 0) === Number(n.n), st.data.byCity);

  // Agendó un viaje → ya no cuenta como fuera de zona.
  await db.prepare("INSERT INTO ride_bookings (rider_id, city, pickup_lat, pickup_lng, dest_lat, dest_lng, offer_price, scheduled_at_ms, status) VALUES (?, 'tekax', ?, ?, ?, ?, 20, 0, 'cancelado')").run(pe.id, TEKAX.lat, TEKAX.lng, TEKAX.lat, TEKAX.lng);
  L = await list();
  check("quien agendó no sale fuera de zona", f(pe.id)?.fuera === false, f(pe.id));

  // Abre la app en Ticul → sale solo de Fuera de zona.
  await post("/riders/locate", { phone: camp.phone, pin: camp.pin, ...TICUL });
  const cc = await col(camp.id);
  check("al abrir en Ticul pasa a Ticul", cc.city === "ticul" && Number(cc.city_located) === 1 && cc.estado === null, cc);
  // Pidió viaje en Tekax → es de Tekax.
  await db.prepare("INSERT INTO rides (rider_name, rider_phone, rider_id, pickup_lat, pickup_lng, dest_lat, dest_lng, city, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'tekax', 'cancelado', datetime('now'), datetime('now'))")
    .run("x", sin.phone, sin.id, TEKAX.lat, TEKAX.lng, TEKAX.lat, TEKAX.lng);
  await db.prepare("UPDATE riders SET estado = NULL WHERE id = ?").run(sin.id);
  await post("/riders/locate", { phone: sin.phone, pin: sin.pin, ...CAMPECHE });
  check("con viajes no se guarda su estado", (await col(sin.id)).estado === null, await col(sin.id));
  L = await list();
  check("con viajes ya no es fuera de zona", f(sin.id)?.fuera === false, f(sin.id));

  check("sin PIN no se ve la lista", (await post("/admin/fuera-zona/list", {}, "10.77.0.64")).status === 401);
  check("quitar de la lista", (await post(`/admin/fuera-zona/${mine[0].id}/delete`, { adminPin: ADMIN })).status === 200);
  check("quitar dos veces = 404", (await post(`/admin/fuera-zona/${mine[0].id}/delete`, { adminPin: ADMIN })).status === 404);

  console.log(`\n${fail ? "✗" : "✓"} ${pass} bien, ${fail} mal`);
  await db.close();
  process.exit(fail ? 1 : 0);
}
main().catch((err) => { console.error("✗ La prueba se cayó:", err); process.exit(1); });
