/* t5diag iPad-app: logs bewaren (IndexedDB), rapport tonen, vergelijken. Alles lokaal. */
(function () {
  "use strict";
  const $app = document.getElementById("app");
  document.getElementById("versie").textContent = `t5diag ${T5.VERSIE} · rekent op dit toestel · leest alleen`;
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const KLEUR = { R1: "#d62728", R2: "#ff7f0e", R5: "#9467bd", R6: "#8c564b", R7: "#7f7f7f", R8: "#17becf" };

  // ---------------------------------------------------------------- opslag
  let dbP = null;
  function db() {
    if (!dbP) dbP = new Promise((ok, nok) => {
      const r = indexedDB.open("t5diag", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("logs", { keyPath: "id" });
      r.onsuccess = () => ok(r.result); r.onerror = () => nok(r.error);
    });
    return dbP;
  }
  async function tx(modus, fn) {
    const d = await db();
    return new Promise((ok, nok) => {
      const t = d.transaction("logs", modus), s = t.objectStore("logs"); const r = fn(s);
      t.oncomplete = () => ok(r && r.result); t.onerror = () => nok(t.error);
    });
  }
  const alleLogs = () => tx("readonly", (s) => s.getAll());
  const haalLog = (id) => tx("readonly", (s) => s.get(id));
  const bewaar = (l) => tx("readwrite", (s) => s.put(l));
  const wis = (id) => tx("readwrite", (s) => s.delete(id));
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

  function nuTekst(d = new Date()) {
    const p = (x) => String(x).padStart(2, "0");
    return `${p(d.getDate())}-${p(d.getMonth() + 1)}-${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  // -------------------------------------------------------------- grafieken
  // series: [{y, kleur, label, as:'l'|'r', breedte}], x = tijd
  function grafiek(container, { titel, x, series, ylabel, y2label, gebeurtenissen = [], hoogte = 260, scatter = false, hlijnen = [] }) {
    const wrap = document.createElement("div"); wrap.className = "grafiek";
    wrap.innerHTML = `<h3>${esc(titel)}</h3><div class="uitlees"> </div>`;
    const cv = document.createElement("canvas"); wrap.appendChild(cv); container.appendChild(wrap);
    const uitlees = wrap.querySelector(".uitlees");
    const M = { l: 56, r: series.some((s) => s.as === "r") ? 52 : 14, t: 10, b: 30 };
    const bereik = (arrs) => {
      let lo = Infinity, hi = -Infinity;
      for (const a of arrs) for (const v of a) if (Number.isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
      if (!Number.isFinite(lo)) return [0, 1];
      if (lo === hi) { lo -= 1; hi += 1; }
      const pad = (hi - lo) * 0.05; return [lo - pad, hi + pad];
    };
    const xs = scatter ? series.map((s) => s.x) : [x];
    const [x0, x1] = bereik(xs);
    const [l0, l1] = bereik(series.filter((s) => s.as !== "r").map((s) => s.y).concat(hlijnen.length ? [hlijnen] : []));
    const rs = series.filter((s) => s.as === "r"); const [r0, r1] = rs.length ? bereik(rs.map((s) => s.y)) : [0, 1];
    let cursor = null;

    function ticks(lo, hi, n) {
      const ruw = (hi - lo) / n, mag = 10 ** Math.floor(Math.log10(ruw)), st = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= ruw);
      const uit = []; for (let v = Math.ceil(lo / st) * st; v <= hi; v += st) uit.push(+v.toFixed(10)); return uit;
    }
    function teken() {
      const dpr = window.devicePixelRatio || 1, W = cv.clientWidth, H = hoogte;
      cv.width = W * dpr; cv.height = H * dpr; cv.style.height = H + "px";
      const c = cv.getContext("2d"); c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, W, H);
      const pw = W - M.l - M.r, ph = H - M.t - M.b;
      const X = (v) => M.l + (v - x0) / (x1 - x0) * pw, YL = (v) => M.t + ph - (v - l0) / (l1 - l0) * ph, YR = (v) => M.t + ph - (v - r0) / (r1 - r0) * ph;
      c.font = "11px -apple-system,system-ui,sans-serif"; c.fillStyle = "#555"; c.strokeStyle = "#eee"; c.lineWidth = 1;
      for (const v of ticks(l0, l1, 5)) { const y = YL(v); c.beginPath(); c.moveTo(M.l, y); c.lineTo(M.l + pw, y); c.stroke(); c.textAlign = "right"; c.fillText(v, M.l - 4, y + 4); }
      for (const v of ticks(x0, x1, Math.max(3, Math.floor(pw / 80)))) { const xx = X(v); c.beginPath(); c.moveTo(xx, M.t); c.lineTo(xx, M.t + ph); c.stroke(); c.textAlign = "center"; c.fillText(v, xx, M.t + ph + 14); }
      if (rs.length) for (const v of ticks(r0, r1, 5)) { c.textAlign = "left"; c.fillStyle = rs[0].kleur; c.fillText(v, M.l + pw + 4, YR(v) + 4); }
      c.fillStyle = "#555"; c.textAlign = "center"; c.fillText(scatter ? (ylabel ? "" : "") : "tijd (s)", M.l + pw / 2, H - 3);
      c.save(); c.translate(11, M.t + ph / 2); c.rotate(-Math.PI / 2); c.fillText(ylabel || "", 0, 0); c.restore();
      if (y2label) { c.save(); c.translate(W - 5, M.t + ph / 2); c.rotate(Math.PI / 2); c.fillStyle = rs[0].kleur; c.fillText(y2label, 0, 0); c.restore(); }
      c.save(); c.beginPath(); c.rect(M.l, M.t, pw, ph); c.clip();
      for (const e of gebeurtenissen) {
        const k = KLEUR[e.regel.slice(0, 2)] || "#999";
        if (e.regel === "R7" || e.regel === "R8") { c.strokeStyle = k; c.setLineDash([5, 4]); c.beginPath(); c.moveTo(X(e.t_start), M.t); c.lineTo(X(e.t_start), M.t + ph); c.stroke(); c.setLineDash([]); }
        else { c.fillStyle = k + "30"; c.fillRect(X(e.t_start), M.t, Math.max(2, X(Math.max(e.t_eind, e.t_start + 0.2)) - X(e.t_start)), ph); }
      }
      for (const h of hlijnen) { c.strokeStyle = "#999"; c.setLineDash([5, 4]); c.beginPath(); c.moveTo(M.l, YL(h)); c.lineTo(M.l + pw, YL(h)); c.stroke(); c.setLineDash([]); }
      for (const s of series) {
        const Y = s.as === "r" ? YR : YL, sx = scatter ? s.x : x;
        c.strokeStyle = s.kleur; c.fillStyle = s.kleur + "80"; c.lineWidth = s.breedte || 1.5;
        if (scatter) { for (let i = 0; i < sx.length; i++) if (Number.isFinite(s.y[i]) && Number.isFinite(sx[i])) c.fillRect(X(sx[i]) - 1.5, Y(s.y[i]) - 1.5, 3, 3); continue; }
        const stap = Math.max(1, Math.floor(sx.length / (pw * 2)));
        c.beginPath(); let pen = false;
        for (let i = 0; i < sx.length; i += stap) {
          const v = s.y[i]; if (!Number.isFinite(v)) { pen = false; continue; }
          const px = X(sx[i]), py = Y(v); if (pen) c.lineTo(px, py); else { c.moveTo(px, py); pen = true; }
        }
        c.stroke();
      }
      if (cursor !== null && !scatter) { c.strokeStyle = "#000"; c.lineWidth = 1; c.beginPath(); c.moveTo(X(x[cursor]), M.t); c.lineTo(X(x[cursor]), M.t + ph); c.stroke(); }
      c.restore();
      // legende
      let lx = M.l + 6; c.font = "11px -apple-system,system-ui,sans-serif"; c.textAlign = "left";
      for (const s of series) { c.fillStyle = s.kleur; c.fillRect(lx, M.t + 4, 12, 3); c.fillStyle = "#333"; c.fillText(s.label, lx + 15, M.t + 10); lx += 22 + c.measureText(s.label).width; }
    }
    function lees(ev) {
      if (scatter) return;
      const r = cv.getBoundingClientRect(), pw = r.width - M.l - M.r;
      const tx_ = x0 + ((ev.clientX - r.left) - M.l) / pw * (x1 - x0);
      let i = Math.round((tx_ - x[0]) / ((x[x.length - 1] - x[0]) / (x.length - 1) || 1));
      i = Math.max(0, Math.min(x.length - 1, i)); cursor = i;
      uitlees.textContent = `t = ${x[i].toFixed(1)} s · ` + series.map((s) => `${s.label}: ${Number.isFinite(s.y[i]) ? (Math.abs(s.y[i]) >= 100 ? s.y[i].toFixed(0) : s.y[i].toFixed(1)) : "–"}`).join(" · ");
      teken();
    }
    cv.addEventListener("pointerdown", lees); cv.addEventListener("pointermove", (e) => { if (e.buttons || e.pointerType === "mouse") lees(e); });
    new ResizeObserver(teken).observe(cv);
    teken();
  }

  function grafieken(container, res, alleenRail = false) {
    const df = res.log.df, t = df.t, ev = res.gebeurtenissen;
    if (df.rail_werk || df.rail_gevr) {
      const s = [];
      if (df.rail_gevr) s.push({ y: df.rail_gevr, kleur: "#1f77b4", label: "gevraagd" });
      if (df.rail_werk) s.push({ y: df.rail_werk, kleur: "#d62728", label: "werkelijk" });
      if (df.rail_regel) s.push({ y: df.rail_regel, kleur: "#2ca02c", label: "drukregeling %", as: "r", breedte: 1 });
      if (df.doseerklep) s.push({ y: df.doseerklep, kleur: "#ff7f0e", label: "doseerklep N290 %", as: "r", breedte: 1 });
      grafiek(container, { titel: "Raildruk (rood vlak = te hoog, oranje = te laag)" + (df.rail_gevr ? "" : " – GEVRAAGDE raildruk zit niet in deze log"), x: t, series: s, ylabel: "bar", y2label: df.rail_regel || df.doseerklep ? "%" : "", gebeurtenissen: ev });
    }
    if (alleenRail) return;
    if (df.boost_werk || df.boost_gevr) {
      const s = [];
      if (df.boost_gevr) s.push({ y: df.boost_gevr, kleur: "#1f77b4", label: "gevraagd" });
      const hk = res.log.herkomst;
      if (df.boost_werk) s.push({ y: df.boost_werk, kleur: "#d62728", label: "werkelijk" + (res.log.boostVoorIc ? " (vóór IC)" : hk.boost_werk[0].toLowerCase().includes("manifold") ? " (na IC)" : "") });
      if (df.boost_voor_ic && hk.boost_voor_ic[0] !== (hk.boost_werk || [])[0]) s.push({ y: df.boost_voor_ic, kleur: "#ff7f0e", label: "vóór IC" });
      if (df.luchtmassa) s.push({ y: df.luchtmassa, kleur: "#2ca02c", label: "luchtmassa g/s", as: "r", breedte: 1 });
      grafiek(container, { titel: "Turbodruk" + (df.boost_gevr ? "" : " – GEVRAAGDE turbodruk zit niet in deze log"), x: t, series: s, ylabel: "mbar abs.", y2label: df.luchtmassa ? "g/s" : "", gebeurtenissen: ev });
    }
    if (df.rpm) {
      const s = [{ y: df.rpm, kleur: "#333", label: "toerental" }];
      if (df.pedaal) s.push({ y: df.pedaal, kleur: "#ff7f0e", label: "gaspedaal %", as: "r", breedte: 1 });
      grafiek(container, { titel: "Toerental en gaspedaal (stippellijn = ingreep of terugval)", x: t, series: s, ylabel: "tpm", y2label: df.pedaal ? "%" : "", gebeurtenissen: ev, hoogte: 220 });
    }
    if (df.snelheid) grafiek(container, { titel: "Snelheid", x: t, series: [{ y: df.snelheid, kleur: "#555", label: "km/h" }], ylabel: "km/h", gebeurtenissen: ev, hoogte: 160 });
  }

  function spreiding(container, resultaten) {
    const kleuren = ["#d62728", "#2ca02c", "#1f77b4", "#9467bd"], s = [];
    resultaten.forEach((r, i) => {
      const df = r.log.df; if (!df.rail_werk || !df.rail_gevr) return;
      s.push({ x: df.rail_gevr, y: df.rail_werk.map((v, k) => v - df.rail_gevr[k]), kleur: kleuren[i % 4], label: r.log.bron.slice(0, 30) });
    });
    if (!s.length) return;
    const d = resultaten[0].inst.rail_drempel_bar;
    grafiek(container, { titel: "Afwijking raildruk per drukniveau (x = gevraagd bar, y = werkelijk − gevraagd; binnen stippellijnen = normaal)", series: s, scatter: true, ylabel: "bar", hlijnen: [d, -d], hoogte: 280 });
  }

  // ------------------------------------------------------------ html-blokken
  function conclusieBlok(res) {
    const ok = res.conclusie[0].startsWith("Geen afwijkingen");
    return `<div class="conclusie${ok ? " ok" : ""}"><ul>${res.conclusie.map((c) => `<li>${esc(c)}</li>`).join("")}</ul></div>`;
  }
  function tabelGebeurtenissen(ev) {
    if (!ev.length) return "<p>Geen gebeurtenissen.</p>";
    return `<div class="scroll"><table><tr><th>Regel</th><th>Wat</th><th>Tijd (s)</th><th>Duur (s)</th><th>Details</th><th>Richting</th></tr>${ev.map((e) => {
      let det = Object.entries(e.details).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => `${esc(k)}: ${esc(typeof v === "number" ? +v.toFixed(1) : v)}`).join("<br>");
      if (e.gekoppeld.length) det += `<br><b>gekoppeld aan:</b> ${esc(e.gekoppeld.join(", "))}`;
      return `<tr><td><b>${esc(e.regel)}</b></td><td>${esc(e.titel)}</td><td>${e.t_start.toFixed(1)}</td><td>${(e.t_eind - e.t_start).toFixed(1)}</td><td>${det}</td><td>${esc(e.richting)}</td></tr>`;
    }).join("")}</table></div>`;
  }
  function tabelSamenvatting(resultaten) {
    const fmt = (v) => {
      if (v === null || v === undefined) return "–";
      if (Array.isArray(v)) return v.map((x) => (x === null ? "–" : x)).join(" / ");
      if (typeof v === "object") return Object.entries(v).sort().map(([k, n]) => `${k}: ${n}`).join(", ") || "geen";
      return v;
    };
    const sleutels = Object.keys(resultaten[0].samenvatting);
    return `<div class="scroll"><table><tr><th>Grootheid</th>${resultaten.map((r) => `<th>${esc(r.log.bron)}</th>`).join("")}</tr>${sleutels.map((s) =>
      `<tr><td>${esc(s.replace(/_/g, " "))}</td>${resultaten.map((r) => `<td>${esc(fmt(r.samenvatting[s]))}</td>`).join("")}</tr>`).join("")}</table></div>`;
  }
  function tabelSignalen(log) {
    return `<div class="scroll"><table><tr><th>Signaal</th><th>Kolom in log</th><th>Eenheid</th></tr>${Object.entries(T5.SIGNALEN).map(([can, [oms]]) =>
      log.herkomst[can] ? `<tr><td>${oms}</td><td>${esc(log.herkomst[can][0])}</td><td>${esc(log.herkomst[can][1])}</td></tr>`
        : `<tr><td>${oms}</td><td colspan="2" style="color:#999">niet gelogd</td></tr>`).join("")}</table></div>`;
  }
  const badges = (tel) => Object.keys(tel || {}).length
    ? Object.entries(tel).sort().map(([k, n]) => `<span class="badge ${k}">${k}: ${n}</span>`).join("")
    : `<span class="badge" style="background:#dff5e1">geen afwijkingen</span>`;

  // ------------------------------------------------------------- schermen
  async function startScherm() {
    const logs = (await alleLogs()).sort((a, b) => b.id.localeCompare(a.id));
    $app.innerHTML = `
<div class="kaart"><a class="knop groot" href="#/live">▶ Start diagnose met de dongle</a>
<p class="sub">Verbindt met de ELM327 (Bluetooth LE), leest foutcodes, meet en waarschuwt bij overdruk. Daarna volgt het rapport.</p></div>
<div class="kaart">
  <h2>Log toevoegen</h2>
  <p class="rij"><label class="knop" for="bestand">CSV kiezen…</label><input id="bestand" type="file" accept=".csv,text/csv,text/plain,text/comma-separated-values" multiple hidden></p>
  <p><input id="notitie" type="text" placeholder="Notitie (bv. vóór nieuwe doseerklep, warm, 3e versnelling)" style="width:100%"></p>
  <p class="sub">Car Scanner: log de rit → exporteer als CSV → bewaar in Bestanden → kies hier. Alles blijft op deze iPad.</p>
  <div id="melding"></div>
</div>
<div class="kaart">
  <h2>Opgeslagen logs</h2>
  <div id="lijst">${logs.length ? "" : "<p>Nog geen logs. Voeg er een toe of bekijk de demo.</p>"}</div>
  ${logs.length > 1 ? `<p><button class="knop" id="vergelijk">Vergelijk aangevinkte logs</button></p>` : ""}
</div>
<p class="rij"><a class="knop grijs klein" href="#/demo">Demo: rit met de fout</a> <a class="knop grijs klein" href="#/hulp">Wat loggen?</a></p>`;
    const lijst = document.getElementById("lijst");
    for (const l of logs) {
      const d = document.createElement("div"); d.className = "log";
      d.innerHTML = `<input type="checkbox" value="${esc(l.id)}"><div class="info"><a class="naam" href="#/rapport/${encodeURIComponent(l.id)}">${esc(l.naam)}</a>
        <div class="sub">${esc(l.toegevoegd)}${l.notitie ? " · " + esc(l.notitie) : ""}</div><div>${badges(l.tel)}</div></div>`;
      lijst.appendChild(d);
    }
    document.getElementById("bestand").addEventListener("change", async (e) => {
      const m = document.getElementById("melding"), notitie = document.getElementById("notitie").value.slice(0, 300);
      let laatste = null; m.innerHTML = "<p>Analyseren…</p>";
      for (const f of e.target.files) {
        const tekst = await f.text();
        try {
          const res = T5.analyseer(T5.leesLog(tekst, f.name));
          const nu = new Date();
          const id = nu.toISOString().replace(/[-:T.Z]/g, "").slice(0, 14) + "-" + Math.random().toString(16).slice(2, 8);
          await bewaar({ id, naam: f.name, notitie, toegevoegd: nuTekst(nu), tekst, tel: res.samenvatting.aantal_per_regel });
          laatste = id;
        } catch (fout) {
          m.innerHTML = `<div class="fout"><b>${esc(f.name)}:</b> ${esc(fout.message)}</div><p>Eerste regels:</p><pre>${esc(tekst.split(/\r?\n/).slice(0, 20).join("\n"))}</pre>`;
          return;
        }
      }
      if (laatste) location.hash = `#/rapport/${laatste}`;
    });
    const vk = document.getElementById("vergelijk");
    if (vk) vk.addEventListener("click", () => {
      const ids = [...document.querySelectorAll(".log input:checked")].map((c) => c.value);
      if (ids.length < 2) { alert("Vink minstens twee logs aan."); return; }
      location.hash = "#/vergelijk/" + ids.slice(0, 4).map(encodeURIComponent).join(",");
    });
  }

  function instUitHash() {
    const q = new URLSearchParams((location.hash.split("?")[1]) || "");
    return T5.instellingen(+q.get("rail") || 0, +q.get("boost") || 0);
  }
  function drempelForm(inst) {
    return `<form id="drempels" class="rij sub">Drempels: raildruk <input type="number" name="rail" value="${inst.rail_drempel_bar}" style="width:5.5em"> bar · turbodruk
      <input type="number" name="boost" value="${inst.boost_drempel_mbar}" style="width:5.5em"> mbar <button class="knop grijs klein">Opnieuw</button></form>`;
  }
  function koppelDrempels() {
    const f = document.getElementById("drempels"); if (!f) return;
    f.addEventListener("submit", (e) => { e.preventDefault(); const basis = location.hash.split("?")[0]; location.hash = `${basis}?rail=${f.rail.value}&boost=${f.boost.value}`; });
  }

  function toonRapport(res, log) {
    const inst = res.inst;
    const w = (log && log.notitie ? [`Notitie: ${log.notitie}`] : []).concat(res.waarschuwingen);
    $app.innerHTML = `<nav class="terug"><a href="#/">← Alle logs</a></nav>
<div class="kaart"><h2>${esc(res.log.bron)}</h2>
<div class="sub">duur ${res.samenvatting.duur_s} s${log ? " · toegevoegd " + esc(log.toegevoegd) : ""}</div>${drempelForm(inst)}</div>
<div class="kaart"><h2>Conclusie</h2>${conclusieBlok(res)}</div>
<div class="kaart"><h2>Gebeurtenissen</h2>${tabelGebeurtenissen(res.gebeurtenissen)}</div>
<div class="kaart" id="graf"><h2>Grafieken</h2><p class="sub">Tik of sleep op een grafiek om de waarden af te lezen.</p></div>
<div class="kaart"><h2>Samenvatting</h2>${tabelSamenvatting([res])}</div>
<div class="kaart"><h2>Herkende signalen</h2>${tabelSignalen(res.log)}</div>
${w.length ? `<div class="kaart"><h2>Opmerkingen</h2><ul>${w.map((x) => `<li class="waarsch">${esc(x)}</li>`).join("")}</ul></div>` : ""}
<p class="sub">Drempels: raildruk ±${inst.rail_drempel_bar} bar gedurende ≥${inst.rail_min_s} s · turbodruk ±${inst.boost_drempel_mbar} mbar gedurende ≥${inst.boost_min_s} s · motor warm ≥${inst.warm_c} °C. Dit is een hulpmiddel, geen zekere diagnose.</p>
${log ? `<p class="rij"><button class="knop grijs klein" id="deel">CSV delen/bewaren</button> <button class="knop rood klein" id="wis">Log verwijderen</button></p>` : ""}`;
    const g = document.getElementById("graf"); grafieken(g, res); spreiding(g, [res]);
    koppelDrempels();
    if (log) {
      document.getElementById("wis").addEventListener("click", async () => {
        if (!confirm(`Log "${log.naam}" verwijderen van deze iPad?`)) return;
        await wis(log.id); location.hash = "#/";
      });
      document.getElementById("deel").addEventListener("click", async () => {
        const f = new File([log.tekst], log.naam, { type: "text/csv" });
        if (navigator.canShare && navigator.canShare({ files: [f] })) { try { await navigator.share({ files: [f] }); } catch (_) { /* geannuleerd */ } }
        else { const a = document.createElement("a"); a.href = URL.createObjectURL(f); a.download = log.naam; a.click(); }
      });
    }
    window.scrollTo(0, 0);
  }

  async function rapportScherm(id) {
    const log = await haalLog(id);
    if (!log) { $app.innerHTML = `<nav class="terug"><a href="#/">← Alle logs</a></nav><div class="fout">Log niet gevonden.</div>`; return; }
    const inst = instUitHash();
    try { toonRapport(T5.analyseer(T5.leesLog(log.tekst, log.naam, inst), inst), log); }
    catch (e) { $app.innerHTML = `<nav class="terug"><a href="#/">← Alle logs</a></nav><div class="fout">${esc(e.message)}</div>`; }
  }

  async function vergelijkScherm(ids) {
    const inst = instUitHash();
    const logs = (await Promise.all(ids.map(haalLog))).filter(Boolean).sort((a, b) => a.id.localeCompare(b.id));
    if (logs.length < 2) { location.hash = "#/"; return; }
    const res = logs.map((l) => T5.analyseer(T5.leesLog(l.tekst, l.naam, inst), inst));
    $app.innerHTML = `<nav class="terug"><a href="#/">← Alle logs</a></nav>
<div class="kaart"><h2>Vergelijking</h2>${drempelForm(inst)}${tabelSamenvatting(res)}</div>
<div class="kaart" id="spr"></div><div id="delen"></div>`;
    spreiding(document.getElementById("spr"), res);
    const delen = document.getElementById("delen");
    res.forEach((r, i) => {
      const k = document.createElement("div"); k.className = "kaart";
      k.innerHTML = `<h2>${esc(r.log.bron)}</h2><div class="sub">${esc(logs[i].toegevoegd)}${logs[i].notitie ? " · " + esc(logs[i].notitie) : ""}</div>${conclusieBlok(r)}`;
      delen.appendChild(k); grafieken(k, r, true);
      const d = document.createElement("details"); d.innerHTML = `<summary>Gebeurtenissen</summary>${tabelGebeurtenissen(r.gebeurtenissen)}`; k.appendChild(d);
    });
    koppelDrempels(); window.scrollTo(0, 0);
  }

  function hulpScherm() {
    $app.innerHTML = `<nav class="terug"><a href="#/">← Alle logs</a></nav><div class="kaart"><h2>Wat loggen in Car Scanner?</h2>
<p>Maximaal ±6 waarden tegelijk, anders wordt het te traag.</p>
<h3>Rit 1 – brandstof (belangrijkst)</h3><ul><li>Engine RPM</li><li>Accelerator pedal position</li><li>Fuel pressure (high) actual</li><li>Fuel pressure (high) commanded</li><li>Fuel pressure regulator (%)</li><li>Vehicle speed</li></ul>
<h3>Rit 2 – luchtzijde</h3><ul><li>Engine RPM, Accelerator pedal position, Vehicle speed</li><li>Boost pressure commanded / actual</li><li>Air mass</li></ul>
<p>Koelvloeistoftemperatuur één keer meenemen, of noteren dat de motor warm was (≥ 80 °C).</p>
<h3>Testrit</h3><ol><li>Motor 15 min warm rijden.</li><li>Loggen starten.</li><li>DSG in Tiptronic, 3e versnelling.</li><li>2–3× vol optrekken van ±1.500 naar 4.000 tpm (waar veilig en legaal).</li><li>Paar minuten rustig rijden tussen 1.900 en 2.500 tpm.</li><li>Loggen stoppen, exporteren als CSV.</li></ol>
<p><b>Veiligheid:</b> niet naar de iPad kijken tijdens het rijden. Bij overdruk boven ±1.900 bar niet blijven testen.</p>
<p class="sub">De app kan niet zelf met de ELM-dongle praten (Safari ondersteunt geen Bluetooth). Daarom: loggen met Car Scanner, analyseren hier.</p></div>`;
  }


  // ------------------------------------------------------------ live (ELM)
  let live = null; // lopende sessie
  function piep(hoog = false) {
    try {
      const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return;
      live && (live.ac = live.ac || new AC()); const ac = live ? live.ac : new AC();
      const o = ac.createOscillator(), g = ac.createGain(); o.frequency.value = hoog ? 1400 : 880;
      o.connect(g); g.connect(ac.destination); g.gain.setValueAtTime(0.25, ac.currentTime);
      g.gain.exponentialRampToValueAtTime(0.001, ac.currentTime + 0.35); o.start(); o.stop(ac.currentTime + 0.36);
    } catch (_) { /* geen geluid */ }
  }
  const TEGELS = [
    ["rpm", "Toerental", "tpm", 0], ["rail_w", "Raildruk werkelijk", "bar", 0], ["rail_g", "Raildruk gevraagd", "bar", 0],
    ["rail_d", "Verschil", "bar", 0], ["boost_w", "Turbodruk", "mbar", 0], ["boost_g", "Turbo gevraagd", "mbar", 0],
    ["ped", "Gaspedaal", "%", 0], ["v", "Snelheid", "km/h", 0], ["kv", "Koelvloeistof", "°C", 0],
  ];
  function sleutel(naam) {
    const n = naam.toLowerCase();
    if (n.includes("rpm")) return "rpm"; if (n.includes("speed")) return "v"; if (n.includes("coolant")) return "kv";
    if (n.includes("pedal")) return "ped"; if (n.includes("commanded") && n.includes("rail")) return "rail_g";
    if (n.includes("rail")) return "rail_w"; if (n.includes("boost") && n.includes("commanded")) return "boost_g";
    if (n.includes("boost") || n.includes("manifold")) return "boost_w"; return null;
  }
  const naarEenheid = (k, w, e) => (k.startsWith("rail") ? (e === "kPa" ? w / 100 : w) : k.startsWith("boost") ? (e === "kPa" ? w * 10 : w) : w);

  async function liveScherm(opts = {}) {
    const ble = ELM.BleTransport.ondersteund();
    const auto = localStorage.getItem("t5diag.auto") !== "0";
    $app.innerHTML = `<nav class="terug"><a href="#/" id="weg">← Alle logs</a></nav>
<div class="kaart" id="verbind">
  <h2>Live diagnose met de dongle</h2>
  <details><summary><b>Wifi-dongle?</b> Gebruik het script t5live.py (een browser kan geen wifi-dongle aanspreken)</summary>
  <ol class="sub"><li><b>iPad:</b> app <b>a-Shell</b> (gratis). Thuis één keer: <code>curl -L -O https://smatterne-sketch.github.io/t5diag-app/t5live.py</code></li>
  <li><b>Android:</b> app <b>Pydroid 3</b> (gratis): download <a href="t5live.py" download>t5live.py</a> en open het in Pydroid.</li>
  <li>In de auto: wifi van het toestel → netwerk van de dongle, contact aan, motor starten.</li>
  <li>a-Shell: <code>python3 t5live.py</code> · Pydroid: ▶. Enter = brandstof, 2 = luchtzijde, 3 = demo.</li>
  <li>Stoppen: <b>Enter</b> of motor uit. De CSV staat in Bestanden → a-Shell (iPad) of Downloads (Android). Laad hem hier via <i>Log toevoegen</i>.</li></ol></details>
  ${ble ? "" : `<div class="fout">Deze browser kan geen Bluetooth gebruiken. Voor een Bluetooth LE-dongle: op de iPad de gratis app <b>Bluefy</b>, op Android <b>Chrome</b>. Je kunt hieronder wel de demo-dongle proberen.</div>`}
  <p class="rij"><label><input type="radio" name="set" value="brandstof" checked> Brandstof (raildruk)</label>
  <label><input type="radio" name="set" value="lucht"> Luchtzijde (turbodruk)</label></p>
  <p class="rij">${ble ? `<button class="knop" id="bleKnop">Verbinden met dongle</button>` : ""}
  <button class="knop grijs" id="simKnop">Demo-dongle (zonder auto)</button></p>
  ${ble ? `<p><label class="sub"><input type="checkbox" id="auto" ${auto ? "checked" : ""}> Bij het openen van de app meteen verbinden met deze dongle</label></p>` : ""}
  <p class="sub">Contact aan, liefst motor draaiend. De app leest alleen: meetwaarden en foutcodes. Er wordt niets gewist of gewijzigd.</p>
</div>
<div class="kaart" id="status" hidden><h2>Status</h2><ul id="statuslijst" class="sub"></ul></div>
<div class="kaart" id="fc" hidden></div>
<div id="alarm" hidden></div>
<div class="kaart" id="metingen" hidden>
  <div class="tegels">${TEGELS.map(([k, t, e]) => `<div class="tegel" id="tg-${k}"><div class="w">–</div><div class="l">${t} <span>${e}</span></div></div>`).join("")}</div>
  <p class="sub" id="teller"></p>
  <p class="rij"><button class="knop rood" id="stopKnop">Stop en analyseer</button></p>
  <p class="sub">Stopt ook vanzelf als de motor 15 s uit staat of de verbinding wegvalt. Kijk niet naar het scherm tijdens het rijden: bij overdruk hoor je een piep.</p>
</div>`;
    const status = (m, fout = false) => { const ul = document.getElementById("statuslijst"); document.getElementById("status").hidden = false; const li = document.createElement("li"); li.textContent = m; if (fout) li.className = "waarsch"; ul.appendChild(li); };
    const set = () => document.querySelector("input[name=set]:checked").value;
    const ac = document.getElementById("auto"); if (ac) ac.addEventListener("change", () => localStorage.setItem("t5diag.auto", ac.checked ? "1" : "0"));

    async function start(tr, kiezen) {
      document.getElementById("verbind").hidden = true;
      if (live && live.sessie) live.sessie.stop();
      live = { tr, waarden: {}, overSinds: null, laatstePiep: 0, motorUitSinds: null };
      piep(); // geluid ontgrendelen (vereist een tik)
      try {
        if (kiezen) { status("Dongle kiezen…"); await tr.kies(); }
        status("Verbinden…"); const naam = await tr.open(); status(`Verbonden met ${naam}`);
        try { live.wakeLock = await navigator.wakeLock.request("screen"); } catch (_) { /* niet ondersteund */ }
        const sessie = new ELM.Sessie(tr, { log: (m) => status(m), opMeting: opMeting });
        live.sessie = sessie;
        tr.ontkoppeld = () => { status("Verbinding verbroken.", true); stopEnBewaar("verbinding verbroken"); };
        status("Motor zoeken (kan tot 15 s duren)…");
        const ok = await sessie.init();
        if (sessie.spanning) status(`Accuspanning ${sessie.spanning}`);
        const fc = await sessie.foutcodes(); toonFoutcodes(fc);
        const pids = sessie.pidsVoor(set());
        status(`Meten: ${pids.map((p) => ELM.PIDS[p][0] || (p === "6D" ? "raildruk gevraagd+werkelijk" : "turbodruk gevraagd+werkelijk")).join(", ")}`);
        if (set() === "brandstof" && !ok.has("6D")) status("De ECU geeft geen gevraagde raildruk (PID 6D). R1/R2 zijn dan niet mogelijk: log die waarden met Car Scanner.", true);
        const nu = new Date();
        live.id = nu.toISOString().replace(/[-:T.Z]/g, "").slice(0, 14) + "-live";
        live.log = { id: live.id, naam: `live_${set()}_${nuTekst(nu).replace(/[ :]/g, "-")}.csv`, notitie: `live via ${naam}` + (fc.opgeslagen.length || fc.hangend.length ? ` · foutcodes: ${fc.opgeslagen.concat(fc.hangend.filter((c) => !fc.opgeslagen.includes(c)).map((c) => c + " (hangend)")).join(", ")}` : ""), toegevoegd: nuTekst(nu), tekst: "", tel: {} };
        document.getElementById("metingen").hidden = false;
        live.bewaarTimer = setInterval(() => { live.log.tekst = sessie.csv(); bewaar(live.log).catch(() => {}); }, 15000);
        live.start = performance.now();
        await sessie.meet(pids);
      } catch (e) {
        status(e.message || String(e), true);
        document.getElementById("verbind").hidden = false;
        tr.sluit();
      }
    }
    function toonFoutcodes(fc) {
      const k = document.getElementById("fc"); k.hidden = false;
      const rij = (c, s) => `<li><b>${esc(c)}</b> ${esc(ELM.DTC_TEKST[c] || "")} <span class="sub">${s}</span></li>`;
      const alle = fc.opgeslagen.map((c) => rij(c, "opgeslagen")).concat(fc.hangend.filter((c) => !fc.opgeslagen.includes(c)).map((c) => rij(c, "hangend")));
      k.innerHTML = `<h2>Foutcodes motor</h2>${alle.length ? `<ul>${alle.join("")}</ul>` : "<p>Geen foutcodes.</p>"}<p class="sub">Alleen gelezen, niet gewist.</p>`;
    }
    function opMeting(naam, w, e, ts) {
      const k = sleutel(naam); if (!k || !live) return;
      const v = live.waarden; v[k] = naarEenheid(k, w, e);
      if (k === "rail_w" || k === "rail_g") v.rail_d = (v.rail_w !== undefined && v.rail_g !== undefined) ? v.rail_w - v.rail_g : undefined;
      for (const kk of [k, "rail_d"]) { const el = document.getElementById("tg-" + kk); if (el && v[kk] !== undefined) el.querySelector(".w").textContent = Math.abs(v[kk]) >= 100 ? v[kk].toFixed(0) : v[kk].toFixed(1); }
      // live waarschuwing R1 (overdruk ≥ 0,5 s) en > 1.900 bar
      const al = document.getElementById("alarm"), d = v.rail_d;
      if (d !== undefined && d > T5.STD.rail_drempel_bar) {
        live.overSinds = live.overSinds === null ? ts : live.overSinds;
        if (ts - live.overSinds >= T5.STD.rail_min_s) {
          const kritiek = v.rail_w > 1900;
          al.hidden = false; al.className = "alarm" + (kritiek ? " kritiek" : "");
          al.textContent = kritiek ? `Raildruk ${v.rail_w.toFixed(0)} bar – gas los, stop met testen` : `Overdruk: +${d.toFixed(0)} bar boven gevraagd`;
          document.getElementById("tg-rail_d").classList.add("rood");
          if (ts - live.laatstePiep > 2) { piep(kritiek); live.laatstePiep = ts; }
        }
      } else if (k.startsWith("rail")) { live.overSinds = null; document.getElementById("tg-rail_d")?.classList.remove("rood"); if (al && ts - live.laatstePiep > 3) al.hidden = true; }
      // motor uit → stoppen
      if (k === "rpm") {
        if (w < 100) { live.motorUitSinds = live.motorUitSinds ?? ts; if (ts - live.motorUitSinds > 15) stopEnBewaar("motor uit"); }
        else live.motorUitSinds = null;
      }
      const t = document.getElementById("teller"); if (t) t.textContent = `${ts.toFixed(0)} s · ${live.sessie.rijen.length - 1} metingen`;
    }
    async function stopEnBewaar(reden) {
      if (!live || !live.sessie || live.gestopt) return; live.gestopt = true;
      live.sessie.stop(); clearInterval(live.bewaarTimer); try { live.wakeLock && live.wakeLock.release(); } catch (_) { /* */ }
      live.tr.sluit();
      if (!live.log || live.sessie.rijen.length < 20) { status(`Gestopt (${reden}). Te weinig metingen om te bewaren.`, true); document.getElementById("verbind").hidden = false; return; }
      live.log.tekst = live.sessie.csv();
      try { const res = T5.analyseer(T5.leesLog(live.log.tekst, live.log.naam)); live.log.tel = res.samenvatting.aantal_per_regel; } catch (_) { /* toch bewaren */ }
      await bewaar(live.log); const id = live.id; live = null;
      location.hash = `#/rapport/${encodeURIComponent(id)}`;
    }
    document.getElementById("simKnop").addEventListener("click", () => start(new ELM.SimTransport(), false));
    const bk = document.getElementById("bleKnop"); if (bk) bk.addEventListener("click", () => start(new ELM.BleTransport(), true));
    document.getElementById("stopKnop").addEventListener("click", () => stopEnBewaar("gestopt"));
    document.getElementById("weg").addEventListener("click", () => { if (live && live.sessie && !live.gestopt) stopEnBewaar("weg"); });
    if (opts.auto && ble && auto) {
      const tr = new ELM.BleTransport();
      try { if (await tr.eerder()) { status("Eerder gekoppelde dongle gevonden, verbinden…"); start(tr, false); } } catch (_) { /* tik nodig */ }
    }
  }

  // ---------------------------------------------------------------- router
  async function route() {
    const h = location.hash.split("?")[0];
    try {
      if (h.startsWith("#/rapport/")) await rapportScherm(decodeURIComponent(h.slice(10)));
      else if (h.startsWith("#/vergelijk/")) await vergelijkScherm(h.slice(12).split(",").map(decodeURIComponent));
      else if (h === "#/demo") { const inst = instUitHash(); toonRapport(T5.analyseer(T5.leesLog(T5.demoRit(true, 1), "demo_voor_herstelling.csv", inst), inst), null); }
      else if (h === "#/hulp") hulpScherm();
      else if (h === "#/live") await liveScherm({ auto: location.hash.includes("auto=1") });
      else await startScherm();
    } catch (e) {
      $app.innerHTML = `<nav class="terug"><a href="#/">← Alle logs</a></nav><div class="fout">Er ging iets mis: ${esc(e.message)}</div>`;
    }
  }
  window.addEventListener("hashchange", route);
  if ((!location.hash || location.hash === "#/") && ELM.BleTransport.ondersteund() && localStorage.getItem("t5diag.ble") &&
      localStorage.getItem("t5diag.auto") !== "0" && navigator.bluetooth.getDevices) location.hash = "#/live?auto=1";
  else route();

  if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});
})();
