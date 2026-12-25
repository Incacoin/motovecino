// «¿Dónde está MotoVecino?» y lista de espera (24-dic-2026): estados → municipios
// → requisitos → formulario. La usan pasajero.html y quiero-ser-chofer.html.
// Datos: /api/estados, /api/estados/:id/municipios, /api/municipios/:clave y
// /api/espera (backend/routes/espera.js).
(function () {
  let place = null; // estado donde está la persona: { id, label }
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const norm = (s) => String(s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const enRegistro = /quiero-ser-chofer/.test(location.pathname);
  // Anotado por estado: quien se apuntó en Campeche no sale «en la lista» en Oaxaca.
  const key = (kind, estadoId) => "mv_espera_" + kind + "_" + estadoId;
  const done = (kind) => { try { return !!(place && localStorage.getItem(key(kind, place.id))); } catch { return false; } };
  const leer = (k) => { try { return JSON.parse(localStorage.getItem(k) || "{}") || {}; } catch { return {}; } };
  // Clave de este celular para corregir sus datos. Se guarda ANTES de mandar: si
  // la respuesta se pierde por mala señal, el reintento lleva la misma.
  function miClave(kind) {
    const k = "mv_espera_clave_" + kind;
    try {
      let c = localStorage.getItem(k) || "";
      if (!/^[a-f0-9]{32}$/.test(c)) {
        c = [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, "0")).join("");
        localStorage.setItem(k, c);
      }
      return c;
    } catch { return ""; }
  }
  // Municipio donde se apuntó en ese estado («MotoVecino Champotón»), o "".
  const mpioDe = (estadoId) => { try { return localStorage.getItem("mv_espera_mpio_" + estadoId) || ""; } catch { return ""; } };
  // En la Ciudad de México son alcaldías.
  const lugar = (e) => (e && e.id === "cdmx" ? "alcaldía" : "municipio");

  const css = document.createElement("style");
  css.textContent = `
  .esp-card { box-sizing: border-box; text-align: left; font-family: Inter, sans-serif; color: var(--text); }
  .esp-card b.esp-t { display: block; font-size: 16px; line-height: 1.25; font-weight: 800; }
  .esp-card .esp-s { display: block; margin-top: 4px; font-size: 13.5px; line-height: 1.4; color: var(--text-dim); font-weight: 400; }
  .esp-btns { display: flex; gap: 8px; margin-top: 12px; flex-wrap: wrap; }
  .esp-btns button { flex: 1 1 130px; min-height: 46px; padding: 10px 12px; border-radius: 12px; font: 700 14px Inter, sans-serif; cursor: pointer; border: 1.5px solid #15803d; background: #15803d; color: #fff; }
  .esp-btns button.alt { background: transparent; color: var(--text); border-color: var(--border); }
  .esp-btns button.ok { background: transparent; color: #15803d; border-color: #15803d; }
  html[data-theme="dark"] .esp-btns button.ok { color: #4ade80; border-color: #4ade80; }
  #espCard { display: none; width: min(340px, calc(100vw - 32px)); margin: 6px 0 4px; box-sizing: border-box; padding: 14px 16px; border-radius: 16px; border: 1.5px solid #15803d; background: var(--bg-card); }
  #espOverlay { --e-bg: #fff; --e-tx: #111; --e-dim: #5b626b; --e-line: #e4e7eb; --e-in: #f4f5f7; --e-gr: #15803d; --e-am: #92600a;
    position: fixed; inset: 0; z-index: 5000; display: flex; align-items: flex-end; justify-content: center; background: rgba(0,0,0,.55); font-family: Inter, sans-serif; }
  html[data-theme="dark"] #espOverlay { --e-bg: #101317; --e-tx: #fff; --e-dim: #a3abb5; --e-line: #262b32; --e-in: #1a1e24; --e-gr: #4ade80; --e-am: #fbbf24; }
  #espOverlay * { box-sizing: border-box; }
  #espOverlay .esp-v { display: none; flex-direction: column; width: 100%; max-width: 480px; max-height: 96vh; max-height: 96dvh; border-radius: 22px 22px 0 0; background: var(--e-bg); color: var(--e-tx); text-align: left; overflow: hidden; }
  #espOverlay .esp-v.on { display: flex; }
  #espOverlay .esp-v.full { height: 96vh; height: 96dvh; }
  #espOverlay .esp-h { display: flex; align-items: flex-start; gap: 4px; padding: 14px 10px 10px 18px; }
  #espOverlay .esp-h > div { flex: 1; min-width: 0; padding-top: 6px; }
  #espOverlay h2 { margin: 0; font-size: 21px; line-height: 1.2; font-weight: 800; letter-spacing: -.02em; color: inherit; }
  #espOverlay p { margin: 5px 0 0; font-size: 14px; line-height: 1.45; color: var(--e-dim); }
  #espOverlay .esp-i { flex: none; width: 44px; height: 44px; border: none; background: none; color: inherit; font-size: 20px; cursor: pointer; }
  #espOverlay .esp-back { margin-left: -12px; font-size: 24px; }
  #espOverlay .esp-b { flex: 1; min-height: 0; overflow: auto; -webkit-overflow-scrolling: touch; padding: 2px 18px 22px; }
  #espOverlay .esp-f { padding: 0 18px 10px; }
  #espOverlay .esp-otro { margin-top: 6px; padding: 8px 0; border: none; background: none; color: var(--e-dim); font: 600 13.5px Inter, sans-serif; text-decoration: underline; cursor: pointer; }
  #espOverlay .esp-row { display: flex; align-items: center; gap: 12px; width: 100%; min-height: 56px; padding: 9px 0; border: none; border-bottom: 1px solid var(--e-line); background: none; color: inherit; font: 600 16px Inter, sans-serif; text-align: left; cursor: pointer; }
  #espOverlay .esp-row span.n { flex: 1; min-width: 0; }
  #espOverlay .esp-row small { display: block; margin-top: 2px; font-size: 12.5px; font-weight: 500; color: var(--e-dim); }
  #espOverlay .esp-row::after { content: "›"; color: var(--e-dim); font-size: 20px; }
  #espOverlay .esp-tag { flex: none; display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; font-weight: 700; color: var(--e-dim); }
  #espOverlay .esp-tag i { width: 9px; height: 9px; border-radius: 50%; border: 1.5px solid #9aa1ab; }
  #espOverlay .esp-tag.g { color: var(--e-gr); } #espOverlay .esp-tag.g i { background: #22c55e; border-color: #22c55e; }
  #espOverlay .esp-tag.a { color: var(--e-am); } #espOverlay .esp-tag.a i { background: #f59e0b; border-color: #f59e0b; }
  #espOverlay label { display: block; margin-top: 12px; font-size: 13px; font-weight: 700; }
  #espOverlay input:not([type=checkbox]), #espOverlay select { width: 100%; margin-top: 5px; padding: 13px 14px; border-radius: 12px; border: 1.5px solid var(--e-line); background: var(--e-in); color: inherit; font: 500 16px Inter, sans-serif; }
  #espOverlay select option { color: #111; background: #fff; }
  #espOverlay label.esp-chk { display: flex; gap: 11px; align-items: flex-start; padding: 12px; border-radius: 12px; border: 1.5px solid var(--e-line); font-size: 14.5px; }
  #espOverlay .esp-chk input { flex: none; width: 22px; height: 22px; margin: 0; accent-color: #15803d; }
  #espOverlay .esp-chk small { display: block; margin-top: 2px; font-size: 12.5px; font-weight: 500; line-height: 1.4; color: var(--e-dim); }
  #espOverlay .esp-err { min-height: 18px; margin-top: 10px; font-size: 13.5px; font-weight: 600; color: #dc2626; }
  #espOverlay .esp-send { display: block; width: 100%; min-height: 52px; margin-top: 10px; padding: 12px; border: 1.5px solid #15803d; border-radius: 14px; background: #15803d; color: #fff; font: 800 16px Inter, sans-serif; text-align: center; text-decoration: none; cursor: pointer; }
  #espOverlay .esp-send.alt { background: none; color: inherit; border-color: var(--e-line); }
  #espOverlay .esp-send:disabled { opacity: .55; }
  #espOverlay .esp-duda { display: block; margin-top: 6px; padding: 13px 8px; font-size: 15px; text-align: center; text-decoration: none; color: var(--e-dim); }
  #espOverlay .esp-duda b { color: var(--e-gr); text-decoration: underline; }
  #espOverlay .esp-legal { font-size: 12px; } #espOverlay .esp-legal a { color: inherit; }
  #espOverlay ol { margin: 8px 0 6px; padding: 0; list-style: none; counter-reset: e; }
  #espOverlay ol li { position: relative; padding: 11px 0 11px 44px; border-bottom: 1px solid var(--e-line); font-size: 15px; line-height: 1.4; counter-increment: e; }
  #espOverlay ol li::before { content: counter(e); position: absolute; left: 0; top: 10px; width: 30px; height: 30px; border-radius: 50%; background: var(--e-in); font-weight: 800; font-size: 14px; line-height: 30px; text-align: center; }
  #espOverlay .esp-bar { height: 12px; margin-top: 10px; border-radius: 99px; background: var(--e-in); overflow: hidden; }
  #espOverlay .esp-bar i { display: block; height: 100%; border-radius: 99px; background: #22c55e; }
  #espOverlay .esp-num { margin-top: 14px; font-size: 17px; font-weight: 800; }`;
  document.head.appendChild(css);

  // ---------- Tarjeta (entrada y mapa) ----------
  const btn = (kind, txt, alt) => done(kind)
    ? `<button type="button" class="ok" onclick="MVEspera.open('${kind}')">✓ Ya estás en la lista</button>`
    : `<button type="button" class="${alt ? "alt" : ""}" onclick="MVEspera.open('${kind}')">${txt}</button>`;

  function cardHtml() {
    if (!place) return "";
    return `<div class="esp-card"><b class="esp-t">${esc(place.label)} ya está en nuestro mapa</b>` +
      `<span class="esp-s">Todavía no hay choferes en tu ${lugar(place)}. Déjanos tu número y te avisamos cuando lleguemos.</span>` +
      `<div class="esp-btns">${btn("pasajero", "Quiero que llegue aquí")}${btn("chofer", "Quiero ser chofer", true)}</div></div>`;
  }

  // Tarjeta de la pantalla de entrada (solo si la página trae #espCard).
  let entry = false;
  function renderEntry() {
    const el = document.getElementById("espCard");
    if (!el) return;
    el.innerHTML = entry ? cardHtml() : "";
    el.style.display = entry && place ? "block" : "none";
    // "Pide tu mototaxi" sería mentira donde no hay servicio.
    const t = document.querySelector(".entry-title");
    if (t && entry && place) t.textContent = "Viaja con tu vecino";
  }

  function set(estado) {
    place = estado && estado.id ? estado : null;
    return !!place;
  }

  // ---------- Ventana: pila de pantallas; «atrás» del celular regresa una ----------
  // Un paso de historial por pantalla, puesto cuando la persona toca (Chrome se
  // salta los que se ponen solos). depth = cuántos hay puestos.
  let overlay = null, stack = [], depth = 0;
  function show() { stack.forEach((v, i) => v.classList.toggle("on", i === stack.length - 1)); }
  function start() {
    if (overlay) { overlay.remove(); stack = []; }
    overlay = document.createElement("div");
    overlay.id = "espOverlay";
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
    document.body.appendChild(overlay);
  }
  function remove() { if (overlay) overlay.remove(); overlay = null; stack = []; }
  function close() {
    if (!overlay) return;
    remove();
    const n = depth; depth = 0;
    if (n) history.go(-n);
  }
  const back = () => (depth ? history.back() : close());
  window.addEventListener("popstate", () => {
    if (!overlay) return;
    if (depth) depth--;
    if (stack.length < 2) return close();
    stack.pop().remove(); show();
  });

  // Agrega una pantalla; regresa su cuerpo. fixed = lo que no se mueve (buscador).
  function view(title, sub, { full, fixed = "", noBack } = {}) {
    const v = document.createElement("section");
    v.className = "esp-v" + (full ? " full" : "");
    v.setAttribute("role", "dialog"); v.setAttribute("aria-modal", "true"); v.setAttribute("aria-label", title);
    v.innerHTML = `<div class="esp-h">${stack.length && !noBack ? `<button type="button" class="esp-i esp-back" aria-label="Regresar">‹</button>` : ""}
      <div><h2>${esc(title)}</h2>${sub ? `<p>${esc(sub)}</p>` : ""}</div><button type="button" class="esp-i esp-x" aria-label="Cerrar">✕</button></div>
      ${fixed ? `<div class="esp-f">${fixed}</div>` : ""}<div class="esp-b"></div>`;
    v.querySelector(".esp-x").addEventListener("click", close);
    const b = v.querySelector(".esp-back"); if (b) b.addEventListener("click", back);
    if (noBack) { stack.forEach((x) => x.remove()); stack = []; }
    overlay.appendChild(v); stack.push(v); show();
    if (!noBack) { try { history.pushState({ ...(history.state || {}), esp: 1 }, ""); depth++; } catch {} }
    return v.querySelector(".esp-b");
  }

  // Pide datos y los pinta; sin señal deja reintentar.
  async function load(body, url, paint) {
    body.innerHTML = "<p>Cargando…</p>";
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error();
      const d = await r.json();
      if (body.isConnected) paint(d);
    } catch {
      body.innerHTML = `<p>No se pudo cargar. Revisa tu conexión.</p><button type="button" class="esp-send alt">Intentar otra vez</button>`;
      body.querySelector("button").addEventListener("click", () => load(body, url, paint));
    }
  }

  function tag(m, meta) {
    const t = { servicio: ["g", "Ya hay servicio"], prueba: ["g", "En prueba"], sumando: ["a", "Sumando choferes"], nuevo: ["", "Sé el primero"] }[m.status]
      || ["a", m.choferes >= meta.abrir ? "Confirmando grupo" : `${m.choferes} de ${meta.abrir} choferes`];
    return `<span class="esp-tag ${t[0]}"><i></i>${t[1]}</span>`;
  }

  // ---------- 1. Estados ----------
  function openMap(kind) { start(); estados(kind); }
  function estados(kind) {
    const here = place;
    const body = view("¿Dónde está MotoVecino?", "Elige tu estado para ver tu municipio.", { full: true });
    load(body, "/api/estados", (d) => {
      const list = here ? [...d.estados.filter((e) => e.id === here.id), ...d.estados.filter((e) => e.id !== here.id)] : d.estados;
      const plural = (n, a, b) => `${n} ${n === 1 ? a : b}`;
      body.innerHTML = list.map((e) => {
        const info = [here && e.id === here.id ? "Estás aquí" : "", e.juntando ? plural(e.juntando, "municipio juntando choferes", "municipios juntando choferes") : ""].filter(Boolean).join(" · ");
        return `<button type="button" class="esp-row" data-id="${esc(e.id)}"><span class="n">${esc(e.label)}${info ? `<small>${info}</small>` : ""}</span>${e.activos ? `<span class="esp-tag g"><i></i>${e.prueba ? "En prueba" : "Ya llegamos"}</span>` : ""}</button>`;
      }).join("");
      body.querySelectorAll(".esp-row").forEach((r) => r.addEventListener("click", () => munis(list.find((e) => e.id === r.dataset.id), kind)));
    });
  }

  // ---------- 2. Municipios de un estado ----------
  function munis(estado, kind) {
    const que = lugar(estado);
    const body = view(estado.label, kind ? `Elige tu ${que}.` : `Toca tu ${que} para ver cómo va.`, { full: true, fixed: `<input type="search" placeholder="Busca tu ${que}" aria-label="Busca tu ${que}" autocomplete="off" />${stack.length ? "" : `<button type="button" class="esp-otro">¿No es tu estado? Cámbialo</button>`}` });
    // Entró directo por su GPS: en la raya, o de visita, puede no ser el suyo.
    const otro = body.parentElement.querySelector(".esp-otro");
    if (otro) otro.addEventListener("click", () => estados(kind));
    const q = body.parentElement.querySelector("input");
    load(body, `/api/estados/${encodeURIComponent(estado.id)}/municipios`, (d) => {
      const rank = { servicio: 0, prueba: 1, sumando: 3, juntando: 2, nuevo: 4 };
      const list = d.municipios.sort((a, b) => rank[a.status] - rank[b.status] || (b.choferes || 0) - (a.choferes || 0)); // ya vienen por nombre
      const paint = () => {
        const s = norm(q.value.trim());
        const hit = list.filter((m) => norm(m.name + " " + (m.nota || "")).includes(s));
        body.innerHTML = hit.map((m) => `<button type="button" class="esp-row" data-id="${esc(m.id)}"><span class="n">${esc(m.name)}${m.nota ? `<small>${esc(m.nota)}</small>` : ""}</span>${tag(m, d.meta)}</button>`).join("")
          || `<p>No encontramos ese ${que}. Revisa cómo está escrito.</p>`;
        body.scrollTop = 0;
      };
      q.addEventListener("input", paint);
      body.addEventListener("click", (e) => {
        const r = e.target.closest(".esp-row");
        if (r) pick(estado, list.find((m) => m.id === r.dataset.id), d.meta, kind);
      });
      paint();
    });
  }

  // Con intención (ya tocó un botón) va directo; sin ella, a la ficha.
  function pick(estado, m, meta, kind) {
    if (!kind || m.status === "servicio" || (kind === "chofer" && m.registro && !enRegistro)) return ficha(estado, m, meta);
    if (kind === "chofer" && m.choferes !== null) return requisitos(estado, m, meta);
    form(estado, m, meta, kind);
  }

  // Dudas por WhatsApp: contesta el asistente. backend/nuevosLugares.js reconoce
  // este texto: si se cambia aquí, cambiarlo allá.
  const dudas = (estado, m) => `<a class="esp-duda" target="_blank" rel="noopener" href="https://wa.me/529971407972?text=${encodeURIComponent(`Hola, soy de ${m.name}, ${estado.label}. Quiero saber cómo llega MotoVecino a mi ${lugar(estado)}.`)}">¿Tienes dudas? <b>Pregunta por WhatsApp</b></a>`;

  const barra = (m, meta) => `<div class="esp-num">${m.choferes >= meta.abrir ? `Ya se apuntaron ${meta.abrir} choferes` : `${m.choferes} de ${meta.abrir} choferes`}</div>
    <div class="esp-bar"><i style="width:${Math.min(100, (m.choferes / meta.abrir) * 100)}%"></i></div>`;

  // ---------- 3. Ficha del municipio ----------
  function ficha(estado, m, meta) {
    const body = view(m.name, estado.label);
    const txt = {
      servicio: `Ya hay servicio. Abre la app estando en ${m.name} y pide tu mototaxi.`,
      prueba: `Estamos en el mes de prueba. ${m.nota || ""}.`,
      sumando: "Estamos sumando choferes para empezar aquí.",
      nuevo: "Todavía nadie se apunta aquí. Tú puedes ser el primero.",
      juntando: m.choferes >= meta.abrir ? "Estamos confirmando con el grupo antes de abrir." : "Los choferes ya se están juntando.",
    }[m.status];
    body.innerHTML = `${m.choferes ? "" : tag(m, meta)}<p>${esc(txt)}</p>${m.choferes ? barra(m, meta) : ""}
      ${m.status === "servicio" ? "" : `<button type="button" class="esp-send" data-k="pasajero">${m.registro ? "Avísenme cuando haya choferes" : "Quiero que llegue aquí"}</button>`}
      <button type="button" class="esp-send alt" data-k="chofer">Quiero ser chofer</button>${m.choferes === null ? "" : dudas(estado, m)}`;
    body.querySelectorAll("[data-k]").forEach((b) => b.addEventListener("click", () => {
      if (b.dataset.k === "pasajero") return form(estado, m, meta, "pasajero");
      if (m.registro) { // el alta ya está abierta: el registro de siempre
        if (enRegistro) return registroAhi(m);
        location.href = "quiero-ser-chofer.html?ciudad=" + encodeURIComponent(m.ciudad || "");
        return;
      }
      pick(estado, m, meta, "chofer");
    }));
  }
  function registroAhi(m) {
    view("El registro ya está abierto", `Abre esta página estando en ${m.nota ? "la zona de servicio" : m.name} y llena tu solicitud.`);
  }

  // ---------- 4. Requisitos (solo choferes, municipio nuevo) ----------
  function requisitos(estado, m, meta) {
    const que = lugar(estado);
    const body = view(`¿Cómo llega MotoVecino a ${m.name}?`, "");
    body.innerHTML = `<ol>
        <li>Se juntan <b>${meta.abrir} choferes</b> de tu ${que}.</li>
        <li>Uno de ustedes es el <b>encargado</b> y habla con nosotros.</li>
        <li>Cada quien se registra con su <b>INE, su foto y la de su unidad</b>.</li>
        <li>Empieza un <b>mes de prueba</b>, con meta de ${meta.choferes} choferes y ${meta.viajes} viajes entre todos.</li>
      </ol>
      ${m.choferes ? barra(m, meta) : ""}
      <button type="button" class="esp-send">Entiendo, quiero apuntarme</button>
      ${dudas(estado, m)}
      <p class="esp-legal">Apuntarte no te compromete a nada. MotoVecino confirma con el encargado antes de abrir.</p>`;
    body.querySelector(".esp-send").addEventListener("click", () => form(estado, m, meta, "chofer"));
  }

  // ---------- 5. Formulario ----------
  function form(estado, m, meta, kind) {
    const chofer = kind === "chofer";
    // Lo que puso la vez pasada, para que corregir algo no borre lo demás.
    const antes = leer("mv_espera_datos_" + kind);
    const me = antes.phone ? antes : leer("motoya_rider");
    const tel = /^\d{10}$/.test(me.phone || "") ? me.phone : "";
    const body = view(chofer ? "Quiero ser chofer" : "Quiero MotoVecino aquí", `${m.name}, ${estado.label}`);
    body.innerHTML = `<form novalidate>
      <label>Tu nombre<input name="nombre" maxlength="60" autocomplete="name" value="${esc(me.name || "")}" /></label>
      <label>Tu WhatsApp (10 números)<input name="phone" inputmode="numeric" autocomplete="tel-national" value="${esc(tel)}" /></label>
      <label>¿De qué comisaría o colonia eres? (opcional)<input name="localidad" maxlength="60" autocomplete="off" /></label>
      ${chofer ? `<label>¿Qué manejas?<select name="vehiculo"><option value="">Elige</option><option value="mototaxi">Mototaxi o motocarro</option><option value="taxi">Taxi</option></select></label>
      <label>¿Cuántos choferes más conoces que entrarían?<input name="conoce" inputmode="numeric" maxlength="2" placeholder="0" /></label>
      <label class="esp-chk"><input type="checkbox" name="encargado" /><span>Quiero ser el encargado<small>Juntas al grupo y hablas con MotoVecino por todos.</small></span></label>` : ""}
      <p class="esp-err" role="alert"></p>
      <button class="esp-send">${chofer ? "Apuntarme" : "Avísenme cuando lleguen"}</button>
      <p class="esp-legal">Solo usamos estos datos para la llegada a tu ${lugar(estado)}. <a href="aviso-privacidad.html" target="_blank" rel="noopener">Aviso de privacidad</a></p>
    </form>`;
    const f = body.querySelector("form").elements, err = body.querySelector(".esp-err"), send = body.querySelector(".esp-send");
    f.phone.addEventListener("input", () => {
      // Pegado con +52 / 521: se quita la lada del país, no los últimos números.
      let v = f.phone.value.replace(/\D/g, "");
      if (v.length > 10) v = v.replace(/^521?(?=\d{10}$)/, "");
      f.phone.value = v.slice(0, 13);
    });
    if (antes.municipioId === m.id) f.localidad.value = antes.localidad || "";
    if (chofer && antes.vehiculo) { f.vehiculo.value = antes.vehiculo; f.conoce.value = antes.conoce || ""; f.encargado.checked = !!antes.encargado; }
    if (chofer) f.conoce.addEventListener("input", () => { f.conoce.value = f.conoce.value.replace(/\D/g, ""); });
    body.querySelector("form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = f.nombre.value.trim();
      const falta = !name ? "Escribe tu nombre" : f.phone.value.length !== 10 ? "Tu teléfono debe tener 10 números" : chofer && !f.vehiculo.value ? "Elige qué manejas" : "";
      err.textContent = falta;
      if (falta) return;
      send.disabled = true;
      try {
        const datos = { name, phone: f.phone.value, municipioId: m.id, localidad: f.localidad.value.trim(), ...(chofer ? { vehiculo: f.vehiculo.value, conoce: Number(f.conoce.value) || 0, encargado: f.encargado.checked } : {}) };
        const r = await fetch("/api/espera", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ kind, clave: miClave(kind), ...datos }) });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || "No se pudo guardar. Intenta otra vez.");
        try { localStorage.setItem(key(kind, estado.id), m.id); localStorage.setItem("mv_espera_mpio_" + estado.id, m.name); localStorage.setItem("mv_espera_datos_" + kind, JSON.stringify(datos)); } catch {}
        renderEntry();
        document.dispatchEvent(new Event("mv-espera"));
        if (overlay) listo(d.estado, d.municipio, d.meta, kind, name);
      } catch (e2) {
        err.textContent = e2 instanceof TypeError ? "Sin conexión. Intenta otra vez." : e2.message;
        send.disabled = false;
      }
    });
  }

  // ---------- 6. Listo: cuánto falta e invitar ----------
  function listo(estado, m, meta, kind, name) {
    const chofer = kind === "chofer";
    const body = view(`¡Listo, ${name.split(" ")[0]}!`, chofer ? `Ya estás apuntado en ${m.name}, ${estado}.` : `Te escribimos por WhatsApp cuando haya choferes en ${m.name}.`, { noBack: true });
    const grupo = m.choferes !== null;
    const link = `https://motovecinoapp.com/pasajero.html?mpio=${m.id}`;
    const faltan = Math.max(0, meta.abrir - (m.choferes || 0));
    const msg = chofer
      ? `Estamos juntando choferes para que MotoVecino llegue a ${m.name}.${grupo && faltan ? ` Ya somos ${m.choferes} de ${meta.abrir}.` : ""} Mira los requisitos y apúntate aquí: ${link}`
      : `Hola, quiero que MotoVecino llegue a ${m.name} y pensé en ti.${grupo && faltan && m.choferes ? ` Ya hay ${m.choferes} de ${meta.abrir} choferes apuntados.` : ""} Mira los requisitos y apúntate aquí: ${link}`;
    // El pasajero es quien conoce a los mototaxistas de su localidad.
    const conoces = chofer ? "" : `<div class="esp-num">¿Conoces a un mototaxista o taxista?</div>
      <p>${grupo && faltan ? `Con ${meta.abrir} choferes, MotoVecino puede empezar en ${esc(m.name)}. ` : ""}Invita a los que conozcas.</p>`;
    body.innerHTML = `${grupo ? barra(m, meta) : ""}
      ${grupo && faltan ? `<p>${faltan === 1 ? "Falta 1 chofer" : `Faltan ${faltan} choferes`} para completar el grupo.</p>` : ""}
      ${conoces}
      <a class="esp-send" target="_blank" rel="noopener" href="https://wa.me/?text=${encodeURIComponent(msg)}">${chofer ? "Invitar a otro chofer" : "Invitar a un chofer"}</a>
      <button type="button" class="esp-send alt">Entendido</button>
      <p class="esp-legal">Si ya te habías apuntado desde otro celular, se conservan esos primeros datos.</p>`;
    body.querySelector("button").addEventListener("click", close);
  }

  // Botones de la tarjeta y de quiero-ser-chofer: ya se sabe el estado.
  function open(kind) {
    if (!place) return openMap(kind);
    start();
    munis(place, kind);
  }

  // Enlace de invitación (?mpio=21114): abre la ficha de ese municipio.
  const mpio = new URLSearchParams(location.search).get("mpio");
  if (/^\d{5}$/.test(mpio || "")) document.addEventListener("DOMContentLoaded", async () => {
    try {
      const r = await fetch("/api/municipios/" + mpio);
      if (!r.ok) return;
      const d = await r.json();
      start();
      ficha(d.estado, d.municipio, d.meta);
    } catch {}
  });

  window.MVEspera = { set, mpioDe, open, openMap: () => openMap(), cardHtml, showEntry(on) { entry = on; renderEntry(); } };
})();
