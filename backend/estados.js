// Los 32 estados de México (24-dic-2026): en qué estado cae una ubicación.
// Solo sirve para el NOMBRE que ve la persona ("MotoVecino Campeche"), la lista
// de espera y el cuadro «Fuera de zona» del admin. No abre servicio en ningún
// lado: eso lo sigue decidiendo cities.js.
// estados.json: contornos (lng, lat) sacados de los límites de INEGI,
// simplificados; justo en la raya puede salir el vecino.
const ESTADOS = require("./estados.json").map((e) => {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of e.polys) for (const [x, y] of p[0]) {
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  return { ...e, box: [minX, minY, maxX, maxY] };
});
const BY_ID = new Map(ESTADOS.map((e) => [e.id, { id: e.id, label: e.label }]));

function inRing(ring, x, y) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// Playas e islas chicas (Isla Mujeres, El Cuyo) pueden quedar fuera del dibujo:
// ahí vale el estado más cercano a menos de esos km. Solo en estos cuadros, donde
// no hay otro país cerca (en la frontera, Laredo o Belice NO son México).
// [latMin, latMax, lngMin, lngMax, km]
const COSTAS = [
  [18.6, 25, -180, 0, 12],      // centro del país: ningún vecino cerca
  [15.4, 18.6, -105, -92.6, 3], // Guerrero, Oaxaca, Chiapas (Acapulco)
  [18, 18.6, -96, -91, 3],      // sur de Veracruz, Tabasco, Cd. del Carmen
  [25, 31, -118, -105, 3],      // Sonora, Sinaloa, Baja California Sur
  [31, 31.6, -118, -113, 3],    // Puerto Peñasco, San Felipe
  [31.6, 32.4, -118, -115.5, 3], // Ensenada
  [25, 25.7, -97.9, -96, 3],    // Tamaulipas, al sur de Matamoros
];

function nearestKm(e, x, y) {
  const k = Math.cos((y * Math.PI) / 180) * 111.2;
  let best = Infinity;
  for (const p of e.polys) {
    const r = p[0];
    for (let i = 1; i < r.length; i++) {
      const ax = (r[i - 1][0] - x) * k, ay = (r[i - 1][1] - y) * 111.2;
      const dx = (r[i][0] - x) * k - ax, dy = (r[i][1] - y) * 111.2 - ay;
      const len = dx * dx + dy * dy;
      const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
      best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
    }
  }
  return best;
}

// { id, label } del estado, o null si está en otro país (o no hay ubicación).
function estadoAt(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  for (const e of ESTADOS) {
    if (lng < e.box[0] || lng > e.box[2] || lat < e.box[1] || lat > e.box[3]) continue;
    if (e.polys.some((p) => inRing(p[0], lng, lat) && !p.slice(1).some((h) => inRing(h, lng, lat)))) return BY_ID.get(e.id);
  }
  const costa = COSTAS.find((c) => lat >= c[0] && lat <= c[1] && lng >= c[2] && lng <= c[3]);
  if (!costa) return null;
  let best = null, bestKm = costa[4];
  for (const e of ESTADOS) {
    if (lng < e.box[0] - 0.2 || lng > e.box[2] + 0.2 || lat < e.box[1] - 0.2 || lat > e.box[3] + 0.2) continue;
    const km = nearestKm(e, lng, lat);
    if (km < bestKm) { bestKm = km; best = e; }
  }
  return best ? BY_ID.get(best.id) : null;
}

const estadoById = (id) => BY_ID.get(id) || null;

module.exports = { estadoAt, estadoById, ESTADOS_LISTA: [...BY_ID.values()] };
