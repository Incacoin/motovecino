// Calle del punto de encuentro y del destino para el chofer (9-dic-2026).
// Un chofer pidió verla "por calle" y no solo en el mapa: aquí se ubican así.
// Con los cruces de /lugares/<pueblo>.json (los mismos del buscador del
// pasajero, sin servicios de pago) se arma "Calle 23 entre 26 y 28" o
// "Calle 23 x 26". Es aproximado: el punto lo marcó el pasajero en el mapa.
(function () {
  const files = new Map(); // archivo -> Promise<{ cruces: [{a, b, p, aprox}] }>
  const resolved = new Map(); // celda de ~100 m -> Promise<archivo | null>

  // Con señal débil la petición puede quedarse colgada: a los 6 s se da por
  // fallida (y no se guarda) para que el chofer vea lo de antes y se reintente.
  function getJson(url, missingOk) {
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = setTimeout(() => ctrl && ctrl.abort(), 6000);
    return Promise.race([
      fetch(url, ctrl ? { signal: ctrl.signal } : undefined).then((r) => (r.ok ? r.json() : missingOk && r.status === 404 ? null : Promise.reject(new Error("HTTP " + r.status)))),
      new Promise((_, rej) => setTimeout(() => rej(new Error("tiempo")), 6500)),
    ]).finally(() => clearTimeout(timer));
  }

  function loadFile(name) {
    if (!files.has(name)) {
      // 404 = ese lugar no tiene lista de calles (no es falla de señal).
      files.set(name, getJson("/lugares/" + name + ".json", true)
        .then((data) => (!data ? { cruces: [] } : {
          cruces: Object.entries(data.cruces || {}).map(([k, p]) => {
            const [a, b] = k.split("x");
            return { a, b, lat: p[0], lng: p[1], aprox: !!p[2] };
          }),
        }))
        .catch((e) => { files.delete(name); throw e; }));
    }
    return files.get(name);
  }

  // Igual que en la app del pasajero: Progreso va por comisarías.
  function fileAt(lat, lng) {
    const key = lat.toFixed(3) + "," + lng.toFixed(3);
    if (!resolved.has(key)) {
      resolved.set(key, getJson(`/api/cities/resolve?lat=${lat}&lng=${lng}`)
        .then((d) => {
          if (!d.city) return null;
          if (d.rideStyle === "comisarias") return d.comisaria && d.comisaria.id ? `${d.city}-${d.comisaria.id}` : null;
          return d.comisaria && d.comisaria.id ? `${d.city}-${d.comisaria.id}` : d.city;
        })
        .catch((e) => { resolved.delete(key); throw e; }));
    }
    return resolved.get(key);
  }

  // Metros en un plano local (distancias cortas, dentro del municipio).
  function toXY(lat, lng, lat0) {
    return { x: lng * 111320 * Math.cos((lat0 * Math.PI) / 180), y: lat * 110540 };
  }
  function segDist(p, a, b) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2)) : 0;
    return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
  }

  // Lo que se le dice al chofer. null si no hay cruces cerca (fuera del mapa
  // de calles): entonces solo queda el mapa, como antes.
  function describeWith(data, lat, lng) {
    if (!data || !data.cruces.length) return null;
    const P = toXY(lat, lng, lat);
    const pts = data.cruces.map((c) => ({ ...c, ...toXY(c.lat, c.lng, lat) }));
    let C = null, dC = Infinity;
    for (const c of pts) {
      const d = Math.hypot(c.x - P.x, c.y - P.y);
      if (d < dC) { dC = d; C = c; }
    }
    if (!C || dC > 250) return null;
    // Versión general para la SOLICITUD (antes de aceptar): solo el cruce más
    // cercano, «Por la 15 x 40». Va dentro de cada respuesta como «general».
    const la = (n) => (/^\d/.test(n) ? "la " + n : n);
    const general = `Por ${la(C.a)} x ${C.b}`;
    const out = (o) => ({ ...o, general });
    const calle = (n) => "Calle " + n;
    if (dC <= 20) return out({ text: `${calle(C.a)} x ${C.b}`, sub: "En la esquina", aprox: C.aprox });
    // ¿Sobre qué calle queda? La cuadra (de C a la esquina vecina) más cercana
    // al punto. Entre esquinas igual de cerca gana la más próxima a C (la
    // de junto, no una más lejos sobre la misma calle).
    let best = null;
    for (const n of pts) {
      if (n === C) continue;
      const shared = n.a === C.a || n.b === C.a ? C.a : n.a === C.b || n.b === C.b ? C.b : null;
      if (!shared) continue;
      const span = Math.hypot(n.x - C.x, n.y - C.y);
      if (span < 15 || span > 250) continue;
      const d = segDist(P, C, n);
      if (!best || d < best.d - 5 || (d < best.d + 5 && span < best.span)) {
        best = { d, span, shared, from: shared === C.a ? C.b : C.a, to: n.a === shared ? n.b : n.a, aprox: C.aprox || n.aprox };
      }
    }
    if (best && best.d <= 35) {
      const [x, y] = [best.from, best.to].sort((m, k) => (parseInt(m, 10) || 0) - (parseInt(k, 10) || 0));
      return out({ text: `${calle(best.shared)} entre ${x} y ${y}`, sub: `Cerca de la esquina ${C.a} x ${C.b}`, aprox: best.aprox });
    }
    return out({ text: `Cerca de ${calle(C.a).toLowerCase()} x ${C.b}`, sub: `A unos ${Math.round(dC / 10) * 10} m de esa esquina`, aprox: C.aprox });
  }

  // Promesa con { text, sub, aprox }, o null si ahí no hay calles conocidas
  // (fuera de los municipios o lejos de los cruces). Se rechaza si falla la
  // red o el servidor: eso NO quiere decir que no haya calles.
  function describe(lat, lng) {
    if (!isFinite(lat) || !isFinite(lng)) return Promise.resolve(null);
    return fileAt(lat, lng)
      .then((name) => (name ? loadFile(name) : null))
      .then((data) => describeWith(data, lat, lng));
  }

  const api = { describe, describeWith };
  if (typeof window !== "undefined") window.MVCalle = api;
  if (typeof module !== "undefined") module.exports = api;
})();
