module.exports = {
  // Sube esta fecha cada vez que cambie el TEXTO del aviso legal o el
  // contrato (no por cambios de marca/cosméticos) — es lo que queda grabado
  // como "versión que aceptó" cada chofer al registrarse.
  AVISO_LEGAL_VERSION: "2026-12-24", // 24-dic: lista de espera por estado en el aviso de privacidad. 21-dic: «Entrar con Google» en el aviso de privacidad (solo se guarda el número de cuenta de Google, no el correo). 20-dic (b): «Faltas del pasajero» (no llegar o cancelar con el chofer ya cerca; 3 en 7 días = pausa). 20-dic: contrato y aviso legal para cualquier estado (no solo Yucatán), multas/operativos, cuenta personal, sin cuota mensual, periodo de prueba. 19-dic: foto de la INE del chofer (se borra a los 30 días). 27-nov: chat de viajes agendados (se guarda 30 días). 26-nov: «Otra agrupación» se llama «MotoVecino Ticul Choferes» en Ticul. 23-nov: número del mototaxi (lo ve el pasajero y va en el padrón). 19-nov: «Otra agrupación» en el padrón (18-nov: padrón de choferes en el aviso de privacidad)
  LAUNCH_DATE: "2026-08-14",
  // Cuota mensual descontinuada 2026-09-08: ya no se cobra, solo queda el
  // cobro por viaje (SERVICE_FEE). En 0 para que las pantallas de chofer y
  // admin dejen de mostrar/pedir mensualidad — mismo patrón que ya se usaba
  // para desactivar SERVICE_FEE en un pueblo que todavía no cobra por viaje.
  MONTHLY_FEE: 0,
  // Cuota de la app por viaje, la misma en todos los pueblos: es el cobro de
  // la plataforma, no la tarifa del gremio (esa sí cambia de pueblo a pueblo).
  SERVICE_FEE: 2,
  // Desde cuándo aplica esa cuota en Tekax. Los viajes anteriores a esta
  // fecha se marcan como ya liquidados: no se le puede cobrar a un chofer
  // por viajes que hizo cuando la cuota todavía no existía aquí.
  SERVICE_FEE_START_DATE: "2026-08-27",
  // Los viajes de taxi no tienen tarifa fija (se negocian directo con el
  // pasajero), así que en vez de SERVICE_FEE fijo se cobra un % de lo que
  // el chofer reporta al completar el viaje, con tope para que un viaje muy
  // caro no pague una cuota desproporcionada.
  TAXI_COMMISSION_RATE: 0.06,
  TAXI_COMMISSION_CAP: 100,
  // Cobro de espera del taxi (ej. lo hacen esperar en el destino mientras el
  // pasajero hace algo) — $100/hora que ya cobraban por su cuenta, pasado a
  // por minuto. Se le suma al precio acordado antes de calcular la comisión
  // de arriba, no es aparte — el chofer lo activa/detiene desde la app
  // (ver chofer.html) y el total se agrega solo al precio final.
  TAXI_WAIT_RATE_PER_MIN: 2,
  // Minutos gratis de espera en la RECOGIDA (desde que el taxista toca "Ya
  // llegué"). Pasando esto la espera se cobra sola a TAXI_WAIT_RATE_PER_MIN,
  // hasta que toca "Iniciar viaje". El pasajero lo ve en vivo en su pantalla.
  TAXI_PICKUP_GRACE_MIN: 5,
  // null = prueba gratis indefinida, sin fecha de corte automática.
  TRIAL_END_DATE: null,
  // Un chofer "disponible" a más de esto de quien está mirando el mapa no es
  // realista que llegue por él, ya sea un pasajero viendo el mapa o un chofer
  // viendo a sus compañeros. Mismo radio que usa el matcheo de viajes nuevos.
  MAX_MATCH_DISTANCE_KM: 8,
  // El taxi sí hace viajes foráneos (a Peto, Xul, etc. — ~50 km a la redonda
  // de Tekax) porque no tiene tarifa fija, cobra comisión sobre lo acordado
  // con el pasajero — un mototaxi no. Este radio más amplio de emparejamiento
  // solo aplica a viajes tipo taxi (ver rides.js/drivers.js/realtime.js);
  // moto se queda con el de arriba, sin cambios.
  MAX_MATCH_DISTANCE_KM_TAXI: 60,
  // Anticipo sugerido para taxi foráneo (recogida fuera del radio normal del
  // pueblo, ej. una comisaría): % del precio acordado que la app le propone
  // al chofer al aceptar. Él lo puede cambiar o quitar — es una sugerencia,
  // no una regla. Cubre la ida en vacío si el pasajero no aparece.
  DEPOSIT_SUGGESTED_RATE: 0.5,
  // Un viaje foráneo de taxi puede tardar más de una hora solo en llegar a
  // recoger (50 km + esperar el anticipo) — con el límite normal de moto se
  // cancelaba solo a medio camino.
  ABANDONED_AFTER_MIN_TAXI: 180,
  // Taxi con ofertas (estilo inDrive): el pasajero propone un precio, cada
  // chofer lo acepta o manda una contraoferta, y el pasajero escoge. Eso toma
  // más que el minuto que se le da al mototaxi (precio fijo, aceptar directo).
  TAXI_SEARCH_MS: 5 * 60 * 1000,
  // Una contraoferta sin respuesta del pasajero se vence sola, para que el
  // chofer no se quede esperando y pueda tomar otro viaje.
  TAXI_OFFER_TTL_SEC: 120,
  // "Propón tu precio": cuánto más puede pedir el chofer en su contraoferta,
  // sobre lo que ofreció el pasajero (5-oct-2026, lo decidió el usuario).
  MOTO_OFFER_MAX_UP: 40,
  TAXI_OFFER_MAX_UP: 100,
  // Si un chofer no manda su ubicación en este tiempo probablemente cerró la
  // app o se quedó sin señal — no debería seguir apareciendo como disponible.
  DRIVER_STALE_SECONDS: 90,
  // Cuántos choferes por ciudad reciben la insignia de "fundador" (los
  // primeros en darse de alta, automático, sin depender de viajes).
  FOUNDER_SLOTS: 10,
  // "Negocio fundador" (28-oct-2026, lo decidió el usuario): todo negocio dado
  // de alta antes de esta fecha lleva la insignia para siempre y sale arriba en
  // la lista. Es hasta el 31-mar-2027 a medianoche de Mérida (UTC-6), igual que
  // el premio de choferes (28-nov-2026: el dueño lo extendió). En UTC como
  // se guarda created_at.
  BUSINESS_FOUNDER_UNTIL: "2027-04-01 06:00:00",
  // Mínimo para salir en la lista de Negocios (8-nov-2026, lo decidió el
  // usuario): logo + portada + este número de productos disponibles con foto.
  BUSINESS_MIN_PRODUCTS: 3,
  // Los negocios dados de alta antes de BUSINESS_RULES_FROM siguen con la regla
  // vieja (un producto o pedido especial) hasta BUSINESS_GRACE_UNTIL, para que
  // les dé tiempo de completar su perfil sin desaparecer de golpe. UTC.
  BUSINESS_RULES_FROM: "2026-11-10 06:00:00",
  BUSINESS_GRACE_UNTIL: "2026-11-24 06:00:00",
};
