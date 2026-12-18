const { SERVICE_FEE, TAXI_COMMISSION_RATE, TAXI_COMMISSION_CAP } = require("./constants");

// Moto paga SERVICE_FEE fijo por viaje. Taxi no tiene tarifa fija (se
// negocia directo con el pasajero), así que paga un % de lo que el chofer
// reportó al completar el viaje, con tope.
// "1 viaje sin la cuota de $2" (Monedas, puntosPremios.js): ese viaje en moto
// no paga cuota; el pasajero pagó $2 menos y el chofer se quedó con todo.
function rideFee(ride) {
  if (ride.ride_type !== "taxi" && Number(ride.sin_cuota) === 1) return 0;
  if (ride.ride_type === "taxi") {
    return Math.min((ride.agreed_price || 0) * TAXI_COMMISSION_RATE, TAXI_COMMISSION_CAP);
  }
  return SERVICE_FEE;
}

module.exports = { rideFee };
