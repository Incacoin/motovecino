const db = require("./db");
const { pruneUnusedImages } = require("./imageStore");

// El Aviso de Privacidad (frontend/aviso-privacidad.html, sección 6) promete
// que el detalle de los viajes no se guarda más de 1 año. Este barrido es lo
// que cumple esa promesa: si se cambia el plazo aquí, hay que cambiarlo allá.
const RETENTION_DAYS = 365;
// Fotos de comprobantes de anticipo (misma promesa, sección del Aviso sobre
// anticipos) — si se cambia aquí, cambiarlo allá.
const RECEIPT_RETENTION_DAYS = 90;
// Mensajes del chat de viajes agendados (booking_messages): solo sirven para
// coordinar ese viaje y aclarar una queja reciente.
const BOOKING_CHAT_RETENTION_DAYS = 30;
// INE de solicitudes de chofer (Aviso de Privacidad, punto 06): 30 días después
// de aprobar/descartar la solicitud; si nadie la resuelve, a los 90 de llegar.
// Si se cambia aquí, cambiarlo allá.
const INE_RETENTION_DAYS = 30;
const INE_PENDIENTE_MAX_DAYS = 90;
// Lista de espera (routes/espera.js): 1 año desde la última vez que se anotó.
const ESPERA_RETENTION_DAYS = 365;

// Una vez al día basta — el plazo se mide en días, no en minutos.
const PURGE_INTERVAL_MS = 24 * 60 * 60 * 1000;

// No se borra el viaje en sí: fecha, tarifa, chofer, estado y el conteo de
// viajes del pasajero (insignia VIP) siguen sirviendo para cobros y
// contabilidad. Lo que se quita es lo que dice DÓNDE estuvo la persona:
// las referencias escritas se borran y las coordenadas se redondean a 2
// decimales (~1 km), que ya no señala una casa pero sí deja ver en qué zona
// del pueblo hubo viajes. pickup_lat/lng son NOT NULL, por eso se redondean
// en vez de dejarlos en NULL. share_token se borra para que la liga pública
// de seguimiento de ese viaje deje de funcionar.
async function purgeOldPersonalData() {
  try {
    const rides = await db
      .prepare(
        `UPDATE rides
         SET pickup_label = NULL,
             dest_label = NULL,
             pickup_lat = ROUND(pickup_lat, 2),
             pickup_lng = ROUND(pickup_lng, 2),
             dest_lat = ROUND(dest_lat, 2),
             dest_lng = ROUND(dest_lng, 2),
             share_token = NULL
         WHERE julianday('now') - julianday(created_at) > ?
           AND (pickup_label IS NOT NULL OR dest_label IS NOT NULL OR share_token IS NOT NULL
                OR pickup_lat != ROUND(pickup_lat, 2) OR pickup_lng != ROUND(pickup_lng, 2)
                OR dest_lat != ROUND(dest_lat, 2) OR dest_lng != ROUND(dest_lng, 2))`
      )
      .run(RETENTION_DAYS);

    const activity = await db
      .prepare("DELETE FROM driver_activity_log WHERE julianday('now') - julianday(connected_at) > ?")
      .run(RETENTION_DAYS);

    // Viajes agendados (routes/bookings.js) de hace más de un año: el viaje que
    // salió queda en rides (ya anonimizado arriba); la agenda ya no sirve.
    await db.prepare("DELETE FROM booking_messages WHERE julianday('now') - julianday(created_at) > ?").run(BOOKING_CHAT_RETENTION_DAYS);
    await db.prepare("DELETE FROM booking_offers WHERE booking_id IN (SELECT id FROM ride_bookings WHERE julianday('now') - julianday(created_at) > ?)").run(RETENTION_DAYS);
    await db.prepare("DELETE FROM booking_push_subs WHERE booking_id IN (SELECT id FROM ride_bookings WHERE julianday('now') - julianday(created_at) > ?)").run(RETENTION_DAYS);
    await db.prepare("DELETE FROM ride_bookings WHERE julianday('now') - julianday(created_at) > ?").run(RETENTION_DAYS);

    // La foto del comprobante del anticipo trae datos bancarios del pasajero
    // y solo sirve para aclarar un problema recién pasado — se borra mucho
    // antes que el resto. El monto y la fecha de confirmación se quedan
    // (son el registro de lo que recibió el chofer).
    const receipts = await db
      .prepare(
        "UPDATE rides SET deposit_receipt = NULL WHERE deposit_receipt IS NOT NULL AND julianday('now') - julianday(created_at) > ?"
      )
      .run(RECEIPT_RETENTION_DAYS);

    // Comprobantes de pedidos a negocios: traen datos bancarios.
    await db
      .prepare(
        "UPDATE business_orders SET receipt = NULL WHERE receipt IS NOT NULL AND julianday('now') - julianday(created_at) > ?"
      )
      .run(RECEIPT_RETENTION_DAYS);

    // Foto de "entregado sin clave": solo sirve para aclarar esa entrega.
    await db
      .prepare(
        "UPDATE rides SET delivery_photo = NULL WHERE delivery_photo IS NOT NULL AND julianday('now') - julianday(created_at) > ?"
      )
      .run(RECEIPT_RETENTION_DAYS);

    await db.prepare("DELETE FROM lista_espera WHERE julianday('now') - julianday(updated_at) > ?").run(ESPERA_RETENTION_DAYS);

    // INE de solicitudes de chofer: solo sirve para revisar al chofer al darlo
    // de alta. Después queda la fecha de «INE verificada», no la foto.
    await db.prepare(
      "DELETE FROM ine_fotos WHERE (resolved_at IS NOT NULL AND julianday('now') - julianday(resolved_at) > ?) OR julianday('now') - julianday(created_at) > ?"
    ).run(INE_RETENTION_DAYS, INE_PENDIENTE_MAX_DAYS);

    // Fotos de perfil que ya nadie usa (cambiaron su foto o se borró la
    // cuenta): fuera del disco, y el respaldo las quita también de GitHub.
    await pruneUnusedImages(db);

    if (rides.changes || activity.changes || receipts.changes) {
      console.log(`[retention] ${rides.changes} viajes anonimizados, ${activity.changes} registros de conexión borrados, ${receipts.changes} comprobantes borrados`);
    }
    return { rides: rides.changes, activity: activity.changes, receipts: receipts.changes };
  } catch (err) {
    // Igual que sweepStaleRides: un error aquí no debe tumbar el servidor.
    console.error("[retention] error:", err);
    return null;
  }
}

function startRetentionSchedule() {
  purgeOldPersonalData();
  setInterval(purgeOldPersonalData, PURGE_INTERVAL_MS);
}

module.exports = { startRetentionSchedule, purgeOldPersonalData, RETENTION_DAYS };
