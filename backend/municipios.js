// Los 2,478 municipios de México (catálogo del INEGI, 24-dic-2026) y cómo va
// cada uno: para «¿Dónde está MotoVecino?», la lista de espera y el admin.
// Esto es solo lo que se LEE en pantalla: abrir un municipio de verdad se sigue
// haciendo en cities.js.
const DATA = require("./municipios.json"); // { estado: [[clave INEGI, nombre], …] }
const { estadoById, ESTADOS_LISTA } = require("./estados");

// Requisitos que ve el chofer (decididos por el dueño, 24-dic-2026).
const META = { abrir: 10, choferes: 20, viajes: 200 };

// Municipios donde ya se trabaja. status: "servicio" (hay choferes trabajando),
// "prueba" (mes de prueba) o "sumando" (la app funciona, faltan choferes).
// registro: el alta de choferes está abierta (quiero-ser-chofer.html).
// ciudad: su id en cities.js, para dejarlo elegido en el registro.
// nota: aclaración para no prometer de más.
const ACTIVOS = {
  "31089": { status: "servicio", registro: true, ciudad: "ticul" }, // Ticul
  "27004": { status: "prueba", registro: true, ciudad: "tamulte", nota: "Por ahora solo en Tamulté de las Sabanas" }, // Centro, Tabasco
  "31079": { status: "sumando", registro: true, ciudad: "tekax" }, // Tekax
  "31056": { status: "sumando", registro: true, ciudad: "oxkutzcab" }, // Oxkutzcab
  "31003": { status: "sumando", registro: true, ciudad: "akil" }, // Akil
  "31011": { status: "sumando", registro: false }, // Celestún (registro cerrado)
};

const BY_ID = new Map();
for (const [estado, list] of Object.entries(DATA)) for (const [id, name] of list) BY_ID.set(id, { id, name, estado });

const municipioById = (id) => (typeof id === "string" && BY_ID.get(id)) || null;
const activo = (id) => ACTIVOS[id] || null;
const municipiosDe = (estado) => (estadoById(estado) ? DATA[estado].map(([id]) => BY_ID.get(id)) : null);

module.exports = { META, ACTIVOS, activo, municipioById, municipiosDe, ESTADOS_LISTA };
