/* t5core.js – analyse-kern van t5diag, omgezet uit t5diag.py (versie 0.2).
 * Draait volledig in de browser (iPad) of in Node (tests). Geen netwerk.
 * Het programma LEEST alleen. Het schrijft niets naar de ECU.
 */
(function (root) {
  "use strict";
  const VERSIE = "0.4-ipad";

  const STD = {
    rail_drempel_bar: 100, rail_min_s: 0.5, boost_drempel_mbar: 200, boost_min_s: 1.5,
    warm_c: 70, stap_s: 0.1, max_gat_s: 1.5,
  };

  const SIGNALEN = {
    rpm: ["Toerental", "rpm"], pedaal: ["Gaspedaal", "%"], koelvl: ["Koelvloeistoftemperatuur", "°C"],
    brandstof_temp: ["Brandstoftemperatuur", "°C"], rail_werk: ["Raildruk werkelijk", "bar"],
    rail_gevr: ["Raildruk gevraagd", "bar"], rail_regel: ["Drukregeling (duty)", "%"],
    doseerklep: ["Doseerklep N290 (pomp)", "%"],
    boost_werk: ["Turbodruk werkelijk", "mbar"], boost_gevr: ["Turbodruk gevraagd", "mbar"],
    boost_voor_ic: ["Turbodruk vóór intercooler", "mbar"],
    luchtmassa: ["Luchtmassa", "g/s"], snelheid: ["Voertuigsnelheid", "km/h"],
  };

  const GEVRAAGD_WOORDEN = ["commanded", "specified", "setpoint", "set point", "desired",
    "target", "gevraagd", "soll", "nominal", "requested"];

  class LeesFout extends Error {}

  // ------------------------------------------------------------------ hulpjes
  const isNaN_ = (x) => x === null || x === undefined || Number.isNaN(x);
  const alleNaN = (a) => { for (const x of a) if (!Number.isNaN(x)) return false; return true; };
  function nanMax(a) { let m = -Infinity, ok = false; for (const x of a) if (!Number.isNaN(x)) { ok = true; if (x > m) m = x; } return ok ? m : NaN; }
  function nanMin(a) { let m = Infinity, ok = false; for (const x of a) if (!Number.isNaN(x)) { ok = true; if (x < m) m = x; } return ok ? m : NaN; }
  function nanMean(a) { let s = 0, n = 0; for (const x of a) if (!Number.isNaN(x)) { s += x; n++; } return n ? s / n : NaN; }
  function nanStd(a) { const m = nanMean(a); if (Number.isNaN(m)) return NaN; let s = 0, n = 0; for (const x of a) if (!Number.isNaN(x)) { s += (x - m) ** 2; n++; } return Math.sqrt(s / n); }
  function nanArgMax(a) { let m = -Infinity, k = -1; a.forEach((x, i) => { if (!Number.isNaN(x) && x > m) { m = x; k = i; } }); return k < 0 ? 0 : k; }
  function nanArgMin(a) { let m = Infinity, k = -1; a.forEach((x, i) => { if (!Number.isNaN(x) && x < m) { m = x; k = i; } }); return k < 0 ? 0 : k; }
  function nanPercentile(a, p) {
    const v = a.filter((x) => !Number.isNaN(x)).sort((x, y) => x - y);
    if (!v.length) return NaN;
    const r = (p / 100) * (v.length - 1), lo = Math.floor(r), hi = Math.ceil(r);
    return v[lo] + (v[hi] - v[lo]) * (r - lo);
  }
  const rnd = (x, d = 0) => { const f = 10 ** d; return Math.round(x * f) / f; };
  const sub = (a, b) => a.map((x, i) => x - b[i]);
  function verandering(x, st) {
    const d = new Array(x.length).fill(NaN);
    for (let i = st; i < x.length; i++) d[i] = x[i] - x[i - st];
    return d;
  }
  function reeksen(mask, t, minS) {
    const uit = []; let i = 0; const n = mask.length;
    while (i < n) {
      if (mask[i]) { let j = i; while (j + 1 < n && mask[j + 1]) j++; if (t[j] - t[i] >= minS - 1e-9) uit.push([i, j]); i = j + 1; }
      else i++;
    }
    return uit;
  }

  // ------------------------------------------------------- inlezen + herkennen
  function eenheidNorm(u) {
    if (u === null || u === undefined) return "";
    u = String(u).trim().replace(/[°º]/g, "");
    const low = u.toLowerCase().replace(/ /g, "");
    const tabel = {
      hpa: "hPa", kpa: "kPa", pa: "Pa", mpa: "MPa", bar: "bar", mbar: "mbar", psi: "psi",
      kilopascal: "kPa", hectopascal: "hPa", rpm: "rpm", "1/min": "rpm", revolutions_per_minute: "rpm",
      "tr/min": "rpm", "%": "%", percent: "%", c: "C", degc: "C", degree_celsius: "C", celsius: "C",
      "g/s": "g/s", "g/sec": "g/s", gps: "g/s", grams_per_second: "g/s", "gram/second": "g/s",
      "kg/h": "kg/h", "km/h": "km/h", kmh: "km/h", kph: "km/h", kilometer_per_hour: "km/h",
      "kilometer/hour": "km/h", mph: "mph", "mg/str": "mg/stroke", "mg/stroke": "mg/stroke",
    };
    return tabel[low] !== undefined ? tabel[low] : u;
  }
  const PA = { Pa: 1, hPa: 100, mbar: 100, kPa: 1000, bar: 1e5, MPa: 1e6, psi: 6894.757 };
  const DRUK = ["Pa", "hPa", "kPa", "MPa", "bar", "mbar", "psi"];

  // Druksensor vóór de intercooler (bv. Car Scanner '... air cooler inlet pressure, raw value')
  function isVoorIc(naam) {
    const n = naam.toLowerCase();
    return !n.includes("manifold") && ["cooler", "raw", "before", "upstream", "voor"].some((w) => n.includes(w));
  }

  function herken(naam, eenheid) {
    let n = naam.toLowerCase();
    if (n.trim() === "map") n = "intake manifold absolute pressure";
    const has = (w) => n.includes(w);
    const gevraagd = GEVRAAGD_WOORDEN.some(has);
    if (has("rpm") || has("engine speed") || has("toerental") || eenheid === "rpm") {
      if (has("idle") || has("stationair")) return [null, 0];
      return ["rpm", has("engine") ? 3 : 2];
    }
    if (has("pedal") || has("accelerator") || has("gaspedaal")) return ["pedaal", has("absolute") || has(" d") ? 3 : 2];
    if (has("coolant") || has("koelvloeistof")) return ["koelvl", 3];
    if ((has("fuel") && has("temp")) || has("brandstoftemp")) return ["brandstof_temp", 3];
    if (has("vehicle speed") || has("snelheid") || n.trim() === "speed" || eenheid === "km/h" || eenheid === "mph")
      return ["snelheid", has("vehicle") || has("snelheid") ? 3 : 2];
    if (has("air mass") || has("mass air") || has("maf") || has("luchtmassa")) {
      if (gevraagd) return [null, 0];
      return ["luchtmassa", has("meter") || has("maf") ? 3 : 2];
    }
    if (has("metering") || has("doseer") || has("n290")) return gevraagd ? [null, 0] : ["doseerklep", has("alt") ? 2 : 3];
    const isBrandstof = (has("fuel") || has("rail") || has("brandstof")) &&
      (has("press") || has("druk") || has("regulator") || has("regel"));
    if (isBrandstof) {
      if (has("low") || has("laag")) return [null, 0];
      if (eenheid === "%" || (has("regulator") && !["Pa", "bar", "psi"].some((p) => eenheid.includes(p))))
        return ["rail_regel", has("regulator") ? 3 : 2];
      if (gevraagd) return ["rail_gevr", has("high") || has("rail") ? 3 : 2];
      return ["rail_werk", has("actual") || has("high") ? 3 : 2];
    }
    const isBoost = has("boost") || has("charge pressure") || has("laaddruk") || has("turbodruk") ||
      has("manifold") || has("intake pressure");
    if (isBoost && (has("temp") || (eenheid && !DRUK.includes(eenheid)))) return [null, 0];
    if (isBoost) {
      if (gevraagd) return ["boost_gevr", 3];
      if (has("manifold") && !isVoorIc(n)) return ["boost_werk", 4]; // na intercooler: voorkeur
      return ["boost_werk", has("actual") || has("werkelijk") ? 3 : (has("boost") ? 2 : 1)];
    }
    return [null, 0];
  }

  function parseCsv(tekst, sep) {
    const rijen = []; let rij = [], veld = "", inQ = false, i = 0;
    const n = tekst.length;
    while (i < n) {
      const c = tekst[i];
      if (inQ) {
        if (c === '"') { if (tekst[i + 1] === '"') { veld += '"'; i++; } else inQ = false; }
        else veld += c;
      } else if (c === '"') inQ = true;
      else if (c === sep) { rij.push(veld); veld = ""; }
      else if (c === "\n" || c === "\r") {
        if (c === "\r" && tekst[i + 1] === "\n") i++;
        rij.push(veld); veld = "";
        if (rij.length > 1 || rij[0] !== "") rijen.push(rij);
        rij = [];
      } else veld += c;
      i++;
    }
    if (veld !== "" || rij.length) { rij.push(veld); rijen.push(rij); }
    return rijen;
  }

  function leesTabel(tekst) {
    tekst = tekst.replace(/^﻿/, "");
    const regels = tekst.split(/\r?\n/);
    let start = 0;
    for (let i = 0; i < Math.min(15, regels.length); i++) {
      const rl = regels[i].toLowerCase();
      if ((rl.includes("pid") && rl.includes("value")) || rl.includes("time") || rl.includes("second") || rl.includes("tijd")) { start = i; break; }
    }
    const data = regels.slice(start).join("\n");
    const eerste = regels[start] || "";
    const sep = (eerste.split(";").length - 1) >= (eerste.split(",").length - 1) ? ";" : ",";
    const rijen = parseCsv(data, sep);
    if (rijen.length < 2 || rijen[0].length < 2) throw new LeesFout("Het bestand bevat geen tabel met minstens twee kolommen.");
    const kolommen = rijen[0].map((c) => String(c).trim().replace(/^"|"$/g, ""));
    const cols = {};
    kolommen.forEach((k, j) => { cols[k] = rijen.slice(1).map((r) => r[j]); });
    return { kolommen, cols };
  }

  function getal(s) {
    if (s === undefined || s === null) return NaN;
    const str = String(s).trim();
    if (str === "") return NaN;
    const direct = Number(str.replace(",", "."));
    if (Number.isFinite(direct)) return direct;
    const m = str.replace(/,/g, ".").match(/-?\d+(?:\.\d+)?/);
    return m ? parseFloat(m[0]) : NaN;
  }

  function tijd(waarden) {
    const num = waarden.map(getal);
    const ok = num.filter((x) => !Number.isNaN(x)).length;
    if (ok > 0.9 * num.length) return num;
    const d = waarden.map((s) => { const v = Date.parse(s); return Number.isNaN(v) ? NaN : v / 1000; });
    const m = nanMin(d);
    return d.map((x) => x - m);
  }

  function leesLog(tekst, naam = "log.csv", inst = STD) {
    const { kolommen, cols } = leesTabel(tekst);
    const kol = {}; kolommen.forEach((c) => { kol[c.toLowerCase()] = c; });
    const reeks = {}, scores = {}, meldingen = [];

    function voegToe(nm, eh, t, v) {
      eh = eenheidNorm(eh);
      const [can, score] = herken(nm, eh);
      if (!can) return;
      if (can === "boost_werk" && isVoorIc(nm) && !reeks.boost_voor_ic)
        reeks.boost_voor_ic = { t, v, naam: nm, eenheid: eh }; // ook apart bewaren (grafiek)
      if (can in scores && scores[can] >= score) {
        meldingen.push(`Kolom '${nm}' genegeerd (al '${reeks[can].naam}' gebruikt voor ${SIGNALEN[can][0]}).`);
        return;
      }
      scores[can] = score;
      reeks[can] = { t, v, naam: nm, eenheid: eh };
    }

    if (kol.pid && kol.value) { // lang formaat (Car Scanner)
      const tkol = kol.seconds || kol.time || kol.tijd || kolommen[0];
      const ukol = kol.units || kol.unit;
      const T = tijd(cols[tkol]), V = cols[kol.value].map(getal), P = cols[kol.pid], U = ukol ? cols[ukol] : null;
      const groepen = new Map();
      P.forEach((p, i) => {
        const key = String(p);
        if (!groepen.has(key)) groepen.set(key, { t: [], v: [], eh: null });
        const g = groepen.get(key);
        if (U && g.eh === null && U[i] !== undefined && String(U[i]).trim() !== "") g.eh = U[i];
        if (!Number.isNaN(T[i]) && !Number.isNaN(V[i])) { g.t.push(T[i]); g.v.push(V[i]); }
      });
      for (const [p, g] of groepen) if (g.t.length) voegToe(p, g.eh || "", g.t, g.v);
    } else { // breed formaat
      const tkol = kolommen.find((c) => /time|second|tijd|timestamp/i.test(c)) || kolommen[0];
      const T = tijd(cols[tkol]);
      for (const c of kolommen) {
        if (c === tkol) continue;
        const m = c.match(/^(.*?)[\s,]*[([]([^)\]]+)[)\]]\s*$/);
        const [nm, eh] = m ? [m[1], m[2]] : [c, ""];
        const V = cols[c].map(getal), t = [], v = [];
        V.forEach((x, i) => { if (!Number.isNaN(x) && !Number.isNaN(T[i])) { t.push(T[i]); v.push(x); } });
        if (t.length) voegToe(nm, eh, t, v);
      }
    }
    if (!Object.keys(reeks).length)
      throw new LeesFout(`Geen bruikbare signalen herkend in ${naam}. Controleer of het een CSV-export van Car Scanner of van t5diag is.`);

    const herkomst = {}, omgezet = {};
    for (const [can, r] of Object.entries(reeks)) {
      let v = r.v.slice(), eh = r.eenheid;
      if (["rail_werk", "rail_gevr", "boost_werk", "boost_gevr", "boost_voor_ic"].includes(can)) {
        if (!eh) { eh = "hPa"; meldingen.push(`Geen eenheid bij '${r.naam}': hPa aangenomen.`); }
        if (!(eh in PA)) { meldingen.push(`Onbekende drukeenheid '${eh}' bij '${r.naam}': signaal overgeslagen.`); continue; }
        v = v.map((x) => x * PA[eh]);
        v = can.startsWith("rail") ? v.map((x) => x / 1e5) : v.map((x) => x / 100);
      } else if (can === "luchtmassa" && eh === "kg/h") v = v.map((x) => x / 3.6);
      else if (can === "snelheid" && eh === "mph") v = v.map((x) => x * 1.609344);
      herkomst[can] = [r.naam, eh];
      omgezet[can] = { t: r.t, v };
    }
    if (!Object.keys(herkomst).length) throw new LeesFout(`Geen bruikbare signalen met een gekende eenheid in ${naam}.`);

    const stap = inst.stap_s, gat = inst.max_gat_s;
    let t0 = Infinity, t1 = -Infinity;
    for (const { t } of Object.values(omgezet)) { t0 = Math.min(t0, nanMin(t)); t1 = Math.max(t1, nanMax(t)); }
    if (!Number.isFinite(t0)) throw new LeesFout("Geen bruikbare tijdkolom gevonden.");
    if ((t1 - t0) / stap > 2e6) throw new LeesFout("De tijdkolom loopt over een onrealistisch lange periode. Is de juiste kolom gebruikt?");
    const n = Math.ceil((t1 + stap / 2 - t0) / stap);
    const raster = Array.from({ length: n }, (_, i) => t0 + i * stap);
    const df = { t: raster.map((x) => x - t0) };
    for (const [can, { t, v }] of Object.entries(omgezet)) {
      const o = t.map((_, i) => i).sort((a, b) => t[a] - t[b]);
      const ts = o.map((i) => t[i]), vs = o.map((i) => v[i]), m = ts.length;
      const w = new Array(n);
      let idx = 0;
      for (let k = 0; k < n; k++) {
        const x = raster[k];
        while (idx < m && ts[idx] < x) idx++;           // searchsorted (left)
        const li = Math.max(0, Math.min(idx - 1, m - 1)), ri = Math.min(idx, m - 1);
        if (x < ts[0] || x > ts[m - 1]) { w[k] = NaN; continue; }
        if (Math.min(Math.abs(x - ts[li]), Math.abs(ts[ri] - x)) > gat) { w[k] = NaN; continue; }
        if (ri === li || ts[ri] === ts[li]) w[k] = vs[ri];
        else w[k] = vs[li] + (vs[ri] - vs[li]) * (x - ts[li]) / (ts[ri] - ts[li]);
      }
      df[can] = w;
    }
    let boostVoorIc = false;
    if (herkomst.boost_werk) {
      const nb = herkomst.boost_werk[0].toLowerCase();
      boostVoorIc = isVoorIc(nb);
    }
    return { bron: naam, df, herkomst, meldingen, boostVoorIc };
  }

  // --------------------------------------------------------- analyse + regels
  function instellingen(rail, boost) {
    const i = { ...STD };
    if (rail > 0) i.rail_drempel_bar = +rail;
    if (boost > 0) i.boost_drempel_mbar = +boost;
    return i;
  }

  function analyseer(log, inst = STD) {
    inst = { ...STD, ...inst };
    const df = log.df, t = df.t, N = t.length, stap = inst.stap_s;
    const n05 = Math.round(0.5 / stap), n1 = Math.round(1 / stap), n15 = Math.round(1.5 / stap), n3 = Math.trunc(3 / stap);
    const col = (k) => df[k] || new Array(N).fill(NaN);
    const rpm = col("rpm"), ped = col("pedaal"), kv = col("koelvl"), rw = col("rail_werk"), rg = col("rail_gevr"),
      reg = col("rail_regel"), bw = col("boost_werk"), bg = col("boost_gevr"), vk = col("snelheid");
    const ev = [], waarsch = log.meldingen.slice();
    const bij = (x, i) => (Number.isNaN(x[i]) ? null : x[i]);
    const ctx = (i) => ({ toerental: bij(rpm, i), "gaspedaal_%": bij(ped, i), koelvloeistof_C: bij(kv, i) });
    const G = (regel, titel, ts, te, details, richting) => ({ regel, titel, t_start: ts, t_eind: te, details, richting, gekoppeld: [] });

    // R7
    const ingreep = [];
    if (!alleNaN(bg)) {
      let k = 0;
      while (k < N - 1) {
        const venster = bg.slice(k, k + n15 + 1);
        const j = alleNaN(venster) ? k : k + nanArgMin(venster);
        if (bg[k] > 2000 && bg[j] < 1150 && (Number.isNaN(ped[j]) || ped[j] > 40)) {
          ingreep.push(j);
          ev.push(G("R7", "ECU grijpt in: gevraagde turbodruk valt weg", t[k], t[j],
            { van_mbar: rnd(bg[k]), naar_mbar: rnd(bg[j]), ...ctx(k) },
            "Noodloop of koppelbeperking. Zie de gekoppelde afwijking in de seconden ervoor."));
          k = j + n3;
        } else k++;
      }
    }
    const naIngreep = new Array(N).fill(false);
    for (const j of ingreep) for (let q = j; q < Math.min(N, j + n3); q++) naIngreep[q] = true;

    // R1/R2
    if (!alleNaN(rw) && !alleNaN(rg)) {
      const afw = sub(rw, rg), dG = verandering(rg, n05);
      const hoog = alleNaN(reg) ? NaN : nanPercentile(reg, 99);
      const m1 = afw.map((a, i) => a > inst.rail_drempel_bar && !(dG[i] < -100));
      for (const [i, j] of reeksen(m1, t, inst.rail_min_s)) {
        const p = i + nanArgMax(afw.slice(i, j + 1));
        const det = { max_afwijking_bar: rnd(afw[p]), werkelijk_bar: rnd(rw[p]), gevraagd_bar: rnd(rg[p]), ...ctx(p) };
        let regel = "R1";
        let richting = "Overdruk: er komt te veel brandstof in de pomp of het teveel kan niet weg. " +
          "Volgorde: doseerklep N290 → retourleidingen → railklep N276 → slijtage van de klepopening in de pomp.";
        if (!Number.isNaN(hoog)) {
          const seg = reg.slice(i, j + 1);
          det["drukregeling_%_gem"] = rnd(nanMean(seg), 1);
          det["drukregeling_%_hoogste_rit"] = rnd(hoog, 1);
          if (nanMean(seg) >= hoog - 2 && nanStd(seg) < 1.5) {
            regel = "R1+R3";
            richting += " R3: de drukregeling staat vlak op het hoogste niveau van deze rit terwijl de druk te hoog blijft. " +
              "De ECU stuurt maximaal bij zonder effect: mechanisch probleem (klep, retour, pomp), geen bedrading of software.";
          } else if (nanMax(seg) - nanMin(seg) < 1) {
            regel = "R1+R4";
            richting += " R4: de drukregeling verandert nauwelijks. De ECU reageert niet: kijk naar bedrading, stekker en aansturing.";
          }
        } else det.drukregeling = "niet gelogd";
        ev.push(G(regel, "Raildruk te hoog", t[i], t[j], det, richting));
      }
      const m2 = afw.map((a, i) => -a > inst.rail_drempel_bar && !(dG[i] > 100) && !naIngreep[i]);
      for (const [i, j] of reeksen(m2, t, inst.rail_min_s)) {
        const p = i + nanArgMin(afw.slice(i, j + 1));
        ev.push(G("R2", "Raildruk te laag", t[i], t[j],
          { max_tekort_bar: rnd(-afw[p]), werkelijk_bar: rnd(rw[p]), gevraagd_bar: rnd(rg[p]), ...ctx(p) },
          "Onderdruk: lagedrukkant (tankpomp, filter, lucht), hogedrukpomp of een lekkende verstuiver."));
      }
    } else waarsch.push("Raildruk werkelijk én gevraagd zijn nodig voor R1–R4. Log beide in Car Scanner.");

    // Standaard-PID 0x0B (MAP) stopt bij 255 kPa: daarboven is 'te laag' niet te beoordelen.
    let afgekapt = false;
    if (log.herkomst.boost_werk && !alleNaN(bw)) {
      const piek = nanMax(bw), frac = bw.filter((x) => x > 2500).length / bw.length;
      afgekapt = piek >= 2500 && piek <= 2560 && frac > 0.01 && log.herkomst.boost_werk[0].toLowerCase().includes("manifold");
    }

    // R5/R6
    if (!alleNaN(bw) && !alleNaN(bg)) {
      const afwB = sub(bw, bg), dB = verandering(bg, n1);
      if (log.boostVoorIc) {
        waarsch.push("De werkelijke turbodruk komt van een sensor vóór de intercooler. Die ligt van nature hoger " +
          "dan de gevraagde druk, dus overboost (R5) wordt niet beoordeeld.");
      } else {
        const m5 = afwB.map((a, i) => a > inst.boost_drempel_mbar && !(dB[i] < -150) && !naIngreep[i]);
        for (const [i, j] of reeksen(m5, t, inst.boost_min_s)) {
          const p = i + nanArgMax(afwB.slice(i, j + 1));
          ev.push(G("R5", "Turbodruk te hoog (overboost)", t[i], t[j], { max_afwijking_mbar: rnd(afwB[p]), ...ctx(p) },
            "Overboost: turbo-actuator, vacuümleidingen, N75."));
        }
      }
      const m6 = afwB.map((a, i) => -a > inst.boost_drempel_mbar && !(dB[i] > 150) && !naIngreep[i] && !(afgekapt && bw[i] >= 2500));
      for (const [i, j] of reeksen(m6, t, inst.boost_min_s)) {
        const p = i + nanArgMin(afwB.slice(i, j + 1));
        ev.push(G("R6", "Turbodruk te laag", t[i], t[j], { max_tekort_mbar: rnd(-afwB[p]), ...ctx(p) },
          "Te weinig turbodruk: lek in de inlaat, turbo, overgang tussen de turbo's."));
      }
    }

    // R8 (met schakelfilter)
    if (!alleNaN(rpm)) {
      const dR = verandering(rpm, n1), dP = verandering(ped, n1);
      const heeftV = !alleNaN(vk);
      const verh = rpm.map((r, i) => (vk[i] > 8 ? r / vk[i] : NaN));
      let geschakeld = 0, k = n1;
      while (k < N) {
        if (dR[k] < -200 && (Number.isNaN(dP[k]) || dP[k] > -5) && (Number.isNaN(ped[k - n1]) || ped[k - n1] > 20)) {
          const a = verh[k - n1], b = verh[k];
          if (heeftV && !Number.isNaN(a) && !Number.isNaN(b) && Math.abs(b / a - 1) > 0.12) { geschakeld++; k += n1; continue; }
          ev.push(G("R8", "Toerental valt plots terug", t[k - n1], t[k], { daling_rpm: rnd(-dR[k]), ...ctx(k - n1) },
            "Schok of uitval. Als er geen gekoppelde afwijking is: krukassensor, bedrading of de DSG."));
          k += n3;
        } else k++;
      }
      if (geschakeld) waarsch.push(`${geschakeld} toerendaling(en) herkend als schakelen (verhouding toerental/snelheid veranderde) en niet als R8 gemeld.`);
      if (!heeftV && ev.some((e) => e.regel === "R8"))
        waarsch.push("Voertuigsnelheid niet gelogd: R8 kan een gewone schakeling van de DSG voor een terugval aanzien. " +
          "Log ook 'Vehicle speed' of rij in Tiptronic in één versnelling.");
    }

    // Koppelen
    const oorzaken = ev.filter((e) => ["R1", "R2", "R5", "R6"].includes(e.regel.slice(0, 2)));
    for (const e of ev) if (e.regel === "R7" || e.regel === "R8")
      e.gekoppeld = oorzaken.filter((o) => (e.t_start - 4 <= o.t_start && o.t_start <= e.t_eind + 0.5) ||
        (o.t_start <= e.t_start && e.t_start <= o.t_eind + 1)).map((o) => o.regel);

    // PID 0x0B-grens
    if (afgekapt)
      waarsch.push("De werkelijke turbodruk blijft hangen rond 2.550 mbar: dat is de bovengrens van standaard-PID 0x0B " +
        "(255 kPa), niet de echte druk. 'Te laag' wordt boven 2.500 mbar niet beoordeeld. Log de [ECM]-druk in Car Scanner.");

    // R9
    if (alleNaN(kv)) waarsch.push("Koelvloeistoftemperatuur niet gelogd: R9 (motor warm?) niet te controleren.");
    else for (const e of ev) { const c = e.details.koelvloeistof_C; if (c !== null && c !== undefined && c < inst.warm_c) e.details.let_op = `motor nog niet warm (${c.toFixed(0)} °C)`; }

    ev.sort((a, b) => a.t_start - b.t_start);

    const mx = (x) => (alleNaN(x) ? null : rnd(nanMax(x), 1));
    const mn = (x) => (alleNaN(x) ? null : rnd(nanMin(x), 1));
    const sv = {
      duur_s: rnd(t[N - 1], 1), max_toerental: mx(rpm), max_raildruk_werkelijk_bar: mx(rw),
      max_raildruk_gevraagd_bar: mx(rg), max_overdruk_bar: alleNaN(rg) ? null : mx(sub(rw, rg)),
      "max_drukregeling_%": mx(reg), "max_doseerklep_%": mx(col("doseerklep")), max_turbodruk_werkelijk_mbar: mx(bw), max_turbodruk_gevraagd_mbar: mx(bg),
      max_turbodruk_voor_ic_mbar: mx(col("boost_voor_ic")),
      max_luchtmassa_gs: mx(col("luchtmassa")), koelvloeistof_min_max_C: [mn(kv), mx(kv)], aantal_per_regel: {},
    };
    for (const e of ev) for (const r of e.regel.split("+")) sv.aantal_per_regel[r] = (sv.aantal_per_regel[r] || 0) + 1;
    return { log, gebeurtenissen: ev, samenvatting: sv, conclusie: conclusie(ev, sv, log, inst), waarschuwingen: waarsch, inst };
  }

  function conclusie(ev, sv, log, inst) {
    const tel = sv.aantal_per_regel, uit = [];
    if (tel.R1) {
      let s = `Raildruk te hoog: ${tel.R1}× (max ${sv.max_overdruk_bar.toFixed(0)} bar boven de gevraagde). Dit past bij foutcode P0088.`;
      if (tel.R3) s += " De drukregeling stond daarbij vast op haar hoogste niveau: de ECU stuurt maximaal bij zonder effect. " +
        "Waarschijnlijk mechanisch: doseerklep N290, retourleidingen, railklep N276, of slijtage van de klepopening in de pomp.";
      else if (tel.R4) s += " De drukregeling reageerde nauwelijks: kijk naar bedrading, stekker en aansturing.";
      else if (!log.herkomst.rail_regel) s += " Log ook 'Fuel pressure regulator' (%) om onderscheid te maken tussen mechaniek en aansturing.";
      uit.push(s);
    }
    if (tel.R2) uit.push(`Raildruk te laag: ${tel.R2}×. Kijk naar de lagedrukkant, de hogedrukpomp of een lekkende verstuiver.`);
    if (tel.R5) uit.push(`Overboost: ${tel.R5}×. Kijk naar de turbo-actuator, de vacuümleidingen en de N75.`);
    if (tel.R6) uit.push(`Te weinig turbodruk: ${tel.R6}×. Kijk naar lekken in de inlaat, de turbo en de overgang tussen de turbo's.`);
    const los = ev.filter((e) => (e.regel === "R7" || e.regel === "R8") && !e.gekoppeld.length);
    if (los.length) uit.push(`${los.length} ingreep/ingrepen of terugval in toeren zonder verklarende afwijking in de gelogde waarden. ` +
      "Log andere waarden (bijv. luchtzijde) of laat de krukassensor, de bedrading of de DSG nakijken.");
    if (!uit.length) {
      uit.push("Geen afwijkingen gevonden in de gelogde waarden.");
      if (sv.max_toerental !== null && sv.max_toerental < 3500)
        uit.push(`Let op: het hoogste toerental in deze log was ${sv.max_toerental.toFixed(0)} tpm. ` +
          "Test ook een volle trek tot ongeveer 4.000 tpm voor je besluit dat alles in orde is.");
      if (sv.max_raildruk_gevraagd_bar !== null && sv.max_raildruk_gevraagd_bar < 1600)
        uit.push("De gevraagde raildruk kwam niet boven 1.600 bar, het gebied waar de fout eerder optrad. " +
          "Rij harder door (veilig en legaal) om het gebied boven 1.600 bar te testen.");
    }
    const kvMax = sv.koelvloeistof_min_max_C[1];
    if (kvMax !== null && kvMax < inst.warm_c) uit.push(`De motor was niet warm (max ${kvMax.toFixed(0)} °C). De fout trad eerder alleen warm op.`);
    uit.push("Dit is een richting op basis van vaste regels, geen zekere diagnose.");
    return uit;
  }

  // ------------------------------------------------------------------- demo
  function demoRit(fout, seed) {
    let a = seed >>> 0;
    const rand = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const normal = (m, s) => m + s * Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());
    const rijen = ['"SECONDS";"PID";"VALUE";"UNITS"'];
    let t = 0; const dt = 0.33;
    const fases = [[20, 900, 950, 0], [15, 1500, 2000, 25], [5, 2000, 1800, 5], [12, 1500, 4000, 100],
      [6, 2500, 1600, 0], [10, 1800, 2400, 40], [12, 1500, 4000, 100], [8, 2200, 1200, 0]];
    let vorige = null;
    for (let [duur, r0, r1, ped] of fases) {
      r0 = vorige === null ? r0 : vorige; vorige = r1;
      const stappen = Math.trunc(duur / dt); let ingegrepen = false, tIngreep = 0;
      for (let s = 0; s < stappen; s++) {
        const x = s / Math.max(stappen - 1, 1);
        let rpm = r0 + (r1 - r0) * x, railG, boostG;
        if (ped >= 90) { railG = Math.min(400 + rpm * 0.42, 1800); boostG = Math.min(1100 + (rpm - 1200) * 0.75, 2900); }
        else if (ped > 0) { railG = 300 + rpm * 0.28; boostG = 1100 + (rpm - 1200) * 0.25; }
        else { railG = 250 + rpm * 0.02; boostG = 1010; }
        let railW = railG + normal(0, 12), regel = 30 + railG / 1800 * 18 + normal(0, 0.4), boostW = boostG * 1.08 + normal(0, 25);
        if (fout && ped >= 90 && railG > 1600 && !ingegrepen) {
          railW = railG + 150 + (railG - 1600) * 1.6 + normal(0, 15); regel = 50.07;
          if (railW - railG > 300) { ingegrepen = true; tIngreep = t; }
        }
        if (fout && ingegrepen) {
          rpm -= Math.min(600, (t - tIngreep) * 900);
          railG = railW = 450 + normal(0, 10); boostG = 1072; boostW = 1300; regel = 24;
        }
        const maf = Math.max(8, rpm * 0.01 * (boostW / 1013) * 0.9);
        for (const [pid, v, eh] of [["Engine RPM", rpm, "rpm"], ["Absolute pedal position D", ped, "%"],
          ["[ECM] Fuel pressure (high) actual", railW * 1000, "hPa"], ["[ECM] Fuel pressure (high) commanded", railG * 1000, "hPa"],
          ["[ECM] Fuel pressure regulator", regel, "%"], ["[ECM] Boost pressure commanded", boostG, "hPa"],
          ["[ECM] Boost pressure: air cooler inlet pressure, raw value", boostW, "hPa"],
          ["[ECM] Air mass at air mass meter 1", maf, "g/sec"], ["Vehicle speed", rpm / 45, "km/h"],
          ["Engine coolant temperature", 88, "°C"]])
          rijen.push(`${(t + rand() * 0.05).toFixed(3)};"${pid}";${v.toFixed(2)};"${eh}"`);
        t += dt;
      }
    }
    return rijen.join("\n");
  }

  const api = { VERSIE, STD, SIGNALEN, LeesFout, herken, eenheidNorm, leesLog, analyseer, instellingen, demoRit };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.T5 = api;
})(typeof self !== "undefined" ? self : this);
