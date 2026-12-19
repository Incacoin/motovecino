// Prueba de la INE de choferes nuevos (19-dic-2026):
//  - el registro pide INE de frente y de atrás;
//  - se guarda aparte (ine_fotos), NO en data/img ni en el respaldo;
//  - solo el admin de ese municipio la ve, y queda en Movimientos;
//  - al aprobar con «Revisé su INE» el chofer queda con ine_verificada_at;
//  - rechazada → se borra en el momento; resuelta → se borra a los 30 días.
//   BASE=http://localhost:3077 node tools/test-ine.js
const path = require("node:path");
process.loadEnvFile(path.join(__dirname, "..", ".env"));
const BASE = process.env.BASE || "http://localhost:3077";
if (!/^https?:\/\/(localhost|127\.0\.0\.1)[:/]/.test(BASE)) throw new Error("Esto solo se corre en localhost: " + BASE);
const ADMIN = process.env.ADMIN_PIN;
const db = require("../db");
const { dumpAll } = require("../pgData");
const { purgeOldPersonalData } = require("../retention");
const TI = { lat: 20.39528, lng: -89.53389 }; // centro de Ticul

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
  const res = await fetch(BASE + "/api" + url, { method, headers: { "Content-Type": "application/json", "X-Forwarded-For": "10.77.0.19" }, body: body ? JSON.stringify(body) : undefined });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}
const post = (u, b) => api("POST", u, b);
const stamp = String(Date.now()).slice(-6);
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const JPG = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==";
// INE con contenido propio, para poder buscarla en el respaldo.
const INE_F = `data:image/jpeg;base64,SU5FRlJFTlRF${stamp}AA==`;
const INE_R = `data:image/jpeg;base64,SU5FUkVWRVJTTw${stamp}AA==`;

