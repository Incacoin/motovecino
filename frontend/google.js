// Entrar con Google — pasajero y chofer (21-dic-2026). Ver backend/routes/google.js.
// Es una forma rápida de VOLVER a entrar: la primera vez la persona pone su
// número (código por WhatsApp) y ahí queda conectada su cuenta de Google.
//
// Siempre en modo "redirect": tocar el botón lleva a la página de Google y
// Google regresa aquí (por /api/google/redirect) con el pase en el #. Así
// funciona igual en Android, en la app de Play Store y en iPhone con la app
// en la pantalla de inicio (ahí las ventanitas de Google no regresan).
//
// Seguridad: al tocar el botón se apunta aquí (localStorage) qué se pidió,
// entrar o conectar. Un pase que llegue sin que este celular lo haya pedido
// hace poco se ignora: así otra página no puede colgar su cuenta de Google
// en la tuya.
window.MVGoogle = (function () {
  const INTENT_KEY = "mv_google_intent";
  const PENDING_KEY = "mv_google_pending";
  const INTENT_TTL_MS = 10 * 60 * 1000;
  const PENDING_TTL_MS = 45 * 60 * 1000; // el pase de Google dura 1 hora
  const emailKey = (kind) => "mv_google_" + kind;

  let configPromise = null;
  let scriptPromise = null;
  let initializedFor = null;

  const get = (k, store = localStorage) => { try { return JSON.parse(store.getItem(k) || "null"); } catch { return null; } };
  const set = (k, v, store = localStorage) => { try { v == null ? store.removeItem(k) : store.setItem(k, JSON.stringify(v)); } catch {} };

  function savedEmail(kind) { const v = get(emailKey(kind)); return v && v.on ? v.email || "" : null; }
  function setSaved(kind, email) { set(emailKey(kind), email === null ? null : { on: true, email: email || "" }); }

  async function post(url, body) {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }

  function config() {
    if (!configPromise) {
      configPromise = fetch("/api/google/config").then((r) => r.json()).then((d) => d.clientId || null).catch(() => null);
    }
    return configPromise;
  }

  function loadScript() {
    if (!scriptPromise) {
      scriptPromise = new Promise((resolve, reject) => {
        if (window.google && google.accounts && google.accounts.id) return resolve();
        const s = document.createElement("script");
        s.src = "https://accounts.google.com/gsi/client";
        s.async = true;
        s.onload = () => resolve();
        s.onerror = () => { scriptPromise = null; reject(new Error("sin Google")); };
        document.head.appendChild(s);
      });
    }
    return scriptPromise;
  }

  // Navegadores dentro de Facebook, Instagram, WhatsApp, etc.: Google no deja
  // entrar desde ahí (error "disallowed_useragent"), así que no se enseña.
  // La app de Play Store es Chrome de verdad (no lleva "; wv)").
  function inAppBrowser() {
    return /FBAN|FBAV|FB_IAB|FBIOS|Instagram|WhatsApp|Line\/|MicroMessenger|TikTok|musical_ly|Snapchat|; wv\)/i.test(navigator.userAgent || "");
  }

  // ¿Se puede ofrecer? (hay GOOGLE_CLIENT_ID en el servidor, hay internet y
  // no es el navegador de una red social)
  async function available() {
    return !inAppBrowser() && !!(await config());
  }

  // Pone el botón de Google dentro de `el`. mode = "login" (portada) o
  // "link" (perfil, ya dentro). Si no está disponible, `el` se queda oculto.
  async function mount(kind, el, mode) {
    if (!el) return false;
    const clientId = !inAppBrowser() && (await config());
    if (!clientId) { el.style.display = "none"; return false; }
    try { await loadScript(); } catch { el.style.display = "none"; return false; }
    if (initializedFor !== kind) {
      google.accounts.id.initialize({
        client_id: clientId,
        ux_mode: "redirect",
        login_uri: location.origin + "/api/google/redirect?kind=" + kind,
        auto_select: false,
        itp_support: true,
      });
      initializedFor = kind;
    }
    el.style.display = "";
    el.innerHTML = "";
    const width = Math.max(200, Math.min(400, Math.round(el.clientWidth || 260)));
    google.accounts.id.renderButton(el, {
      type: "standard", theme: "outline", size: "large", shape: "pill",
      text: "continue_with", logo_alignment: "center",
      width, locale: "es",
      click_listener: () => set(INTENT_KEY, { kind, mode, t: Date.now() }),
    });
    return true;
  }

  // Al abrir la página: ¿regresó de Google? Quita el pase de la dirección y,
  // si este celular lo pidió, lo regresa con lo que se había pedido.
  // { credential, mode } o { error } o null.
  function takeReturn(kind) {
    const h = location.hash || "";
    if (!/^#g(cred|err)=/.test(h)) return null;
    history.replaceState(null, "", location.pathname + location.search);
    const intent = get(INTENT_KEY);
    set(INTENT_KEY, null);
    if (/^#gerr=/.test(h)) return { error: "No se pudo entrar con Google. Intenta de nuevo o entra con el código por WhatsApp." };
    const credential = h.slice("#gcred=".length);
    // No lo pidió este celular (o tardó mucho en la página de Google): no se
    // usa, pero se le avisa para que vuelva a tocar el botón.
    if (!intent || intent.kind !== kind || Date.now() - intent.t > INTENT_TTL_MS) {
      return { error: "No se pudo terminar de entrar con Google. Vuelve a tocar «Continuar con Google»." };
    }
    return { credential, mode: intent.mode };
  }

  // Entrar. Regresa { ok, user } o { ok:false, needsPhone?, name?, error }.
  async function login(kind, credential) {
    const r = await post("/api/google/login", { kind, credential });
    if (r.ok) {
      setSaved(kind, r.data.googleEmail);
      const { googleEmail, ...user } = r.data;
      return { ok: true, user };
    }
    if (r.status === 404 && r.data.needsPhone) {
      // Ese Google no está conectado: lo que recordaba este celular ya no vale.
      setSaved(kind, null);
      // Se queda guardado un rato en esta pestaña: al terminar de entrar con
      // el código se le pregunta si lo conecta (afterLogin).
      set(PENDING_KEY, { kind, credential, email: r.data.email || "", t: Date.now() }, sessionStorage);
      return { ok: false, needsPhone: true, name: r.data.name || "", error: r.data.error };
    }
    return { ok: false, error: r.data.error || "No se pudo entrar con Google." };
  }

  async function link(kind, phone, pin, credential) {
    const r = await post("/api/google/link", { kind, phone, pin, credential });
    if (r.ok) setSaved(kind, r.data.email);
    return { ok: r.ok, email: r.data.email, error: r.data.error };
  }

  // Ya entró con su número: si había tocado Google antes, se le PREGUNTA si
  // lo conecta a esta cuenta (en un celular compartido puede ser el Google de
  // otra persona). confirm(texto) regresa true/false.
  // Regresa true si quedó conectada.
  async function afterLogin(kind, user, confirm) {
    const p = get(PENDING_KEY, sessionStorage);
    set(PENDING_KEY, null, sessionStorage);
    if (!p || p.kind !== kind || Date.now() - p.t > PENDING_TTL_MS || !user || !user.phone || !user.pin) return false;
    const who = p.email ? "la cuenta de Google " + p.email : "tu cuenta de Google";
    if (!confirm || !(await confirm(`¿Conectar ${who} a este número? Así la próxima vez entras con Google, sin código.`))) return false;
    const r = await link(kind, user.phone, user.pin, p.credential).catch(() => ({ ok: false }));
    return !!r.ok;
  }

  // ¿Tiene Google conectado? Pregunta al servidor. Regresa { linked, email }
  // (email solo si este celular lo recuerda) o null si no se pudo saber.
  async function status(kind, phone, pin) {
    const r = await post("/api/google/status", { kind, phone, pin }).catch(() => null);
    if (!r || !r.ok) return null;
    if (!r.data.linked) setSaved(kind, null);
    return { linked: !!r.data.linked, email: r.data.linked ? savedEmail(kind) || "" : null };
  }

  async function unlink(kind, phone, pin) {
    const r = await post("/api/google/unlink", { kind, phone, pin });
    if (r.ok) setSaved(kind, null);
    return { ok: r.ok, error: r.data.error };
  }

  // Cerrar sesión / otra cuenta en este celular: ya no se recuerda el correo.
  function forget(kind) {
    setSaved(kind, null);
    set(PENDING_KEY, null, sessionStorage);
  }

  return { available, mount, takeReturn, login, link, afterLogin, status, unlink, savedEmail, forget };
})();
