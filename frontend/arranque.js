// Animación al abrir la app instalada (25-dic-2026), «El viaje»: una luz verde
// recorre las calles, deja un cubito en cada parada y al alejarse se ve la M.
// Va encima de la app mientras esta carga por detrás; no detiene nada.
// - Una vez por apertura, solo en la app instalada (no en el navegador).
// - Nunca con un viaje en curso, ni si se abrió desde un enlace, ni si el
//   celular tiene apagadas las animaciones. Un toque la quita.
// - En la página web (data-web) sale al entrar, una vez por visita. No sale si
//   viene de otra pantalla de MotoVecino, ni si el enlace lleva a algo en
//   especial (#seccion, ?instalar, ?probar). También se quita al deslizar.
(function () {
  "use strict";
  var WEB = !!(document.currentScript && document.currentScript.hasAttribute("data-web"));
  var DURA = 2.05, SALE = 0.28, TOPE = 5000;
  var RITMO = DURA / 2.72; // 2.72 s de animación + 0.28 s al desvanecerse = 3 segundos
  function hayViaje() { try { return !!localStorage.getItem("motoya_active_ride"); } catch (e) { return false; } }
  function toca() {
    try {
      if (/[?&]arranque=1/.test(location.search)) return true; // para probarla
      var instalada = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
      if (instalada === WEB) return false;
      // La marca se guarda antes que nada: si esta apertura empezó sin animación
      // (viaje en curso, enlace), no debe salir después al recargar la página.
      if (sessionStorage.getItem("mv_arranque")) return false;
      sessionStorage.setItem("mv_arranque", "1"); // si no se puede guardar, no sale
      if (matchMedia("(prefers-reduced-motion: reduce)").matches) return false;
      if (location.hash || hayViaje()) return false;
      if (WEB) return !/[?&](instalar|probar)(=|&|$)/.test(location.search) && document.referrer.indexOf(location.origin + "/") !== 0;
      return !location.search;
    } catch (e) { return false; }
  }
  if (!toca()) return;

  var ov = document.createElement("div"), c = document.createElement("canvas"), x = c.getContext("2d");
  if (!x) return;
  ov.id = "arranque"; ov.setAttribute("aria-hidden", "true");
  ov.style.cssText = "position:fixed;inset:0;z-index:10050;background:#0a0c10;transition:opacity " + SALE + "s ease";
  c.style.cssText = "display:block;width:100%;height:100%";
  ov.appendChild(c); document.body.appendChild(ov);
  if (WEB) document.documentElement.classList.add("con-arranque"); // la portada espera quieta (index.html)

  var cl = function (v) { return Math.max(0, Math.min(1, v)); }, p = function (t, a, b) { return cl((t - a) / (b - a)); },
    L = function (a, b, k) { return a + (b - a) * k; }, io = function (k) { return k < .5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2; },
    out = function (k) { return 1 - Math.pow(1 - k, 4); }, back = function (k) { return k <= 0 ? 0 : k >= 1 ? 1 : 1 + 2.3 * Math.pow(k - 1, 3) + 1.3 * Math.pow(k - 1, 2); };
  var M = [[26, 71], [26, 31], [50, 55], [74, 31], [74, 71]], AC = [0, 40, 73.94, 107.88, 147.88], TOT = 147.88;
  var GRIS = ["#fff", [196, 200, 208], [125, 131, 143]], VERDE = ["#86efac", [34, 197, 94], [21, 128, 61]];
  var VX = [-150, -118, -92, -60, -34, -6, 26, 50, 74, 104, 130, 162, 196], HY = [-150, -112, -84, -52, -22, 4, 31, 55, 71, 98, 128, 160, 196];
  var I0 = .1, I1 = 1.08; // sale y llega la luz
  function en(d) { d = Math.max(0, Math.min(TOT, d)); var i = 0; while (i < 3 && d > AC[i + 1]) i++; var k = (d - AC[i]) / (AC[i + 1] - AC[i]); return [L(M[i][0], M[i + 1][0], k), L(M[i][1], M[i + 1][1], k)]; }
  function dist(t) { var k = p(t, I0, I1); return TOT * L(k, k < .5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2, .6); }
  var paso = AC.map(function (a, i) { if (!i) return .02; var t = I0; while (t < I1 && dist(t) < a - .01) t += .003; return t; });

  function cubo(X, Y, e, yaw, col) {
    var h = e / 2, co = Math.cos(yaw), si = Math.sin(yaw);
    function q(a, b, d) { return [X + a * co - d * si, Y - b * .8165 + (a * si + d * co) * .5774]; }
    function cara(pts, cc) { x.beginPath(); pts.forEach(function (r, i) { i ? x.lineTo(r[0], r[1]) : x.moveTo(r[0], r[1]); }); x.closePath(); x.fillStyle = x.strokeStyle = cc; x.lineWidth = .8; x.fill(); x.stroke(); }
    [[1, 0], [0, 1], [-1, 0], [0, -1]].forEach(function (n) {
      if (n[0] * si + n[1] * co <= .001) return;
      var m = cl((n[0] * co - n[1] * si) / 1.414 + .5), A = [(n[0] - n[1]) * h, (n[1] + n[0]) * h], B = [(n[0] + n[1]) * h, (n[1] - n[0]) * h];
      cara([q(A[0], h, A[1]), q(B[0], h, B[1]), q(B[0], -h, B[1]), q(A[0], -h, A[1])], "rgb(" + col[1].map(function (v, i) { return Math.round(L(v, col[2][i], m)); }) + ")");
    });
    cara([q(-h, h, -h), q(h, h, -h), q(h, h, h), q(-h, h, h)], col[0]);
  }
  function halo(P, r, o) { var g = x.createRadialGradient(P[0], P[1], 0, P[0], P[1], r); g.addColorStop(0, "rgba(34,197,94," + o + ")"); g.addColorStop(1, "rgba(34,197,94,0)"); x.fillStyle = g; x.beginPath(); x.arc(P[0], P[1], r, 0, 7); x.fill(); }

  var W = 0, H = 0, esc = 1;
  function mide() {
    var r = Math.min(window.devicePixelRatio || 1, 2), w = Math.round(ov.clientWidth * r), h = Math.round(ov.clientHeight * r);
    if (w !== W || h !== H) { W = c.width = w; H = c.height = h; }
    esc = Math.min(W / 1080, H / 1300);
  }
  // Se dibuja en un espacio de 1080 de ancho con el centro en (540, 900).
  function dibuja(t) {
    mide();
    x.setTransform(1, 0, 0, 1, 0, 0); x.fillStyle = "#0a0c10"; x.fillRect(0, 0, W, H);
    x.setTransform(esc, 0, 0, esc, W / 2 - 540 * esc, H / 2 - 900 * esc);
    var d = dist(t), cab = en(d), al = io(p(t, .72, 1.3)), nm = io(p(t, 1.18, 1.5));
    var k = L(L(21, 17, p(t, 0, .8)), 8.4, al) * L(1, .86, nm), c1 = en(d - 5), c2 = en(d - 14);
    var cx = L((cab[0] + c1[0] + c2[0]) / 3, 50, al), cy0 = L((cab[1] + c1[1] + c2[1]) / 3, 51, al), cy = L(900, 840, nm);
    function w(a) { return [540 + (a[0] - cx) * k, cy + (a[1] - cy0) * k]; }
    function va(a) { var r = w(a); x.moveTo(r[0], r[1]); } function ir(a) { var r = w(a); x.lineTo(r[0], r[1]); }
    var ca = (1 - io(p(t, .75, 1.2))) * p(t, 0, .2);
    if (ca > 0) {
      x.strokeStyle = "rgba(255,255,255," + .075 * ca + ")"; x.lineCap = "butt"; x.lineWidth = 4.6 * k; x.beginPath();
      VX.forEach(function (v) { va([v, -200]); ir([v, 250]); }); HY.forEach(function (v) { va([-200, v]); ir([250, v]); });
      va([-60, -55]); ir([190, 195]); va([-80, 161]); ir([180, -99]); x.stroke();
    }
    var Q = M.map(w), verde = out(p(t, I1 - .02, I1 + .2)), pul = p(t, I1 - .02, I1 + .55);
    x.lineWidth = 2.3 * k; x.lineCap = x.lineJoin = "round"; x.strokeStyle = "rgba(255,255,255,.94)"; x.beginPath(); va(M[0]);
    for (var i = 1; i < 4; i++) if (d > AC[i]) ir(M[i]);
    if (d <= AC[3]) ir(cab); x.stroke();
    if (d > AC[3]) { var b = x.createLinearGradient(Q[3][0], Q[3][1], Q[4][0], Q[4][1]); b.addColorStop(0, "#fff"); b.addColorStop(1, "#22c55e"); x.strokeStyle = b; x.beginPath(); va(M[3]); ir(cab); x.stroke(); }
    var es = (1 - p(t, I1 - .02, I1 + .14)) * p(t, I0, I0 + .08);
    if (es > 0) {
      x.lineCap = "butt";
      for (i = 0; i < 24; i++) { var fin = d - 22 * i / 24 + .15; if (fin <= 0) break; x.strokeStyle = "rgba(34,197,94," + es * Math.pow(1 - i / 24, 1.4) + ")"; x.beginPath(); va(en(d - 22 * (i + 1) / 24)); ir(en(fin)); x.stroke(); }
    }
    if (verde > 0) {
      halo(Q[4], k * L(8, 17, verde), .5 * verde);
      if (pul < 1) { x.beginPath(); x.arc(Q[4][0], Q[4][1], k * L(6, 38, out(pul)), 0, 7); x.strokeStyle = "rgba(34,197,94," + .6 * (1 - pul) + ")"; x.lineWidth = k * 1.1 * (1 - pul) + .5; x.stroke(); }
    }
    Q.forEach(function (q, j) { var s = back(p(t, paso[j] - .01, paso[j] + .24)); if (s > 0) cubo(q[0], q[1], 7.84 * k * s * (j === 4 ? 1.18 : 1), Math.PI / 4 + Math.PI * (1 - out(p(t, paso[j] - .01, paso[j] + .45))), j === 4 ? VERDE : GRIS); });
    if (es > 0) { var P = w(cab); halo(P, k * 9, .6 * es); x.globalAlpha = es; x.fillStyle = "#22c55e"; x.beginPath(); x.arc(P[0], P[1], k * 1.9, 0, 7); x.fill(); x.fillStyle = "#eafff1"; x.beginPath(); x.arc(P[0], P[1], k * .95, 0, 7); x.fill(); x.globalAlpha = 1; }
    if (t > 1.2) {
      x.font = "700 138px Inter, system-ui, sans-serif"; try { x.letterSpacing = "-5px"; } catch (e) {}
      x.fillStyle = "#fff"; x.textBaseline = "alphabetic"; var N = "MotoVecino", x0 = 540 - x.measureText(N).width / 2;
      x.save(); x.beginPath(); x.rect(-1000, 1110, 3080, 172); x.clip();
      for (i = 0; i < N.length; i++) { var s = out(p(t, 1.25 + i * .018, 1.55 + i * .018)); if (s > 0) x.fillText(N[i], x0 + x.measureText(N.slice(0, i)).width, 1240 + 170 * (1 - s)); }
      x.restore();
    }
  }

  var t = 0, antes = 0, vivo = true, meta = document.querySelector('meta[name="theme-color"]'), colorWeb = meta && meta.content;
  function acaba(yaMismo) {
    if (!vivo) return; vivo = false;
    document.documentElement.classList.remove("con-arranque");
    if (WEB && meta) meta.content = colorWeb;
    if (typeof applyRiderTheme === "function") try { applyRiderTheme(); } catch (e) {}
    ov.style.opacity = "0"; ov.style.pointerEvents = "none";
    setTimeout(function () { ov.remove(); }, yaMismo ? 0 : SALE * 1000 + 40);
  }
  function cuadro(ahora) {
    if (!vivo) return;
    // Si el celular se traba mientras carga, la animación espera en vez de brincar.
    if (antes) t += Math.min((ahora - antes) / 1000, .05) * RITMO; antes = ahora;
    // Viaje agendado que ya salió: la app lo descubre al cargar. Se quita al momento.
    if (t >= DURA || hayViaje()) return acaba();
    try { dibuja(t); if (meta && meta.content !== "#0a0c10") meta.content = "#0a0c10"; } catch (e) { return acaba(true); }
    requestAnimationFrame(cuadro);
  }
  ov.addEventListener("click", function () { acaba(); });
  if (WEB) ["wheel", "touchmove", "keydown"].forEach(function (e) { window.addEventListener(e, function () { acaba(); }, { passive: true, once: true }); });
  setTimeout(acaba, TOPE); // pase lo que pase, nunca tapa la app más de 5 segundos
  try { document.fonts.load("700 20px Inter"); } catch (e) {}
  requestAnimationFrame(cuadro);
})();