async function main() {
  const base = {
    photo: JPG, photoPlaca: JPG, signature: PNG, acceptedLegal: true, vehicleType: "moto", city: "ticul", lat: TI.lat, lng: TI.lng,
    emergencyContactName: "Mamá", emergencyContactPhone: "9990000000", vehicleColor: "Rojo", grupo: "Jaguar", numeroUnidad: "77",
  };
  const tel = (p) => `${p}${stamp}`.slice(0, 10);

  const sinIne = await post("/chofer-solicitudes", { ...base, name: `Sin INE ${stamp}`, phone: tel("96100") });
  check("sin INE no se puede registrar", sinIne.status === 400 && /INE/.test(sinIne.data?.error || ""), sinIne);
  const media = await post("/chofer-solicitudes", { ...base, name: `Media INE ${stamp}`, phone: tel("96100"), ineFrente: INE_F });
  check("solo el frente no alcanza", media.status === 400 && /INE/.test(media.data?.error || ""), media);
  const mala = await post("/chofer-solicitudes", { ...base, name: `Mala INE ${stamp}`, phone: tel("96100"), ineFrente: "hola", ineReverso: INE_R });
  check("INE que no es foto no", mala.status === 400, mala);

  const ok = await post("/chofer-solicitudes", { ...base, name: `Con INE ${stamp}`, phone: tel("96100"), ineFrente: INE_F, ineReverso: INE_R });
  check("registro con INE", ok.status === 201, ok);
  const app = await db.prepare("SELECT id, photo, photo_placa, signature FROM driver_applications WHERE phone = ? ORDER BY id DESC").get(tel("96100"));
  const fila = app && await db.prepare("SELECT * FROM ine_fotos WHERE application_id = ?").get(app.id);
  check("INE guardada aparte, tal cual (no en data/img)", fila && fila.frente === INE_F && fila.reverso === INE_R && fila.city === "ticul", fila);
  check("la INE no quedó en las columnas de fotos", app && ![app.photo, app.photo_placa, app.signature].some((v) => v === INE_F || v === INE_R), app);

  // Respaldo: la INE nunca va a GitHub.
  const dump = JSON.stringify(await dumpAll(db));
  check("el respaldo no trae la INE", !dump.includes(INE_F.slice(23)) && !dump.includes(INE_R.slice(23)));

  // Admin: lista dice que trae INE; solo el municipio de la solicitud la ve.
  const list = await post("/admin/chofer-solicitudes/list", { adminPin: ADMIN, adminZone: "ticul", photoRefs: true });
  const enLista = (list.data || []).find((a) => a.id === app.id);
  check("lista: trae INE (sin mandar la foto)", enLista && enLista.tiene_ine && !JSON.stringify(enLista).includes(INE_F.slice(23)), enLista);
  const otro = await post(`/admin/chofer-solicitudes/${app.id}/ine`, { adminPin: ADMIN, adminZone: "tekax" });
  check("admin de otro municipio no la ve", otro.status === 404, otro);
  const sinPin = await post(`/admin/chofer-solicitudes/${app.id}/ine`, { adminPin: "nada" });
  check("sin PIN no la ve", sinPin.status === 401, sinPin.status);
  const ver = await post(`/admin/chofer-solicitudes/${app.id}/ine`, { adminPin: ADMIN, adminZone: "ticul" });
  check("admin de Ticul la ve", ver.status === 200 && ver.data.frente === INE_F && ver.data.reverso === INE_R, ver.status);
  const mov = await db.prepare("SELECT id FROM admin_audit WHERE action = ? AND target_id = ?").get("/admin/chofer-solicitudes/:id/ine", app.id);
  check("ver la INE queda en Movimientos", !!mov);

  // Aprobar con «Revisé su INE».
  const alta = await post("/admin/drivers", {
    adminPin: ADMIN, adminZone: "ticul", name: `Con INE ${stamp}`, phone: tel("96100"), acceptedLegal: true, vehicleType: "moto",
    grupo: "Jaguar", numeroUnidad: "77", applicationId: app.id, ineRevisada: true,
  });
  check("alta desde la solicitud", alta.status === 201, alta);
  const d = alta.data?.id && await db.prepare("SELECT ine_verificada_at FROM drivers WHERE id = ?").get(alta.data.id);
  check("chofer queda con INE verificada", d && !!d.ine_verificada_at, d);
  // «Revisé su INE» sin solicitud con INE: no cuenta.
  const alta2 = await post("/admin/drivers", { adminPin: ADMIN, adminZone: "ticul", name: `Sin Sol ${stamp}`, phone: tel("96200"), acceptedLegal: true, vehicleType: "moto", grupo: "Jaguar", numeroUnidad: "78", ineRevisada: true });
  const d2 = alta2.data?.id && await db.prepare("SELECT ine_verificada_at FROM drivers WHERE id = ?").get(alta2.data.id);
  check("sin solicitud con INE no se marca sola", alta2.status === 201 && d2 && !d2.ine_verificada_at, [alta2.status, d2]);
  // Casilla del padrón (choferes de antes, vista en persona).
  const marca = await post(`/admin/drivers/${alta2.data.id}/entrega`, { adminPin: ADMIN, adminZone: "ticul", que: "ine", hecho: true });
  check("casilla INE en el padrón", marca.status === 200 && !!marca.data.at, marca);
  const lista = await post("/admin/drivers/list", { adminPin: ADMIN, adminZone: "ticul" });
  const enPadron = (Array.isArray(lista.data) ? lista.data : lista.data?.drivers || []).find((x) => x.id === alta2.data.id);
  check("la lista de choferes trae la fecha de INE", enPadron && !!enPadron.ine_verificada_at, enPadron && Object.keys(enPadron).length);

  // Aprobada (y luego descartada por el admin al terminar el alta) → 30 días y se borra.
  const resuelta = await db.prepare("SELECT resolved_at FROM ine_fotos WHERE application_id = ?").get(app.id);
  check("al aprobar queda marcada como resuelta", resuelta && !!resuelta.resolved_at, resuelta);
  await post(`/admin/chofer-solicitudes/${app.id}/dismiss`, { adminPin: ADMIN, adminZone: "ticul" });
  await purgeOldPersonalData();
  check("a los pocos días sigue (por si hay aclaración)", !!(await db.prepare("SELECT id FROM ine_fotos WHERE application_id = ?").get(app.id)));
  await db.prepare("UPDATE ine_fotos SET resolved_at = datetime('now', '-31 days') WHERE application_id = ?").run(app.id);
  await purgeOldPersonalData();
  check("a los 30 días se borra sola", !(await db.prepare("SELECT id FROM ine_fotos WHERE application_id = ?").get(app.id)));

  // Pendiente olvidada: a los 90 días se borra igual.
  const ok3 = await post("/chofer-solicitudes", { ...base, name: `Olvidada ${stamp}`, phone: tel("96300"), ineFrente: INE_F, ineReverso: INE_R });
  const app3 = await db.prepare("SELECT id FROM driver_applications WHERE phone = ? ORDER BY id DESC").get(tel("96300"));
  await db.prepare("UPDATE ine_fotos SET created_at = datetime('now', '-91 days') WHERE application_id = ?").run(app3.id);
  await purgeOldPersonalData();
  check("pendiente de más de 90 días se borra", ok3.status === 201 && !(await db.prepare("SELECT id FROM ine_fotos WHERE application_id = ?").get(app3.id)));

  // Descartada SIN aprobar (duplicada, spam) → se borra en el momento.
  const ok5 = await post("/chofer-solicitudes", { ...base, name: `Descarte ${stamp}`, phone: tel("96500"), ineFrente: INE_F, ineReverso: INE_R });
  const app5 = await db.prepare("SELECT id FROM driver_applications WHERE phone = ? ORDER BY id DESC").get(tel("96500"));
  await post(`/admin/chofer-solicitudes/${app5.id}/dismiss`, { adminPin: ADMIN, adminZone: "ticul" });
  check("descartada sin aprobar: INE borrada al momento", ok5.status === 201 && !(await db.prepare("SELECT id FROM ine_fotos WHERE application_id = ?").get(app5.id)));

  // Rechazada → se borra en el momento.
  const ok4 = await post("/chofer-solicitudes", { ...base, name: `Rechazo ${stamp}`, phone: tel("96400"), ineFrente: INE_F, ineReverso: INE_R });
  const app4 = await db.prepare("SELECT id FROM driver_applications WHERE phone = ? ORDER BY id DESC").get(tel("96400"));
  await post(`/admin/chofer-solicitudes/${app4.id}/reject`, { adminPin: ADMIN, adminZone: "ticul", reason: "zona" });
  check("rechazada: INE borrada al momento", ok4.status === 201 && !(await db.prepare("SELECT id FROM ine_fotos WHERE application_id = ?").get(app4.id)));
  const yaNo = await post(`/admin/chofer-solicitudes/${app4.id}/ine`, { adminPin: ADMIN, adminZone: "ticul" });
  check("después de borrada ya no se puede ver", yaNo.status === 404, yaNo.status);

  console.log(`\n${fail ? "✗" : "✓"} ${pass} bien, ${fail} mal`);
  await db.close?.();
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error("Error:", e);
  process.exit(1);
});
