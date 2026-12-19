// Monedas MotoVecino (parte 1, nov-2026): pantalla "Mis monedas" para el
// pasajero y el chofer. La usan pasajero.html y chofer.html:
//   MVMonedas.check(who, onActive)  → pregunta si están prendidas y muestra la fila del menú
//   MVMonedas.open(who)             → abre la pantalla
//   MVMonedas.celebrate(n)          → la moneda cae girando al centro con "+10" al terminar un viaje
// who = { type: "rider" | "driver" | "business", phone, pin } (negocio = teléfono y PIN de su dueño).
// Si el servidor tiene las monedas apagadas (PUNTOS_ACTIVOS), no se muestra nada.
(function () {
  const API = location.origin;
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const CSS = `
.mvm-ov{position:fixed;inset:0;z-index:10000;background:#07090c;color:#f4f6f8;overflow-y:auto;font-family:inherit;
 opacity:0;transform:translateY(12px);transition:opacity .2s,transform .2s}
.mvm-ov.on{opacity:1;transform:none}
.mvm-wrap{max-width:520px;margin:0 auto;padding:calc(18px + env(safe-area-inset-top,0px)) 18px 40px}
.mvm-top{display:flex;align-items:center;gap:12px;margin-bottom:8px}
.mvm-back{width:42px;height:42px;border-radius:14px;border:1px solid rgba(255,255,255,.1);background:rgba(255,255,255,.04);color:#fff;font-size:22px;cursor:pointer}
.mvm-top h2{font-size:20px;font-weight:800;letter-spacing:-.02em;margin:0}
.mvm-hero{position:relative;margin-top:10px;padding:22px 20px 20px;border-radius:26px;overflow:hidden;
 background:radial-gradient(120% 90% at 85% 0%,rgba(250,204,21,.16),transparent 55%),linear-gradient(160deg,#10151b,#0b0f14);
 border:1px solid rgba(250,204,21,.22)}
.mvm-coin{position:absolute;right:8px;top:6px;width:132px;height:160px;pointer-events:none;perspective:520px}
.mvm-c{position:absolute;transform-style:preserve-3d}
.mvm-c.b{width:78px;height:78px;right:2px;top:0}
.mvm-c.f{width:110px;height:110px;left:4px;top:44px}
.mvm-in{position:relative;width:100%;height:100%;transform-style:preserve-3d;transform:rotateY(-30deg) rotateX(14deg);
 animation:mvmSpin 1.5s cubic-bezier(.18,.85,.25,1) .15s both,mvmTilt 5.5s ease-in-out 1.7s infinite}
.mvm-c.b .mvm-in{animation-delay:.4s,2.4s}
.mvm-in img{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;display:block;backface-visibility:visible}
.mvm-in img.e1{transform:translateZ(-2px);filter:brightness(.62)}
.mvm-in img.e2{transform:translateZ(-4px);filter:brightness(.5)}
.mvm-in img.e3{transform:translateZ(-6px);filter:brightness(.38) drop-shadow(0 12px 18px rgba(0,0,0,.6))}
.mvm-shine{position:absolute;inset:0;transform:translateZ(.5px);pointer-events:none;
 -webkit-mask:url(icons/moneda-mv.webp?v=4) center/contain no-repeat;mask:url(icons/moneda-mv.webp?v=4) center/contain no-repeat;
 background:linear-gradient(115deg,transparent 38%,rgba(255,250,220,.75) 50%,transparent 62%) no-repeat;background-size:260% 100%;background-position:160% 0;
 animation:mvmShine 5s ease-in-out 1.6s infinite}
@keyframes mvmSpin{from{transform:translateY(-34px) rotateY(-750deg) rotateX(14deg) scale(.55);opacity:0}35%{opacity:1}to{transform:rotateY(-30deg) rotateX(14deg);opacity:1}}
@keyframes mvmTilt{0%,100%{transform:rotateY(-30deg) rotateX(14deg) translateY(0)}50%{transform:rotateY(-16deg) rotateX(9deg) translateY(-5px)}}
@keyframes mvmShine{0%,55%{background-position:160% 0}85%,100%{background-position:-60% 0}}
.mvm-lab,.mvm-bal{max-width:calc(100% - 118px)}
@media (prefers-reduced-motion:reduce){.mvm-in,.mvm-shine{animation:none}}
.mvm-lab{font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#facc15}
.mvm-bal{font-size:54px;font-weight:800;letter-spacing:-.04em;line-height:1;margin-top:8px}
.mvm-bal small{font-size:17px;font-weight:600;color:#a3abb7;letter-spacing:0;margin-left:6px}
.mvm-lvl{display:inline-flex;align-items:center;gap:6px;margin-top:12px;padding:6px 12px;border-radius:99px;background:rgba(34,197,94,.12);
 border:1px solid rgba(34,197,94,.3);color:#86efac;font-size:13px;font-weight:700}
.mvm-bar{margin-top:18px;height:12px;border-radius:99px;background:rgba(255,255,255,.07);overflow:hidden}
.mvm-bar i{display:block;height:100%;border-radius:99px;background:linear-gradient(90deg,#16a34a,#4ade80 60%,#facc15);
 box-shadow:0 0 16px rgba(74,222,128,.5);width:0;transition:width .9s cubic-bezier(.2,.8,.2,1)}
.mvm-barlab{display:flex;justify-content:space-between;margin-top:8px;font-size:12.5px;color:#9aa3af;font-weight:600}
.mvm-card{margin-top:14px;padding:16px 18px;border-radius:20px;background:#0f1318;border:1px solid rgba(255,255,255,.07)}
.mvm-card h3{font-size:14px;font-weight:800;margin:0 0 10px;letter-spacing:-.01em}
.mvm-how{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.mvm-how div{padding:12px;border-radius:14px;background:rgba(255,255,255,.035);text-align:center}
.mvm-how b{display:block;font-size:24px;font-weight:800;color:#facc15}
.mvm-how span{font-size:12.5px;color:#a3abb7;font-weight:600}
.mvm-note{font-size:12.5px;color:#8b93a0;line-height:1.5;margin-top:10px}
.mvm-mv{display:flex;align-items:center;gap:12px;padding:11px 0;border-bottom:1px solid rgba(255,255,255,.06)}
.mvm-mv:last-child{border-bottom:0}
.mvm-mv .ic{width:36px;height:36px;border-radius:12px;display:grid;place-items:center;background:rgba(250,204,21,.1);color:#facc15;font-size:16px;flex-shrink:0}
.mvm-mv .ic img{width:36px;height:36px;border-radius:50%;display:block}
.mvm-mv .t{flex:1;min-width:0}.mvm-mv .t b{display:block;font-size:14.5px;font-weight:700}
.mvm-mv .t span{font-size:12.5px;color:#8b93a0}
.mvm-mv .a{font-weight:800;font-size:15px;color:#4ade80}
.mvm-mv .a.neg{color:#f87171}
.mvm-soon{display:flex;align-items:center;gap:10px;font-size:13px;color:#c9ced6;font-weight:600}
.mvm-soon i{font-style:normal;padding:4px 9px;border-radius:99px;background:rgba(250,204,21,.12);color:#facc15;font-size:11px;font-weight:800;letter-spacing:.06em}
.mvm-empty{color:#8b93a0;text-align:center;padding:14px 0;font-size:14px}
.mvm-chain{border-color:rgba(74,222,128,.22);background:linear-gradient(160deg,rgba(22,163,74,.08),#0f1318 60%)}
.mvm-chain .hd{display:flex;align-items:center;gap:10px;margin-bottom:8px}
.mvm-chain .hd b{font-size:15px;font-weight:800}
.mvm-chain .sh{width:36px;height:36px;border-radius:12px;display:grid;place-items:center;background:rgba(34,197,94,.14);color:#4ade80;flex-shrink:0}
.mvm-ok{display:flex;align-items:center;gap:10px;margin-top:12px;padding:11px 12px;border-radius:12px;background:rgba(34,197,94,.07);font-size:13.5px;color:#c9ced6}
.mvm-ok b{color:#f4f6f8}
.mvm-ok i{font-style:normal;width:22px;height:22px;border-radius:50%;display:grid;place-items:center;background:#16a34a;color:#fff;font-size:12px;font-weight:800;flex-shrink:0}
.mvm-comp{display:inline-block;margin-top:10px;font-size:12.5px;color:#8b93a0;text-decoration:underline;text-underline-offset:3px}
.mvm-pz{display:flex;gap:12px;align-items:flex-start;padding:13px 0;border-bottom:1px solid rgba(255,255,255,.06)}
.mvm-pz:last-of-type{border-bottom:0}
.mvm-pz .ic{width:42px;height:42px;border-radius:14px;display:grid;place-items:center;background:rgba(250,204,21,.1);font-size:20px;flex-shrink:0}
.mvm-pz .t{flex:1;min-width:0}.mvm-pz .t b{display:block;font-size:15px;font-weight:800}
.mvm-pz .t span{display:block;font-size:12.5px;color:#9aa3af;line-height:1.45;margin-top:2px}
.mvm-pz .t em{font-style:normal;display:inline-block;margin-top:6px;font-size:11.5px;font-weight:700;color:#93c5fd}
.mvm-pz .r{text-align:right;flex-shrink:0}
.mvm-pz .cost{display:flex;align-items:center;gap:5px;justify-content:flex-end;font-weight:800;font-size:15px;color:#facc15}
.mvm-pz .cost img{width:18px;height:18px;border-radius:50%}
.mvm-btn{margin-top:8px;padding:9px 14px;border-radius:12px;border:0;background:#facc15;color:#111;font-weight:800;font-size:13.5px;cursor:pointer;font-family:inherit}
.mvm-btn[disabled]{background:rgba(255,255,255,.07);color:#8b93a0;cursor:default}
.mvm-why{display:block;margin-top:8px;font-size:11.5px;color:#8b93a0;font-weight:600;max-width:110px}
.mvm-code{margin-top:14px;padding:16px;border-radius:20px;text-align:center;background:linear-gradient(160deg,rgba(250,204,21,.14),#0f1318 70%);border:1px solid rgba(250,204,21,.35)}
.mvm-code .big{display:block;font-size:38px;font-weight:800;letter-spacing:.18em;text-indent:.18em;margin:6px 0;font-variant-numeric:tabular-nums}
.mvm-code span{font-size:13px;color:#c9ced6}
.mvm-code small{display:block;margin-top:6px;font-size:12px;color:#9aa3af}
.mvm-sheet{position:fixed;inset:0;z-index:10002;background:rgba(0,0,0,.6);display:flex;align-items:flex-end;justify-content:center}
.mvm-sheet>div{width:100%;max-width:520px;background:#11161c;border-radius:24px 24px 0 0;padding:22px 20px calc(22px + env(safe-area-inset-bottom,0px));border-top:1px solid rgba(255,255,255,.08);color:#f4f6f8}
.mvm-sheet h3{margin:0 0 6px;font-size:18px;font-weight:800}
.mvm-sheet p{margin:0 0 16px;color:#a3abb7;font-size:14px;line-height:1.5}
.mvm-sheet .row{display:flex;gap:10px}
.mvm-sheet button{flex:1;padding:14px;border-radius:14px;border:0;font-weight:800;font-size:15px;cursor:pointer;font-family:inherit}
.mvm-sheet .no{background:rgba(255,255,255,.07);color:#fff}
.mvm-sheet .si{background:#facc15;color:#111}
.mvm-toast{position:fixed;left:50%;top:calc(18px + env(safe-area-inset-top,0px));z-index:10001;transform:translate(-50%,-30px);opacity:0;transition:all .35s cubic-bezier(.2,.8,.2,1);
 display:flex;align-items:center;gap:10px;padding:10px 18px 10px 10px;border-radius:99px;background:#0f1318;border:1px solid rgba(250,204,21,.4);
 color:#fff;font-weight:800;font-size:15px;white-space:nowrap;box-shadow:0 10px 30px rgba(0,0,0,.5)}
.mvm-toast.on{transform:translate(-50%,0);opacity:1}
.mvm-toast img{width:36px;height:36px;border-radius:50%}
.mvm-toast small{display:block;font-weight:600;font-size:12.5px;color:#facc15;white-space:normal;max-width:240px}
.mvm-toast.meta{border-radius:20px}
.mvm-goal{margin-top:10px;padding:9px 12px;border-radius:12px;background:rgba(250,204,21,.1);border:1px solid rgba(250,204,21,.35);font-size:13.5px;line-height:1.35;color:#fff}
.mvm-goal b{color:#facc15}
/* Negocio: sin nivel ni barra; la moneda ocupa la esquina, el aviso va debajo de ella */
.mvm-hero.biz{min-height:215px}
.mvm-hero.biz .mvm-goal{margin-top:52px}
.mvm-hero.biz .mvm-dest+.mvm-goal{margin-top:28px}
.mvm-bizsub{margin-top:6px;font-size:13px;color:#9aa3af;font-weight:600;max-width:58%}
.mvm-how.c3{grid-template-columns:1fr 1fr 1fr}
.mvm-how.c1{grid-template-columns:1fr}
.mvm-how small{display:block;margin-top:2px;font-size:11.5px;color:#9aa3af;font-weight:600}
.mvm-dest{display:inline-flex;align-items:center;gap:6px;margin-top:12px;padding:6px 12px;border-radius:99px;background:rgba(250,204,21,.14);border:1px solid rgba(250,204,21,.45);color:#facc15;font-weight:800;font-size:13px}
.mvm-vence{display:flex;gap:12px;align-items:flex-start;padding:14px 16px;border-radius:18px;margin-top:12px;
 background:linear-gradient(135deg,rgba(250,204,21,.12),rgba(250,204,21,.03));border:1px solid rgba(250,204,21,.4);font-size:13.5px;line-height:1.4}
.mvm-vence .ic{flex-shrink:0;width:34px;height:34px;border-radius:50%;display:grid;place-items:center;background:rgba(250,204,21,.18);color:#facc15}
.mvm-vence b{color:#fff}
.mvm-fin{margin-top:12px;padding:11px 14px;border-radius:14px;background:rgba(250,204,21,.07);border:1px solid rgba(250,204,21,.28);font-size:13px;line-height:1.4;color:#d7dbe0}
.mvm-fin b{color:#facc15}
/* Al terminar el viaje: tarjetita arriba con la moneda que cae girando (18-dic-2026) */
.mvm-win{position:fixed;left:50%;top:calc(14px + env(safe-area-inset-top,0px));z-index:10002;pointer-events:none;
 transform:translate(-50%,-14px) scale(.92);opacity:0;transition:opacity .35s ease,transform .45s cubic-bezier(.2,.9,.3,1.2)}
.mvm-win.on{opacity:1;transform:translate(-50%,0) scale(1)}
.mvm-win.off{opacity:0;transform:translate(-50%,-10px) scale(.96);transition:opacity .3s,transform .3s}
.mvm-win-box{position:relative;display:flex;align-items:center;gap:12px;padding:9px 20px 9px 10px;border-radius:999px;white-space:nowrap;
 background:linear-gradient(135deg,rgba(24,20,10,.94),rgba(12,14,18,.94));border:1px solid rgba(250,204,21,.5);
 box-shadow:0 12px 32px rgba(0,0,0,.45),0 0 0 1px rgba(255,255,255,.04) inset,0 0 24px rgba(250,204,21,.18);-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px)}
.mvm-win-box.meta{border-radius:22px;white-space:normal}
.mvm-win-coin{position:relative;flex-shrink:0;width:52px;height:52px;perspective:300px}
.mvm-win-coin .mvm-in{animation:mvmDrop 1.1s cubic-bezier(.2,.9,.25,1) .1s both,mvmTilt 3.6s ease-in-out 1.2s infinite}
.mvm-win-coin .mvm-in img.e1{transform:translateZ(-1.5px)}.mvm-win-coin .mvm-in img.e2{transform:translateZ(-3px)}.mvm-win-coin .mvm-in img.e3{transform:translateZ(-4.5px)}
.mvm-win-coin .mvm-shine{animation:mvmShine 2.2s ease-in-out .9s infinite}
.mvm-win-glow{position:absolute;left:50%;top:50%;width:84px;height:84px;margin:-42px 0 0 -42px;border-radius:50%;
 background:radial-gradient(circle,rgba(250,204,21,.4),transparent 68%);animation:mvmGlow 1s ease-out .7s both}
.mvm-win-ring{position:absolute;left:50%;top:50%;width:52px;height:52px;margin:-26px 0 0 -26px;border-radius:50%;border:2px solid rgba(250,214,90,.9);
 opacity:0;animation:mvmRing .8s ease-out .95s}
.mvm-win i{position:absolute;left:50%;top:50%;width:4px;height:4px;margin:-2px;border-radius:50%;background:#ffe28a;box-shadow:0 0 8px 2px rgba(255,210,90,.8);
 opacity:0;animation:mvmSpark .8s ease-out 1s both}
.mvm-win-txt{display:flex;flex-direction:column;line-height:1.15;animation:mvmUp .45s ease-out .75s both}
.mvm-win-n{font-size:24px;font-weight:900;letter-spacing:-.03em;color:#facc15}
.mvm-win-n small{margin-left:6px;font-size:14px;font-weight:700;letter-spacing:0;color:#fff}
.mvm-win-t{font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#bfa660}
.mvm-win-g{margin-top:4px;font-size:12.5px;font-weight:600;color:#e5e7eb;max-width:230px}
.mvm-win-g b{color:#facc15}
@keyframes mvmDrop{0%{transform:translateY(-60px) rotateY(-1080deg) rotateX(20deg) scale(.5);opacity:0}15%{opacity:1}
 80%{transform:translateY(2px) rotateY(-36deg) rotateX(14deg) scale(1.05)}100%{transform:rotateY(-24deg) rotateX(12deg) scale(1)}}
@keyframes mvmGlow{from{transform:scale(.3);opacity:0}60%{opacity:1}to{transform:scale(1);opacity:.6}}
@keyframes mvmRing{0%{transform:scale(.8);opacity:.9}100%{transform:scale(1.8);opacity:0}}
@keyframes mvmUp{from{transform:translateX(-8px);opacity:0}to{transform:none;opacity:1}}
@keyframes mvmSpark{0%{transform:translate(0,0) scale(1);opacity:1}100%{transform:translate(var(--x),var(--y)) scale(.3);opacity:0}}
@media (prefers-reduced-motion:reduce){.mvm-win,.mvm-win-coin .mvm-in,.mvm-win-coin .mvm-shine,.mvm-win-glow,.mvm-win-txt{animation:none;transition:none}.mvm-win i,.mvm-win-ring{display:none}}
`;

  let styled = false;
  function style() {
    if (styled) return;
    styled = true;
    const s = document.createElement("style");
    s.textContent = CSS;
    document.head.appendChild(s);
  }

  const ruta = (who) => (who.type === "driver" ? "driver" : who.type === "business" ? "business" : "rider");
  const fmtDia = (iso) => {
    const [y, m, d] = String(iso || "").slice(0, 10).split("-").map(Number);
    return y ? new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString("es-MX", { day: "numeric", month: "long", timeZone: "UTC" }) : "";
  };

  async function fetchSummary(who) {
    if (!who || !who.phone || !who.pin) return null;
    try {
      const r = await fetch(`${API}/api/puntos/${ruta(who)}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ phone: who.phone, pin: who.pin }),
      });
      if (!r.ok) return null;
      return await r.json();
    } catch { return null; }
  }

  const fmtN = (n) => Number(n || 0).toLocaleString("es-MX");
  function fmtDate(s) {
    const d = new Date(String(s).replace(" ", "T") + "Z");
    if (isNaN(d)) return "";
    return d.toLocaleDateString("es-MX", { timeZone: "America/Merida", day: "numeric", month: "short" }).replace(".", "") + " · " +
      d.toLocaleTimeString("es-MX", { timeZone: "America/Merida", hour: "numeric", minute: "2-digit" });
  }

  // Parte 2: las monedas quedan guardadas en la blockchain. A la vista NO se
  // dice "blockchain" ni se muestra la dirección (a la gente le suena a estafa
  // cripto, 11-nov): solo "protegidas" + un comprobante en letra chica.
  function chainCard(d) {
    const w = d.wallet;
    if (!w || !w.address) return "";
    const pend = d.balance - w.onchain; // < 0 = canje que se guarda esta noche
    const estado = d.balance === 0 ? "Cuando ganes monedas, aquí quedan guardadas."
      : pend > 0 ? `<b>${fmtN(w.onchain)} guardadas</b> · ${fmtN(pend)} se guardan esta noche`
      : `<b>Todas tus ${fmtN(d.balance)} monedas están guardadas</b>`;
    return `<div class="mvm-card mvm-chain">
  <div class="hd"><span class="sh"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z"/><path d="M8.5 12l2.5 2.5 4.5-5"/></svg></span><b>Tus monedas están protegidas</b></div>
  <div class="mvm-note" style="margin-top:0">Quedan guardadas en un registro seguro que nadie puede borrar ni cambiar, ni siquiera nosotros.</div>
  <div class="mvm-ok"><i>✓</i><span>${estado}</span></div>
  ${w.explorerUrl ? `<a class="mvm-comp" href="${esc(w.explorerUrl)}" target="_blank" rel="noopener">Ver comprobante</a>` : ""}
</div>`;
  }

  // "Te faltan X monedas para tu premio en Y": el premio más cercano que solo
  // espera monedas (no nivel ni cupo).
  function nextGoal(c) {
    const ps = (c && c.premios || []).filter((p) => p.blocked === "monedas" && p.faltan > 0);
    if (!ps.length) return null;
    return ps.reduce((a, b) => (b.faltan < a.faltan ? b : a));
  }
  function goalText(g, html) {
    const e = html ? esc : (x) => String(x);
    const n = html ? `<b>${fmtN(g.faltan)} monedas</b>` : `${fmtN(g.faltan)} monedas`;
    return `Te faltan ${n} para ${e(g.title)}${g.business ? ` en ${e(g.business)}` : ""}`;
  }

  const WHY = {
    nivel: (p) => `Desde nivel ${esc(p.minLevel)}`,
    codigo: () => "Tu código está arriba",
    fin: () => "Terminó la promoción",
    mes: () => "Ya lo usaste este mes",
    agotado: () => "Se acabaron los de este mes",
    monedas: (p) => `Te faltan ${fmtN(p.faltan)}`,
  };
  // Fecha de fin de la promoción (la manda el servidor, puntos.js finInfo).
  function finHtml(f) {
    if (!f) return "";
    if (f.ganarAbierto) return `<div class="mvm-fin">📅 Promoción válida hasta el <b>${esc(f.ganarHasta)}</b>. Puedes canjear tus monedas hasta el ${esc(f.canjeHasta)}.</div>`;
    if (f.canjeAbierto) return `<div class="mvm-fin">📅 La promoción terminó el ${esc(f.ganarHasta)}: los viajes ya no dan monedas. <b>Canjea las tuyas antes del ${esc(f.canjeHasta)}.</b></div>`;
    return `<div class="mvm-fin">📅 La promoción de monedas terminó. Gracias por viajar con MotoVecino.</div>`;
  }
  function premiosHtml(c) {
    const note = `<div class="mvm-note">Las monedas son un premio por usar MotoVecino: no se venden ni se cambian por dinero.</div>`;
    if (!c || !c.premios || !c.premios.length) {
      return `<div class="mvm-card"><div class="mvm-soon"><i>MUY PRONTO</i> Canjea tus monedas por premios</div>${note}</div>`;
    }
    const rows = c.premios.map((p) => `<div class="mvm-pz">
  <div class="ic">${p.kind === "viaje" ? "🛺" : p.kind === "cuota" ? "🛵" : p.kind === "destacado" ? "⭐" : p.kind === "servicio" ? "📣" : "🎁"}</div>
  <div class="t"><b>${esc(p.title)}</b>${p.detail ? `<span>${esc(p.detail)}</span>` : ""}${p.business ? `<em>En ${esc(p.business)}</em>` : ""}</div>
  <div class="r"><div class="cost"><img src="icons/moneda-mv-chica.webp?v=4" alt="" width="18" height="18">${fmtN(p.cost)}</div>
  ${p.blocked ? `<button class="mvm-btn" disabled>Canjear</button><span class="mvm-why">${WHY[p.blocked](p)}</span>`
    : `<button class="mvm-btn" data-canje="${p.id}">Canjear</button>`}</div>
</div>`).join("");
    // Pasajero: cuántos "viaje sin cuota" ya tiene listos (se aplican solos).
    const listos = Number(c.viajesSinCuota) || 0;
    const listosHtml = listos ? `<div class="mvm-note" style="font-weight:700">🛺 Tienes ${listos} viaje${listos === 1 ? "" : "s"} sin la cuota de $2 listo${listos === 1 ? "" : "s"}. Se aplica solo en tu siguiente viaje en mototaxi.</div>` : "";
    return `<div class="mvm-card"><h3>Canjea tus monedas</h3>${listosHtml}${rows}${note}</div>`;
  }
  function codesHtml(c) {
    if (!c || !c.codes || !c.codes.length) return "";
    return c.codes.map((k) => `<div class="mvm-code"><span>Tu código para <b>${esc(k.title)}</b></span>
  <span class="big">${esc(k.code)}</span><span>Muéstralo en ${esc(k.business || "el negocio")}</span>
  <small data-exp="${esc(k.expiresAt)}">Vence en ${minsLeft(k.expiresAt)} min · si no lo usas, no pierdes tus monedas</small></div>`).join("");
  }
  function minsLeft(s) {
    const t = new Date(String(s).replace(" ", "T") + "Z").getTime();
    return Math.max(0, Math.ceil((t - Date.now()) / 60000));
  }

  function sheet(html) {
    return new Promise((resolve) => {
      const el = document.createElement("div");
      el.className = "mvm-sheet";
      el.innerHTML = `<div>${html}</div>`;
      el.addEventListener("click", (e) => {
        if (e.target === el || e.target.closest(".no")) { el.remove(); resolve(false); }
        else if (e.target.closest(".si")) { el.remove(); resolve(true); }
      });
      document.body.appendChild(el);
    });
  }

  async function doCanje(ov, who, d, id) {
    const p = d.canje.premios.find((x) => String(x.id) === String(id));
    if (!p) return;
    const msg = p.kind === "viaje"
      ? `Se descuentan ${fmtN(p.cost)} monedas. En tu siguiente viaje en mototaxi pagas $2 menos, y tu chofer gana lo mismo.`
      : p.kind === "cuota"
      ? `Se descuentan ${fmtN(p.cost)} monedas y queda como saldo a favor: se descuenta solo de lo que entregas a MotoVecino.`
      : p.kind === "destacado"
      ? `Se descuentan ${fmtN(p.cost)} monedas y tu negocio sale hasta arriba en la lista de tu municipio desde hoy.`
      : p.kind === "servicio"
      ? `Se descuentan ${fmtN(p.cost)} monedas y el equipo de MotoVecino te escribe por WhatsApp para prepararlo.`
      : `Te damos un código que dura 15 minutos. Muéstralo en ${esc(p.business || "el negocio")}. Tus monedas se descuentan hasta que el negocio lo confirme.`;
    const ok = await sheet(`<h3>${esc(p.title)}</h3><p>${msg}</p><div class="row"><button class="no">Cancelar</button><button class="si">Canjear ${fmtN(p.cost)}</button></div>`);
    if (!ok) return;
    let r, data;
    try {
      r = await fetch(`${API}/api/puntos/${ruta(who)}/canjear`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ phone: who.phone, pin: who.pin, premioId: p.id }),
      });
      data = await r.json();
    } catch { data = { error: "Sin conexión. Intenta otra vez." }; }
    if (!r || !r.ok) {
      await sheet(`<h3>No se pudo</h3><p>${esc(data.error || "Intenta otra vez.")}</p><div class="row"><button class="si">Entendido</button></div>`);
    } else if (data.kind === "viaje") {
      await sheet(`<h3>¡Listo! 🎉</h3><p>Tu siguiente viaje en mototaxi va sin la cuota de $2: pagas $2 menos. Se aplica solo, no tienes que hacer nada.</p><div class="row"><button class="si">Perfecto</button></div>`);
    } else if (data.kind === "cuota") {
      await sheet(`<h3>¡Listo! 🎉</h3><p>${esc(data.title)}. Ya quedó como saldo a favor y se descuenta solo de lo que entregas a MotoVecino.</p><div class="row"><button class="si">Perfecto</button></div>`);
    } else if (data.kind === "destacado") {
      await sheet(`<h3>¡Ya eres destacado! ⭐</h3><p>Tu negocio sale hasta arriba en la lista de tu municipio hasta el ${esc(fmtDia(data.hasta))}.</p><div class="row"><button class="si">Perfecto</button></div>`);
    } else if (data.kind === "servicio") {
      await sheet(`<h3>¡Listo! 📣</h3><p>${esc(data.title)}. Te escribimos por WhatsApp en estos días para prepararlo.</p><div class="row"><button class="si">Perfecto</button></div>`);
    }
    await refresh(ov, who);
  }

  async function refresh(ov, who) {
    const d = await fetchSummary(who);
    if (!d || !d.active) return;
    const y = ov.scrollTop;
    ov.innerHTML = render(d, who);
    ov._d = d;
    ov.scrollTop = y;
    remember(who, d.earned ?? d.balance);
    const bar = ov.querySelector(".mvm-bar i");
    if (bar) { bar.style.transition = "none"; bar.style.width = bar.dataset.pct + "%"; }
  }

  function render(d, who) {
    // El nivel va por lo ganado en total (canjear premios no te baja de nivel).
    const toNext = d.nextAt != null ? d.nextAt - (d.earned ?? d.balance) : 0;
    const moves = (d.moves || []).map((m) => {
      const neg = m.amount < 0;
      const title = m.kind === "vencidas" ? "Monedas vencidas"
        : neg ? `Canje: ${esc(m.premio || "premio")}`
        : m.envio ? (who.type === "business" ? "Envío entregado" : who.type === "driver" ? "Envío de negocio" : "Pedido a domicilio")
        : m.serviceKind === "mandado" ? "Mandado"
        : m.serviceKind === "domicilio" ? "Envío a domicilio"
        : m.rideType === "taxi" ? "Viaje en taxi" : "Viaje en mototaxi";
      return `<div class="mvm-mv"><div class="ic">${m.kind === "vencidas" ? "⌛" : neg ? "🎁" : `<img src="icons/moneda-mv-chica.webp?v=4" alt="" width="36" height="36">`}</div><div class="t"><b>${title}</b><span>${esc(fmtDate(m.createdAt))}</span></div>
<div class="a${neg ? " neg" : ""}">${neg ? "" : "+"}${fmtN(m.amount)}</div></div>`;
    }).join("");
    const biz = who.type === "business";
    const role = biz ? "por cada envío que te entrega un chofer de MotoVecino" : who.type === "driver" ? "por cada viaje o envío que terminas" : "por cada viaje que haces y cada pedido que te llega";
    const pt = d.perTrip || {};
    const how = biz
      ? `<div class="mvm-how c1"><div><b>+${pt.negocio}</b><span>Envío entregado</span></div></div>`
      : `<div class="mvm-how c3"><div><b>+${pt.moto}</b><span>Mototaxi</span></div><div><b>+${pt.taxi}</b><span>Taxi</span></div><div><b>+${pt.envio}</b><span>${who.type === "driver" ? "Envío" : "Pedido"}</span><small>${who.type === "driver" ? "de negocio" : "a domicilio"}</small></div></div>`;
    const v = d.vence;
    const vence = v && v.dias <= 30
      ? `<div class="mvm-vence"><span class="ic">⌛</span><span><b>Tus monedas se vencen el ${esc(fmtDia(v.at))}</b><br>${biz ? "Pide un envío" : "Haz un viaje"} antes y se quedan contigo.</span></div>` : "";
    return `<div class="mvm-wrap">
<div class="mvm-top"><button class="mvm-back" data-close aria-label="Regresar">‹</button><h2>${biz ? "Monedas de tu negocio" : "Mis monedas"}</h2></div>
<div class="mvm-hero${biz ? " biz" : ""}">
  <div class="mvm-coin" role="img" aria-label="Monedas MotoVecino"><div class="mvm-c b"><div class="mvm-in"><img class="e3" src="icons/moneda-mv.webp?v=4" alt=""><img class="e2" src="icons/moneda-mv.webp?v=4" alt=""><img class="e1" src="icons/moneda-mv.webp?v=4" alt=""><img src="icons/moneda-mv.webp?v=4" alt=""><span class="mvm-shine"></span></div></div><div class="mvm-c f"><div class="mvm-in"><img class="e3" src="icons/moneda-mv.webp?v=4" alt=""><img class="e2" src="icons/moneda-mv.webp?v=4" alt=""><img class="e1" src="icons/moneda-mv.webp?v=4" alt=""><img src="icons/moneda-mv.webp?v=4" alt=""><span class="mvm-shine"></span></div></div></div>
  <div class="mvm-lab">Monedas MotoVecino</div>
  <div class="mvm-bal">${fmtN(d.balance)}<small>monedas</small></div>
  ${biz ? `<div class="mvm-bizsub">+${fmtN(pt.negocio)} por cada envío entregado</div>` + (d.destacadoHasta ? `<div class="mvm-dest">⭐ Destacado hasta el ${esc(fmtDia(d.destacadoHasta))}</div>` : "")
    : `<div class="mvm-lvl">★ Nivel ${esc(d.level)}</div>
  <div class="mvm-bar"><i data-pct="${Math.max(0, Math.min(100, d.pct))}"></i></div>
  <div class="mvm-barlab"><span>${d.nextAt != null ? `Te faltan ${fmtN(toNext)} para ${esc(d.nextLevel)}` : "¡Llegaste al nivel más alto!"}</span><span>${d.pct}%</span></div>`}
  ${(() => { const g = nextGoal(d.canje); return g ? `<div class="mvm-goal">🎁 ${goalText(g, true)}</div>` : ""; })()}
</div>
${vence}
${finHtml(d.fin)}
${d.fin && d.fin.ganarAbierto === false ? "" : `<div class="mvm-card"><h3>Cómo ganas monedas</h3>
  ${how}
  <div class="mvm-note">Ganas monedas ${role}. Cuentan hasta ${d.dailyCap} ${biz ? "envíos" : "viajes"} al día (hoy llevas ${d.todayTrips}). Se vencen solo si no usas la app en ${d.venceMeses || 3} meses.</div>
</div>`}
${chainCard(d)}
${codesHtml(d.canje)}
${premiosHtml(d.canje)}
<div class="mvm-card"><h3>Tus movimientos</h3>${moves || `<div class="mvm-empty">${biz ? "Cuando un chofer entregue tu primer envío, aquí verás tus monedas." : "Termina tu primer viaje y aquí verás tus monedas."}</div>`}</div>
</div>`;
  }

  function close(ov) {
    ov.classList.remove("on");
    setTimeout(() => ov.remove(), 200);
  }

  async function open(who) {
    style();
    const ov = document.createElement("div");
    ov.className = "mvm-ov";
    ov.innerHTML = `<div class="mvm-wrap"><div class="mvm-top"><button class="mvm-back" data-close aria-label="Regresar">‹</button><h2>Mis monedas</h2></div><div class="mvm-empty">Cargando…</div></div>`;
    ov.addEventListener("click", (e) => {
      if (e.target.closest("[data-close]")) { clearInterval(ov._t); return close(ov); }
      const b = e.target.closest("[data-canje]");
      if (b && ov._d) { b.disabled = true; doCanje(ov, who, ov._d, b.dataset.canje).finally(() => { b.disabled = false; }); }
    });
    // Cuenta regresiva de los códigos; cuando uno se vence (o el negocio lo usa) se refresca.
    ov._t = setInterval(() => {
      if (!document.body.contains(ov)) return clearInterval(ov._t);
      let vencido = false;
      ov.querySelectorAll("[data-exp]").forEach((el) => {
        const m = minsLeft(el.dataset.exp);
        if (m <= 0) vencido = true;
        else el.textContent = `Vence en ${m} min · si no lo usas, no pierdes tus monedas`;
      });
      if (vencido || ov.querySelector("[data-exp]")) refresh(ov, who);
    }, 20000);
    document.body.appendChild(ov);
    requestAnimationFrame(() => ov.classList.add("on"));
    const d = await fetchSummary(who);
    if (!d || !d.active) {
      ov.querySelector(".mvm-empty").textContent = d ? "Las monedas todavía no están disponibles." : "Sin conexión. Intenta otra vez.";
      return;
    }
    ov.innerHTML = render(d, who);
    ov._d = d;
    remember(who, d.earned ?? d.balance);
    requestAnimationFrame(() => setTimeout(() => {
      const bar = ov.querySelector(".mvm-bar i");
      if (bar) bar.style.width = bar.dataset.pct + "%";
    }, 60));
  }

  // Muestra la fila del menú solo si el servidor tiene las monedas prendidas.
  async function check(who, onActive) {
    const d = await fetchSummary(who);
    if (d && d.active) {
      remember(who, d.earned ?? d.balance, true);
      // Se baja de una vez la moneda chica (5 KB) para que el aviso salga al instante.
      try { new Image().src = "icons/moneda-mv-chica.webp?v=4"; } catch {}
      onActive && onActive(d);
    }
    return d;
  }

  // Se guarda lo GANADO en total (solo sube; canjear no lo baja) para saber
  // cuánto ganó en el último viaje.
  const key = (who) => `mv_monedas_ganadas_${who.type}`;
  function remember(who, bal, onlyIfEmpty) {
    try {
      if (onlyIfEmpty && localStorage.getItem(key(who)) != null) return;
      localStorage.setItem(key(who), String(bal));
    } catch {}
  }

  // d (opcional) = resumen recién pedido: si hay premio cerca, el aviso lo dice.
  function celebrate(n, d) {
    n = Number(n) || 0;
    if (n <= 0) return;
    style();
    const g = d && d.canje ? nextGoal(d.canje) : null;
    // Tarjetita arriba: la moneda cae girando, brilla y sale "+10". Se quita sola;
    // no atrapa toques (debajo puede estar «Aceptar» de un viaje nuevo).
    const sparks = [[-30, -22], [30, -24], [-34, 14], [34, 12], [-10, -34], [14, 32]]
      .map(([x, y]) => `<i style="--x:${x}px;--y:${y}px"></i>`).join("");
    const coin = `<img class="e3" src="icons/moneda-mv.webp?v=4" alt=""><img class="e2" src="icons/moneda-mv.webp?v=4" alt=""><img class="e1" src="icons/moneda-mv.webp?v=4" alt=""><img src="icons/moneda-mv.webp?v=4" alt=""><span class="mvm-shine"></span>`;
    const w = document.createElement("div");
    w.className = "mvm-win";
    w.setAttribute("role", "status");
    w.innerHTML = `<div class="mvm-win-box${g ? " meta" : ""}"><div class="mvm-win-coin"><div class="mvm-win-glow"></div><div class="mvm-win-ring"></div>${sparks}<div class="mvm-in">${coin}</div></div>
<div class="mvm-win-txt"><div class="mvm-win-n">+${fmtN(n)}<small>monedas</small></div><div class="mvm-win-t">MotoVecino</div>${g ? `<div class="mvm-win-g">🎁 ${goalText(g, true)}</div>` : ""}</div></div>`;
    let gone = false;
    const close = () => { if (gone) return; gone = true; w.classList.add("off"); setTimeout(() => w.remove(), 320); };
    document.body.appendChild(w);
    requestAnimationFrame(() => requestAnimationFrame(() => w.classList.add("on")));
    setTimeout(close, g ? 3800 : 3200);
  }

  // Pasajero: el aviso del viaje terminado no trae cuánto ganó; se compara el
  // saldo de antes con el de ahora.
  async function celebrateIfNew(who) {
    let before = null;
    try { before = localStorage.getItem(key(who)); } catch {}
    const d = await fetchSummary(who);
    if (!d || !d.active) return;
    const now = d.earned ?? d.balance;
    remember(who, now);
    if (before != null && now > Number(before)) celebrate(now - Number(before), d);
  }

  // Solo actualiza lo guardado (después de un aviso que ya trajo el número exacto).
  async function sync(who) {
    const d = await fetchSummary(who);
    if (d && d.active) remember(who, d.earned ?? d.balance);
    return d;
  }

  // El aviso ya trae cuántas ganó: pide el resumen (para decir cuánto falta para
  // el premio más cercano) y luego avisa. Si no contesta, avisa sin la meta.
  async function celebrateEarned(who, n) {
    const d = await Promise.race([sync(who), new Promise((ok) => setTimeout(() => ok(null), 2500))]).catch(() => null);
    celebrate(n, d && d.active ? d : null);
    return d && d.active ? d : null;
  }

  window.MVMonedas = { check, open, celebrate, celebrateIfNew, celebrateEarned, sync };
})();
