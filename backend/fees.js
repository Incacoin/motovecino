const { TAXI_COMMISSION_RATE, TAXI_COMMISSION_CAP } = require("./constants");
const { serviceFeeFor } = require("./cities");

// Moto paga SERVICE_FEE fijo por viaje. Taxi no tiene tarifa fija (se
// negocia directo con el pasajero), así que paga un % de lo que el chofer
// reportó al completar el viaje, con tope.
// "1 viaje sin la cuota de $2" (Monedas, puntosPremios.js): ese viaje en moto
// no paga cuota; el pasajero pagó $2 menos y el chofer se quedó con todo.
// Municipio en prueba sin costo (19-dic-2026, cities.js feeFreeUntil, ej.
// Tamulté): sus viajes en moto creados antes de la fecha pagan $0. Para eso
// la fila debe traer city y created_at; sin ellos cobra SERVICE_FEE normal.
function rideFee(ride) {
  if (ride.ride_type !== "taxi" && Number(ride.sin_cuota) === 1) return 0;
  if (ride.ride_type === "taxi") {
    return Math.min((ride.agreed_price || 0) * TAXI_COMMISSION_RATE, TAXI_COMMISSION_CAP);
  }
  return serviceFeeFor(ride.city, ride.created_at);
}

module.exports = { rideFee };
