// Prueba (12-nov-2026) de Monedas MotoVecino: el NEGOCIO propone su premio y
// "Apareces primero".
//  - el negocio propone desde "Mi negocio": queda "en revisión" y nadie lo ve
//  - datos que faltan = no; tope de 3 premios por negocio; se guarda sin < >
//  - el dueño de MotoVecino lo ve arriba, le pone monedas y lo aprueba → la
//    gente lo ve en "Mis monedas" y el negocio sale primero en la lista
//  - rechazar con motivo (lo ve el negocio) y el negocio lo puede quitar
//  - el negocio pausa/prende el suyo; otro negocio no puede tocarlo
//  - un pasajero ve "te faltan X" del premio
// Necesita la copia corriendo con PUNTOS_ACTIVOS=1 y DATABASE_URL.
//   node tools/test-puntos-aliados.js
const path = require("node:path");
process.loadEnvFile(path.join(__dirname, "..", ".env"));
const BASE = process.env.BASE || "http://localhost:3077";
if (!/^https?:\/\/(localhost|127\.0\.0\.1)[:/]/.test(BASE)) throw new Error("Esto solo se corre en localhost: " + BASE);
if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL || "")) throw new Error("DATABASE_URL debe ser local");
const db = require("../db");
const { BUSINESS_MIN_PRODUCTS } = require("../constants");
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
async function get(url) {
  const res = await fetch(BASE + "/api" + url);
  return { status: res.status, data: await res.json().catch(() => null) };
}
const stamp = String(Date.now()).slice(-6);
const phone = (p) => `${p}0${stamp}`.slice(0, 10);

async function mkRider(tag, name) {
  const pin = String(10000000 + Math.floor(Math.random() * 89999999));
  const r = await db.prepare("INSERT INTO riders (name, phone, pin, city) VALUES (?, ?, ?, 'tekax')").run(name || `Pasajero aliados ${tag}`, phone(tag), pin);
  return { id: Number(r.lastInsertRowid), phone: phone(tag), pin };
}
// Negocio aprobado y COMPLETO (logo, portada y productos con foto) para que salga en la lista.
async function mkBusiness(tag, name, open = 1) {
  const owner = await mkRider(tag, `Dueño ${name}`);
  const r = await post("/admin/businesses/save", { adminPin: ADMIN, phone: owner.phone, name: `${name} ${stamp}`, lat: T.lat, lng: T.lng });
  if (!r.data?.ok && !r.data?.id) throw new Error("no se creó negocio " + JSON.stringify(r.data));
  const b = await db.prepare("SELECT id FROM businesses WHERE rider_id = ?").get(owner.id);
  await db.prepare("UPDATE businesses SET logo = 'prueba-logo', cover = 'prueba-portada', status = 'aprobado', active = 1, is_open = ?, city = 'tekax' WHERE id = ?").run(open, b.id);
  for (let i = 0; i < BUSINESS_MIN_PRODUCTS; i++) {
    await db.prepare("INSERT INTO menu_items (business_id, name, price, photo, available) VALUES (?, ?, 50, 'prueba-foto', 1)").run(b.id, `Producto ${i}`);
  }
  return { ...owner, businessId: b.id, name: `${name} ${stamp}` };
}
const biz = (b) => ({ phone: b.phone, pin: b.pin });

