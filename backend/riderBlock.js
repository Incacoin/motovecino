// Pasajeros que piden y no salen (26-nov-2026). Ticul: un pasajero nuevo pidió
// varias veces ofreciendo de más, nunca salió y no contestó. Cada viaje falso
// le cuesta gasolina y tiempo al chofer.
//
// Dos frenos, los dos por NÚMERO de teléfono (el registro exige código por
// WhatsApp, así que detrás hay un número real):
//  1) Bloqueo a mano desde el panel (tabla blocked_phones). Sigue aunque se
//     borre la cuenta y se registre otra vez con el mismo número.
//  2) Pausa automática: AUTO_LIMIT veces «El pasajero no llegó» en AUTO_DAYS
//     días, de al menos AUTO_MIN_DRIVERS choferes distintos (un solo chofer
//     no puede pausar a nadie). Solo cuentan viajes donde el chofer ya había
//     marcado «Llegué» (arrived_at_ms): cancelar desde lejos con ese motivo
//     no cuenta. Se quita con «Desbloquear» en el panel, que
//     pone riders.no_show_reset_at y desde ahí se vuelve a contar.
// Ninguno de los dos toca viajes ya en curso: solo impide pedir nuevos.
const db = require("./db");

const NO_SHOW_REASON = "El pasajero no llegó"; // texto exacto del botón en chofer.html
const AUTO_LIMIT = 3;
const AUTO_DAYS = 7;
const AUTO_MIN_DRIVERS = 2;
// Cancelar con el chofer cerca (19-dic-2026): si el pasajero cancela cuando su
// chofer ya está a LATE_CANCEL_KM o menos del punto de encuentro (o ya llegó),
// también es falta. Cancelar recién aceptado (LATE_CANCEL_GRACE_S) no cuenta.
const LATE_CANCEL_KM = 0.5;
const LATE_CANCEL_GRACE_S = 60;
// …y solo si desde que aceptó se acercó al menos esto (un chofer que aceptó
// a 400 m y nunca se movió no «hizo el camino»).
const LATE_CANCEL_MIN_APPROACH_M = 200;

// Condición SQL de «esta cancelación es falta del pasajero», para el viaje con
// alias `a`. Misma regla en la pausa automática y en el panel.
function faultSql(a) {
  return `(${a}.status = 'cancelado' AND (
    (${a}.cancelled_by = 'driver' AND ${a}.cancel_reason = '${NO_SHOW_REASON}' AND ${a}.arrived_at_ms IS NOT NULL)
    OR (${a}.cancelled_by = 'rider' AND ${a}.late_cancel_m IS NOT NULL)))`;
}

const MSG_MANUAL = "Tu cuenta está pausada. Escríbenos desde «Ayuda» para saber más.";
const MSG_AUTO = "Tu cuenta está pausada porque varias veces no llegaste al punto de encuentro o cancelaste cuando tu chofer ya estaba por llegar. Escríbenos desde «Ayuda» para reactivarla.";

// Faltas recientes (después del último «Desbloquear»).
async function recentNoShows(riderId) {
  const row = await db.prepare(
    `SELECT COUNT(*) AS n, COUNT(DISTINCT r.driver_id) AS choferes
     FROM rides r JOIN riders p ON p.id = r.rider_id
     WHERE r.rider_id = ? AND ${faultSql("r")}
       AND r.updated_at >= datetime('now', '-${AUTO_DAYS} days')
       AND (p.no_show_reset_at IS NULL OR r.updated_at > p.no_show_reset_at)`
  ).get(riderId);
  return { n: Number(row?.n) || 0, choferes: Number(row?.choferes) || 0 };
}

// null si puede pedir; si no, { manual, message }.
async function riderBlock(rider) {
  if (!rider) return null;
  const manual = await db.prepare("SELECT phone FROM blocked_phones WHERE phone = ?").get(rider.phone);
  if (manual) return { manual: true, message: MSG_MANUAL };
  const { n, choferes } = await recentNoShows(rider.id);
  if (n >= AUTO_LIMIT && choferes >= AUTO_MIN_DRIVERS) return { manual: false, message: MSG_AUTO };
  return null;
}

// Para las rutas: responde 403 y regresa true si está pausado.
async function rejectIfBlocked(rider, res) {
  const b = await riderBlock(rider);
  if (!b) return false;
  res.status(403).json({ error: b.message, blocked: true });
  return true;
}

module.exports = { riderBlock, rejectIfBlocked, recentNoShows, faultSql, LATE_CANCEL_KM, LATE_CANCEL_GRACE_S, LATE_CANCEL_MIN_APPROACH_M, NO_SHOW_REASON, AUTO_LIMIT, AUTO_DAYS, AUTO_MIN_DRIVERS };
