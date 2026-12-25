// Lista de espera por estado (24-dic-2026): tarjeta y formulario para quien abre
// la app donde todavía no llegamos. La usan pasajero.html y quiero-ser-chofer.html.
// Guarda en /api/espera (backend/routes/espera.js).
(function () {
  let place = null; // { estado: {id,label}, lat, lng }
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const key = (kind) => "mv_espera_" + kind + "_" + (place && place.estado ? place.estado.id : "");
  const done = (kind) => { try { return localStorage.getItem(key(kind)) === "1"; } catch { return false; } };
  // En la Ciudad de México son alcaldías.
  const lugar = () => (place && place.estado && place.estado.id === "cdmx" ? "alcaldía" : "municipio");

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
  #espCard { display: none; width: min(340px, calc(100vw - 32px)); margin: 6px auto 4px; padding: 14px 16px; border-radius: 16px; border: 1.5px solid #15803d; background: var(--bg-card); }
  #espOverlay { position: fixed; inset: 0; z-index: 5000; display: flex; align-items: flex-end; justify-content: center; background: rgba(0,0,0,.55); }
  #espOverlay .esp-box { box-sizing: border-box; width: 100%; max-width: 440px; max-height: 94vh; overflow: auto; padding: 20px 18px 22px; border-radius: 22px 22px 0 0; background: #fff; color: #111; font-family: Inter, sans-serif; text-align: left; }
  html[data-theme="dark"] #espOverlay .esp-box { background: #14171c; color: #fff; }
  #espOverlay h2 { margin: 0; padding-right: 40px; font-size: 21px; line-height: 1.2; font-weight: 800; color: inherit; }
  #espOverlay p { margin: 6px 0 0; font-size: 14px; line-height: 1.45; opacity: .78; }
  #espOverlay label { display: block; margin-top: 12px; font-size: 13px; font-weight: 700; }
  #espOverlay input { box-sizing: border-box; width: 100%; margin-top: 5px; padding: 13px 14px; border-radius: 12px; border: 1.5px solid #cfd4da; background: #fff; color: #111; font: 500 16px Inter, sans-serif; }
  html[data-theme="dark"] #espOverlay input { background: #0c0e12; color: #fff; border-color: #343a43; }
  #espOverlay .esp-err { min-height: 18px; margin-top: 10px; font-size: 13.5px; font-weight: 600; color: #d32f2f; opacity: 1; }
  #espOverlay .esp-send { width: 100%; min-height: 52px; margin-top: 6px; border: none; border-radius: 14px; background: #15803d; color: #fff; font: 800 16px Inter, sans-serif; cursor: pointer; }
  #espOverlay .esp-send:disabled { opacity: .55; }
  #espOverlay .esp-legal { font-size: 12px; }
  #espOverlay .esp-legal a { color: inherit; }
  #espOverlay .esp-x { float: right; width: 40px; height: 40px; margin: -8px -8px 0 0; border: none; background: none; color: inherit; font-size: 20px; cursor: pointer; }`;
  document.head.appendChild(css);

  const btn = (kind, txt, alt) => done(kind)
    ? `<button type="button" class="ok" onclick="MVEspera.open('${kind}')">✓ Ya estás en la lista</button>`
    : `<button type="button" class="${alt ? "alt" : ""}" onclick="MVEspera.open('${kind}')">${txt}</button>`;

  function cardHtml() {
    if (!place) return "";
    return `<div class="esp-card"><b class="esp-t">${esc(place.estado.label)} ya está en nuestro mapa</b>` +
      `<span class="esp-s">Todavía no hay choferes en tu ${lugar()}. Déjanos tu número y te avisamos cuando lleguemos.</span>` +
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

  function set(estado, lat, lng) {
    place = estado && estado.id ? { estado, lat, lng } : null;
    return !!place;
  }

  function close() { const o = document.getElementById("espOverlay"); if (o) o.remove(); }

  function open(kind) {
    if (!place) return;
    close();
    const here = place; // aunque mueva el mapa con la ventana abierta
    let me = {};
    try { me = JSON.parse(localStorage.getItem("motoya_rider") || "{}") || {}; } catch {}
    const phone = /^\d{10}$/.test(me.phone || "") ? me.phone : "";
    const chofer = kind === "chofer";
    const o = document.createElement("div");
    o.id = "espOverlay";
    o.innerHTML = `<form class="esp-box" role="dialog" aria-modal="true" aria-labelledby="espTitle" novalidate>
      <button type="button" class="esp-x" aria-label="Cerrar">✕</button>
      <h2 id="espTitle">${chofer ? "Quiero ser chofer" : "Quiero MotoVecino"} en ${esc(here.estado.label)}</h2>
      <p>${chofer ? "Aparta tu lugar. Te escribimos cuando abramos en tu " : "Te escribimos cuando haya choferes en tu "}${lugar()}.</p>
      <label>Tu nombre<input name="name" maxlength="60" autocomplete="name" value="${esc(me.name || "")}" /></label>
      <label>Tu WhatsApp (10 números)<input name="phone" inputmode="numeric" autocomplete="tel-national" value="${esc(phone)}" /></label>
      <label>Tu ${lugar()}<input name="municipio" maxlength="60" autocomplete="off" /></label>
      <p class="esp-err" role="alert"></p>
      <button class="esp-send">${chofer ? "Apartar mi lugar" : "Avísenme cuando lleguen"}</button>
      <p class="esp-legal">Solo usamos estos datos para avisarte. <a href="aviso-privacidad.html">Aviso de privacidad</a></p>
    </form>`;
    document.body.appendChild(o);
    const f = o.querySelector("form"), err = o.querySelector(".esp-err"), send = o.querySelector(".esp-send");
    o.addEventListener("click", (e) => { if (e.target === o) close(); });
    o.querySelector(".esp-x").addEventListener("click", close);
    f.phone.addEventListener("input", () => { 
      // Pegado con +52 / 521: se quita la lada del país, no los últimos números.
      let v = f.phone.value.replace(/\D/g, "");
      if (v.length > 10) v = v.replace(/^521?(?=\d{10}$)/, "");
      f.phone.value = v.slice(0, 13);
     });
    f.addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = f.elements.namedItem("name").value.trim(), municipio = f.municipio.value.trim();
      if (!name) { err.textContent = "Escribe tu nombre"; return; }
      if (f.phone.value.length !== 10) { err.textContent = "Tu teléfono debe tener 10 números"; return; }
      if (!municipio) { err.textContent = "Escribe tu " + lugar(); return; }
      send.disabled = true; err.textContent = "";
      try {
        const r = await fetch("/api/espera", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ kind, name, phone: f.phone.value, municipio, lat: here.lat, lng: here.lng }) });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || "No se pudo guardar. Intenta otra vez.");
        try { localStorage.setItem("mv_espera_" + kind + "_" + here.estado.id, "1"); } catch {}
        o.querySelector(".esp-box").innerHTML = `<h2>¡Listo, ${esc(name.split(" ")[0])}!</h2>
          <p>Ya estás en la lista de ${esc(here.estado.label)}. Te escribimos por WhatsApp cuando lleguemos a ${esc(municipio)}.</p>
          <button type="button" class="esp-send" style="margin-top:18px">Entendido</button>`;
        o.querySelector(".esp-send").addEventListener("click", close);
        renderEntry();
        document.dispatchEvent(new Event("mv-espera"));
      } catch (e2) {
        err.textContent = e2 instanceof TypeError ? "Sin conexión. Intenta otra vez." : e2.message;
        send.disabled = false;
      }
    });
  }

  window.MVEspera = { set, open, cardHtml, showEntry(on) { entry = on; renderEntry(); } };
})();