async function main() {
  await db.prepare("INSERT INTO food_settings (city, enabled) VALUES ('tekax', 1) ON CONFLICT (city) DO UPDATE SET enabled = 1").run();
  const lista = async () => (await get("/food/businesses?city=tekax")).data.businesses;

  const normal = await mkBusiness("7701", "AAA Normal");
  const aliado = await mkBusiness("7702", "ZZZ Aliado");
  const cerrado = await mkBusiness("7703", "AAB Aliado cerrado", 0);
  const otro = await mkBusiness("7704", "Otro negocio");

  // Antes: sin premios, el orden es el de siempre (abiertos primero, luego nombre)
  let L = await lista();
  const pos = (arr, id) => arr.findIndex((b) => b.id === id);
  check("antes: ZZZ Aliado va después de AAA Normal (orden de nombre)", pos(L, aliado.businessId) > pos(L, normal.businessId), L.map((b) => b.name));
  check("antes: estos negocios no traen premio", [normal, aliado, cerrado, otro].every((x) => !L.find((b) => b.id === x.businessId)?.premio));

  // --- El negocio propone ---
  const sin = await post("/business/puntos", biz(aliado));
  check("Mi negocio: monedas prendidas y sin premios", sin.status === 200 && sin.data.active && sin.data.premios.length === 0 && sin.data.maxPremios === 3, sin.data);
  const p0 = await post("/business/puntos/proponer", { ...biz(aliado), title: "", valorPesos: 20 });
  check("sin premio = no", p0.status === 400, p0);
  const p0b = await post("/business/puntos/proponer", { ...biz(aliado), title: "Refresco gratis" });
  check("sin valor en pesos = no", p0b.status === 400, p0b);
  const noBiz = await post("/business/puntos/proponer", { ...biz(await mkRider("7705")), title: "Refresco", valorPesos: 20 });
  check("pasajero que no es negocio = no", noBiz.status === 403, noBiz);
  const pinMalo = await post("/business/puntos/proponer", { phone: aliado.phone, pin: "00000000", title: "Refresco", valorPesos: 20 });
  check("PIN malo = no", pinMalo.status === 401 || pinMalo.status === 429, pinMalo);

  const p1 = await post("/business/puntos/proponer", { ...biz(aliado), title: "<b>Refresco</b> gratis", detail: "Con tu comida", valorPesos: 25, audience: "rider", monthlyStock: 20 });
  check("propuesta ok", p1.status === 200 && p1.data.id, p1);
  const mine = (await post("/business/puntos", biz(aliado))).data.premios;
  const m1 = mine.find((p) => p.id === p1.data.id);
  check("Mi negocio la ve 'propuesto', sin < >", m1 && m1.estado === "propuesto" && m1.title === "bRefresco/b gratis" && !m1.active, m1);
  check("guarda valor y cupo", m1 && m1.valorPesos === 25 && m1.monthlyStock === 20, m1);

  // Nadie la ve todavía
  const pas = await mkRider("7706", "Pasajero meta");
  let sp = (await post("/puntos/rider", biz(pas))).data;
  check("pasajero NO ve la propuesta", !sp.canje.premios.some((p) => p.id === p1.data.id), sp.canje.premios);
  L = await lista();
  check("la propuesta NO adelanta al negocio en la lista", pos(L, aliado.businessId) > pos(L, normal.businessId) && !L.find((b) => b.id === aliado.businessId).premio);
  const canjeAntes = await post("/puntos/rider/canjear", { ...biz(pas), premioId: p1.data.id });
  check("no se puede canjear una propuesta", canjeAntes.status === 404, canjeAntes);

  // Tope de 3
  const p2 = await post("/business/puntos/proponer", { ...biz(aliado), title: "Postre gratis", valorPesos: 30 });
  const p3 = await post("/business/puntos/proponer", { ...biz(aliado), title: "Agua gratis", valorPesos: 15 });
  const p4 = await post("/business/puntos/proponer", { ...biz(aliado), title: "Cuarto premio", valorPesos: 10 });
  check("2a y 3a ok, 4a = no (tope 3)", p2.status === 200 && p3.status === 200 && p4.status === 409, [p2.status, p3.status, p4]);

  // --- El dueño las ve arriba ---
  const adm = (await post("/admin/puntos/premios/list", { adminPin: ADMIN })).data;
  const a1 = adm.premios.find((p) => p.id === p1.data.id);
  check("admin ve la propuesta con su valor y negocio", a1 && a1.estado === "propuesto" && a1.valor_pesos === 25 && a1.business_name === aliado.name, a1);
  check("propuestas van primero en el admin", adm.premios[0].estado === "propuesto", adm.premios.slice(0, 3).map((p) => p.estado));
  const sinDueno = await post("/admin/puntos/premios/rechazar", { id: p2.data.id });
  check("rechazar sin PIN de dueño = no", sinDueno.status === 401 || sinDueno.status === 403, sinDueno);

  // Rechaza la 2a con motivo
  const rj = await post("/admin/puntos/premios/rechazar", { adminPin: ADMIN, id: p2.data.id, motivo: "Ponle <script> un precio" });
  check("rechazar ok", rj.status === 200, rj);
  const rj2 = await post("/admin/puntos/premios/rechazar", { adminPin: ADMIN, id: p2.data.id });
  check("rechazar dos veces = no", rj2.status === 404, rj2);
  let mb = (await post("/business/puntos", biz(aliado))).data.premios;
  const m2 = mb.find((p) => p.id === p2.data.id);
  check("el negocio ve 'rechazado' y el motivo sin < >", m2 && m2.estado === "rechazado" && m2.motivo === "Ponle script un precio", m2);
  check("rechazado ya no sale en el admin", !(await post("/admin/puntos/premios/list", { adminPin: ADMIN })).data.premios.some((p) => p.id === p2.data.id));
  const p5 = await post("/business/puntos/proponer", { ...biz(aliado), title: "Nuevo intento", valorPesos: 10 });
  check("el rechazado no cuenta en el tope (puede proponer otro)", p5.status === 200, p5);
  const quita = await post("/business/puntos/pausar", { ...biz(aliado), premioId: p2.data.id });
  check("el negocio quita el rechazado", quita.status === 200 && quita.data.retirado, quita);
  const quita5 = await post("/business/puntos/pausar", { ...biz(aliado), premioId: p5.data.id });
  const quita3 = await post("/business/puntos/pausar", { ...biz(aliado), premioId: p3.data.id });
  check("el negocio retira propuestas sin revisar", quita5.data?.retirado && quita3.data?.retirado, [quita5, quita3]);

  // Aprueba la 1a con 200 monedas
  const ap = await post("/admin/puntos/premios/save", { adminPin: ADMIN, id: a1.id, title: a1.title, detail: a1.detail, audience: a1.audience, minLevel: 0, monthlyPerPerson: 1, monthlyStock: a1.monthly_stock, city: a1.city, cost: 200, active: true });
  check("aprobar ok", ap.status === 200, ap);
  mb = (await post("/business/puntos", biz(aliado))).data.premios;
  const m1b = mb.find((p) => p.id === p1.data.id);
  check("el negocio lo ve activo con 200 monedas", m1b && m1b.estado === "aprobado" && m1b.active === 1 && m1b.cost === 200, m1b);

  // La gente lo ve, con "te faltan"
  await db.prepare("INSERT INTO puntos_movimientos (owner_type, owner_id, kind, amount) VALUES ('rider', ?, 'prueba', 150)").run(pas.id);
  sp = (await post("/puntos/rider", biz(pas))).data;
  const vis = sp.canje.premios.find((p) => p.id === p1.data.id);
  check("pasajero lo ve, con el nombre del negocio", vis && vis.business === aliado.name, vis);
  check("te faltan 50 monedas", vis && vis.blocked === "monedas" && vis.faltan === 50, vis);
  const chof = await post("/admin/drivers", { adminPin: ADMIN, name: `Aliados chofer ${stamp}`, phone: phone("7707"), acceptedLegal: true, vehicleType: "moto" });
  const sd = (await post("/puntos/driver", { phone: chof.data.phone || phone("7707"), pin: chof.data.pin })).data;
  check("chofer NO lo ve (era solo pasajeros)", sd && sd.canje && !sd.canje.premios.some((p) => p.id === p1.data.id), sd && sd.canje);

  // Apareces primero
  L = await lista();
  const la = L.find((b) => b.id === aliado.businessId);
  check("lista: el aliado trae su premio", la && la.premio && la.premio.cost === 200 && /Refresco/.test(la.premio.title), la && la.premio);
  check("lista: el aliado sale ANTES que AAA Normal", pos(L, aliado.businessId) < pos(L, normal.businessId), L.map((b) => b.name));
  const firstClosed = L.findIndex((b) => !b.is_open);
  check("lista: abiertos siguen antes que cerrados", firstClosed === -1 || L.slice(firstClosed).every((b) => !b.is_open), L.map((b) => [b.name, b.is_open]));
  const det = await get(`/food/business/${aliado.businessId}`);
  check("detalle del negocio trae el premio", det.status === 200 && det.data.business.premio && det.data.business.premio.cost === 200, det.data && det.data.business);
  check("detalle de negocio normal sin premio", (await get(`/food/business/${normal.businessId}`)).data.business.premio === null);

  // Un aliado CERRADO no pasa por encima de los abiertos
  const pc = await post("/business/puntos/proponer", { ...biz(cerrado), title: "Café gratis", valorPesos: 15 });
  const pcA = (await post("/admin/puntos/premios/list", { adminPin: ADMIN })).data.premios.find((p) => p.id === pc.data.id);
  await post("/admin/puntos/premios/save", { adminPin: ADMIN, id: pcA.id, title: pcA.title, audience: pcA.audience, monthlyPerPerson: 1, city: pcA.city, cost: 100, active: true });
  L = await lista();
  check("aliado cerrado va después de los abiertos", pos(L, cerrado.businessId) > pos(L, normal.businessId), L.map((b) => [b.name, b.is_open]));

  // Otro negocio no toca premios ajenos
  const ajeno = await post("/business/puntos/pausar", { ...biz(otro), premioId: p1.data.id, active: false });
  check("otro negocio no puede pausar el premio", ajeno.status === 404, ajeno);
  // Pausar / prender
  const pa = await post("/business/puntos/pausar", { ...biz(aliado), premioId: p1.data.id, active: false });
  check("el negocio pausa su premio", pa.status === 200 && pa.data.active === false, pa);
  sp = (await post("/puntos/rider", biz(pas))).data;
  L = await lista();
  check("pausado: no sale en Mis monedas ni adelanta en la lista", !sp.canje.premios.some((p) => p.id === p1.data.id) && !L.find((b) => b.id === aliado.businessId).premio);
  const no = await post("/business/puntos/pausar", { ...biz(aliado), premioId: p1.data.id, active: true });
  check("lo vuelve a prender", no.status === 200 && no.data.active === true, no);
  check("prendido: vuelve a salir primero", pos(await lista(), aliado.businessId) < pos(await lista(), normal.businessId));
  const noBorra = await db.prepare("SELECT id FROM puntos_premios WHERE id = ?").get(p1.data.id);
  check("'Quitar' no borra un aprobado", !!noBorra);

  // Un premio de aliado de Tekax dado de alta en el admin SIN municipio: no lo
  // ve (ni lo canjea) un pasajero de Ticul. (Bug encontrado en las capturas 12-nov.)
  const sinCity = await post("/admin/puntos/premios/save", { adminPin: ADMIN, businessId: otro.businessId, title: "Premio Tekax sin municipio", cost: 10 });
  check("alta sin municipio ok", sinCity.status === 200, sinCity);
  const ticul = await mkRider("7708", "Pasajero Ticul");
  await db.prepare("UPDATE riders SET city = 'ticul' WHERE id = ?").run(ticul.id);
  await db.prepare("INSERT INTO puntos_movimientos (owner_type, owner_id, kind, amount) VALUES ('rider', ?, 'prueba', 100)").run(ticul.id);
  const st = (await post("/puntos/rider", biz(ticul))).data;
  const deTekax = new Set((await db.prepare("SELECT p.id FROM puntos_premios p JOIN businesses b ON b.id = p.business_id WHERE b.city = 'tekax'").all()).map((r) => r.id));
  check("pasajero de Ticul NO ve premios de negocios de Tekax", !st.canje.premios.some((p) => deTekax.has(p.id)), st.canje.premios.map((p) => p.business));
  const cT = await post("/puntos/rider/canjear", { ...biz(ticul), premioId: sinCity.data.id });
  check("ni lo puede canjear", cT.status === 404, cT);
  check("el de Tekax sí lo ve", (await post("/puntos/rider", biz(pas))).data.canje.premios.some((p) => p.id === sinCity.data.id));

  // --- Arreglos de la revisión de código (12-nov) ---
  // 1) Si MotoVecino lo pausa, el negocio NO lo puede volver a prender
  const a1b = (await post("/admin/puntos/premios/list", { adminPin: ADMIN })).data.premios.find((p) => p.id === p1.data.id);
  await post("/admin/puntos/premios/save", { adminPin: ADMIN, id: a1b.id, title: a1b.title, detail: a1b.detail, audience: a1b.audience, minLevel: 0, monthlyPerPerson: 1, monthlyStock: a1b.monthly_stock, city: a1b.city, cost: 200, active: false });
  const reprende = await post("/business/puntos/pausar", { ...biz(aliado), premioId: p1.data.id, active: true });
  check("pausado por MotoVecino: el negocio no lo prende (409)", reprende.status === 409 && /MotoVecino/.test(reprende.data.error), reprende);
  const mbD = (await post("/business/puntos", biz(aliado))).data.premios.find((p) => p.id === p1.data.id);
  check("Mi negocio sabe que lo pausó MotoVecino", mbD && mbD.pausadoPor === "dueno" && !mbD.active, mbD);
  await post("/admin/puntos/premios/save", { adminPin: ADMIN, id: a1b.id, title: a1b.title, detail: a1b.detail, audience: a1b.audience, minLevel: 0, monthlyPerPerson: 1, monthlyStock: a1b.monthly_stock, city: a1b.city, cost: 200, active: true });
  const mbOn = (await post("/business/puntos", biz(aliado))).data.premios.find((p) => p.id === p1.data.id);
  check("MotoVecino lo prende otra vez: queda activo y sin marca", mbOn && mbOn.active === 1 && !mbOn.pausadoPor, mbOn);
  const pN = await post("/business/puntos/pausar", { ...biz(aliado), premioId: p1.data.id, active: false });
  const pN2 = await post("/business/puntos/pausar", { ...biz(aliado), premioId: p1.data.id, active: true });
  check("pausado por el negocio: el negocio sí lo prende", pN.status === 200 && pN2.status === 200 && pN2.data.active === true, [pN, pN2]);

  // 2) Premio solo para choferes: no da etiqueta ni "Apareces primero" en la lista de pasajeros
  const soloChof = await mkBusiness("7709", "AAC Solo choferes");
  const pD = await post("/business/puntos/proponer", { ...biz(soloChof), title: "Lavado de moto", valorPesos: 40, audience: "driver" });
  const pDa = (await post("/admin/puntos/premios/list", { adminPin: ADMIN })).data.premios.find((p) => p.id === pD.data.id);
  await post("/admin/puntos/premios/save", { adminPin: ADMIN, id: pDa.id, title: pDa.title, audience: "driver", monthlyPerPerson: 1, city: pDa.city, cost: 100, active: true });
  L = await lista();
  check("premio solo de choferes: sin etiqueta en la lista de pasajeros", !L.find((b) => b.id === soloChof.businessId).premio);
  // 3) Cupo del mes agotado: pierde la etiqueta
  const agot = await mkBusiness("7710", "AAD Agotado");
  const pG = await post("/business/puntos/proponer", { ...biz(agot), title: "Café", valorPesos: 15, monthlyStock: 1 });
  const pGa = (await post("/admin/puntos/premios/list", { adminPin: ADMIN })).data.premios.find((p) => p.id === pG.data.id);
  await post("/admin/puntos/premios/save", { adminPin: ADMIN, id: pGa.id, title: pGa.title, audience: "all", monthlyPerPerson: 1, monthlyStock: 1, city: pGa.city, cost: 50, active: true });
  check("con cupo: trae etiqueta", !!(await lista()).find((b) => b.id === agot.businessId).premio);
  const quien = await mkRider("7711", "Pasajero agota");
  await db.prepare("INSERT INTO puntos_movimientos (owner_type, owner_id, kind, amount) VALUES ('rider', ?, 'prueba', 50)").run(quien.id);
  const cg = await post("/puntos/rider/canjear", { ...biz(quien), premioId: pG.data.id });
  check("se canjea el último del cupo", cg.status === 200, cg);
  check("cupo agotado: ya no trae etiqueta", !(await lista()).find((b) => b.id === agot.businessId).premio);
  // 4) La propuesta guarda municipio vacío (vale el del negocio aunque se cambie)
  check("propuesta sin municipio copiado", (await db.prepare("SELECT city FROM puntos_premios WHERE id = ?").get(pG.data.id)).city === null);
  // 5) Negocio en revisión no propone
  await db.prepare("UPDATE businesses SET status = 'pendiente' WHERE id = ?").run(otro.businessId);
  const enRev = await post("/business/puntos/proponer", { ...biz(otro), title: "Algo", valorPesos: 10 });
  check("negocio en revisión no propone", enRev.status === 409, enRev);
  // 6) Premio de un negocio en revisión no se ve ni se canjea
  const stOtro = (await post("/puntos/rider", biz(pas))).data;
  check("premio de negocio en revisión no sale en Mis monedas", !stOtro.canje.premios.some((p) => p.id === sinCity.data.id));
  const cOtro = await post("/puntos/rider/canjear", { ...biz(pas), premioId: sinCity.data.id });
  check("ni se canjea", cOtro.status === 409, cOtro);
  await db.prepare("UPDATE businesses SET status = 'aprobado' WHERE id = ?").run(otro.businessId);
  // 7) "Quitar" de algo que ya aprobaron: avisa en vez de decir que se quitó
  const pQ = await post("/business/puntos/proponer", { ...biz(soloChof), title: "Otro premio", valorPesos: 10 });
  await db.prepare("UPDATE puntos_premios SET estado = 'aprobado', cost = 50, active = 1 WHERE id = ?").run(pQ.data.id);
  const qQ = await post("/business/puntos/pausar", { ...biz(soloChof), premioId: pQ.data.id });
  check("'Quitar' de uno ya aprobado no lo borra (solo pausa)", qQ.status === 200 && !qQ.data.retirado && !!(await db.prepare("SELECT id FROM puntos_premios WHERE id = ?").get(pQ.data.id)), qQ);

  // Nada público trae teléfonos ni PIN
  const txt = JSON.stringify([L, det.data, sp]);
  check("no se filtran teléfonos/PIN", !txt.includes(aliado.phone) && !txt.includes(aliado.pin) && !txt.includes(pas.phone));

  await db.close();
  console.log(`\n${pass} bien, ${fail} mal`);
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => { console.error(e); try { await db.close(); } catch {} process.exit(1); });
