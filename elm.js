/* elm.js – ELM327 via Bluetooth LE (Web Bluetooth) + nagebootste dongle.
 * LEEST ALLEEN: enkel AT-instellingen van de dongle en OBD mode 01 (meetwaarden), 03/07 (foutcodes).
 * Er worden nooit commando's gestuurd die iets in de ECU wijzigen (geen mode 04/2E/31/…).
 */
(function (root) {
  "use strict";

  // Gekende BLE-diensten van ELM327-klonen, vLinker, Veepeak, OBDLink e.a.
  const DIENSTEN = [
    "0000fff0-0000-1000-8000-00805f9b34fb",
    "0000ffe0-0000-1000-8000-00805f9b34fb",
    "000018f0-0000-1000-8000-00805f9b34fb",
    "e7810a71-73ae-499d-8c15-faa9aef0c3f2",
    "0000ae30-0000-1000-8000-00805f9b34fb",
    "49535343-fe7d-4ae5-8fa9-9fafd205e455",
  ];

  // Alleen deze modes mogen ooit verstuurd worden.
  const TOEGELATEN = /^(AT[A-Z0-9 .]*|01[0-9A-F]{2,12}|03|07|0902)$/;

  // ------------------------------------------------------------ transport
  class BleTransport {
    constructor() { this.buf = ""; this.wachter = null; this.ontkoppeld = null; }
    static ondersteund() { return !!(root.navigator && navigator.bluetooth); }

    async kies() {
      this.toestel = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: DIENSTEN });
      return this.toestel;
    }
    async eerder() { // eerder gekoppeld toestel zonder keuzevenster (indien de browser dat toelaat)
      if (!navigator.bluetooth.getDevices) return null;
      const id = localStorage.getItem("t5diag.ble");
      const lijst = await navigator.bluetooth.getDevices();
      this.toestel = lijst.find((d) => d.id === id) || null;
      return this.toestel;
    }
    async open() {
      const d = this.toestel;
      d.addEventListener("gattserverdisconnected", () => this.ontkoppeld && this.ontkoppeld());
      const gatt = await d.gatt.connect();
      let lees = null, schrijf = null;
      for (const uuid of DIENSTEN) {
        let dienst; try { dienst = await gatt.getPrimaryService(uuid); } catch (_) { continue; }
        for (const c of await dienst.getCharacteristics()) {
          if (!lees && (c.properties.notify || c.properties.indicate)) lees = c;
          if (!schrijf && (c.properties.write || c.properties.writeWithoutResponse)) schrijf = c;
        }
        if (lees && schrijf) break;
      }
      if (!lees || !schrijf) throw new Error("Geen ELM327-dienst gevonden op dit toestel. Is het een Bluetooth LE-dongle?");
      this.schrijfKar = schrijf;
      await lees.startNotifications();
      const dec = new TextDecoder();
      lees.addEventListener("characteristicvaluechanged", (e) => { this.buf += dec.decode(e.target.value); this._check(); });
      try { localStorage.setItem("t5diag.ble", d.id); } catch (_) { /* privé-modus */ }
      return d.name || "dongle";
    }
    _check() {
      const i = this.buf.indexOf(">");
      if (i >= 0 && this.wachter) { const r = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1); const w = this.wachter; this.wachter = null; w(r); }
    }
    async stuur(cmd, timeoutMs = 3000) {
      this.buf = "";
      const bytes = new TextEncoder().encode(cmd + "\r");
      const k = this.schrijfKar;
      for (let i = 0; i < bytes.length; i += 20) {
        const deel = bytes.slice(i, i + 20);
        if (k.properties.writeWithoutResponse && k.writeValueWithoutResponse) await k.writeValueWithoutResponse(deel);
        else await k.writeValue(deel);
      }
      return new Promise((ok, nok) => {
        const t = setTimeout(() => { this.wachter = null; nok(new Error("time-out op " + cmd)); }, timeoutMs);
        this.wachter = (r) => { clearTimeout(t); ok(r); };
        this._check();
      });
    }
    sluit() { try { this.toestel && this.toestel.gatt.connected && this.toestel.gatt.disconnect(); } catch (_) { /* */ } }
  }

  // Nagebootste dongle + ECU (om de app zonder auto te proberen, en voor tests).
  class SimTransport {
    constructor({ fout = true, metRegeling = true } = {}) { this.t0 = Date.now(); this.fout = fout; this.met6D = metRegeling; this.ontkoppeld = null; this.klok = null; }
    async kies() { return { name: "Demo-dongle" }; }
    async eerder() { return null; }
    async open() { return "Demo-dongle (nagebootst)"; }
    sluit() {}
    nu() { return this.klok ? this.klok() : (Date.now() - this.t0) / 1000; }
    toestand() { // cyclus van 40 s: stationair → volle trek → los
      const s = this.nu() % 40;
      let rpm, ped, railG, boostG;
      if (s < 10) { rpm = 900; ped = 0; railG = 270; boostG = 1010; }
      else if (s < 22) { const x = (s - 10) / 12; rpm = 1500 + 2500 * x; ped = 100; railG = Math.min(400 + rpm * 0.42, 1800); boostG = Math.min(1100 + (rpm - 1200) * 0.75, 2900); }
      else { rpm = 1800; ped = 30; railG = 300 + rpm * 0.28; boostG = 1100 + (rpm - 1200) * 0.25; }
      let railW = railG + (Math.random() - 0.5) * 20;
      if (this.fout && ped === 100 && railG > 1600) railW = railG + 150 + (railG - 1600) * 1.6;
      return { rpm, ped, railG, railW, boostG, boostW: boostG * 1.02, v: rpm / 45, kv: 88 };
    }
    async stuur(cmd) {
      await new Promise((r) => setTimeout(r, 15));
      if (!TOEGELATEN.test(cmd)) throw new Error("geweigerd: " + cmd);
      const h = (n, len) => Math.max(0, Math.round(n)).toString(16).toUpperCase().padStart(len * 2, "0");
      if (cmd.startsWith("AT")) return cmd === "ATZ" ? "\r\rELM327 v1.5\r\r" : cmd === "ATDPN" ? "A6\r\r" : cmd === "ATRV" ? "13.9V\r\r" : "OK\r\r";
      if (cmd === "03") return this.fout ? "43010088\r\r" : "4300\r\r";  // P0088 opgeslagen
      if (cmd === "07") return this.fout ? "47010088\r\r" : "4700\r\r";
      const z = this.toestand(), pid = cmd.slice(2, 4);
      const lijst = ["05", "0B", "0C", "0D", "10", "20", "23", "40", "49", "60", "70"].concat(this.met6D ? ["6D"] : []);
      if (["00", "20", "40", "60"].includes(pid)) {
        const basis = parseInt(pid, 16); let m = 0;
        for (const q of lijst) { const n = parseInt(q, 16) - basis - 1; if (n >= 0 && n < 32) m |= (1 << (31 - n)); }
        return "41" + pid + (m >>> 0).toString(16).toUpperCase().padStart(8, "0") + "\r\r";
      }
      const data = {
        "0C": h(z.rpm * 4, 2), "0D": h(z.v, 1), "05": h(z.kv + 40, 1), "49": h(z.ped * 255 / 100, 1),
        "23": h(z.railW * 10, 2), "0B": h(Math.min(255, z.boostW / 10), 1), "10": h(z.rpm / 2 * 100 / 60, 2),
        "6D": this.met6D ? "03" + h(z.railG * 10, 2) + h(z.railW * 10, 2) + "000000" : null,
        "70": "03" + h(z.boostG / 0.3125, 2) + h(z.boostW / 0.3125, 2) + "000000",
      }[pid];
      return data ? "41" + pid + data + "\r\r" : "NO DATA\r\r";
    }
  }

  // ------------------------------------------------------------ decoderen
  const schoon = (r) => r.replace(/SEARCHING\.\.\./g, "").replace(/[^0-9A-F\r\n]/gi, "").toUpperCase();
  function bytesVoor(antw, mode, pid) { // eerste antwoordregel "41 PP …" → bytes na de PID
    for (const regel of schoon(antw).split(/[\r\n]+/)) {
      const r = regel.replace(/^[0-9A-F]:/, "");
      const i = r.indexOf(mode + pid);
      if (i >= 0) { const hex = r.slice(i + 4); const b = []; for (let k = 0; k + 1 < hex.length; k += 2) b.push(parseInt(hex.slice(k, k + 2), 16)); return b; }
    }
    return null;
  }
  const geenData = (r) => /NO DATA|UNABLE|ERROR|STOPPED|\?/i.test(r);

  function ondersteund(antwoorden) { // { "00": antw, "20": antw, ... } → Set van PIDs (hex)
    const s = new Set();
    for (const [basis, antw] of Object.entries(antwoorden)) {
      const b = bytesVoor(antw, "41", basis); if (!b || b.length < 4) continue;
      for (let i = 0; i < 32; i++) if (b[i >> 3] & (0x80 >> (i & 7))) s.add((parseInt(basis, 16) + i + 1).toString(16).toUpperCase().padStart(2, "0"));
    }
    return s;
  }

  // PID → [naam zoals de analyse ze herkent, eenheid, decoder(bytes) → waarde of {naam: [waarde, eenheid]}]
  const PIDS = {
    "0C": ["Engine RPM", "rpm", (b) => (b[0] * 256 + b[1]) / 4],
    "0D": ["Vehicle speed", "km/h", (b) => b[0]],
    "05": ["Engine coolant temperature", "°C", (b) => b[0] - 40],
    "49": ["Absolute pedal position D", "%", (b) => b[0] * 100 / 255],
    "23": ["Fuel rail pressure 0x23", "kPa", (b) => (b[0] * 256 + b[1]) * 10],
    "0B": ["Intake manifold pressure", "kPa", (b) => b[0]],
    "10": ["Air mass (MAF)", "g/s", (b) => (b[0] * 256 + b[1]) / 100],
    // J1979 0x6D: A = welke waarden, B-C gevraagd, D-E werkelijk (10 kPa/bit). Nog te toetsen op de CFCA.
    "6D": [null, null, (b) => (b.length >= 5 ? { "Fuel rail pressure commanded": [(b[1] * 256 + b[2]) * 10, "kPa"], "Fuel rail pressure actual": [(b[3] * 256 + b[4]) * 10, "kPa"] } : null)],
    // J1979 0x70: A = welke waarden, B-C gevraagd, D-E werkelijk (0,03125 kPa/bit)
    "70": [null, null, (b) => (b.length >= 5 ? { "Boost pressure commanded": [(b[1] * 256 + b[2]) * 0.3125, "hPa"], "Boost pressure actual": [(b[3] * 256 + b[4]) * 0.3125, "hPa"] } : null)],
  };

  function dtcs(antw, mode, isCan) { // mode "43" of "47"
    const codes = [];
    for (const regel of schoon(antw).split(/[\r\n]+/)) {
      let r = regel.replace(/^[0-9A-F]:/, "");
      const i = r.indexOf(mode); if (i < 0) continue;
      r = r.slice(i + 2);
      if (isCan) r = r.slice(2); // aantal-byte
      for (let k = 0; k + 3 < r.length; k += 4) {
        const w = parseInt(r.slice(k, k + 4), 16); if (!w) continue;
        const code = "PCBU"[w >> 14] + ((w >> 12) & 3) + r.slice(k + 1, k + 4).replace(/^./, (c) => (parseInt(c, 16) & 0xF).toString(16).toUpperCase());
        if (!codes.includes(code)) codes.push(code);
      }
    }
    return codes;
  }
  const DTC_TEKST = {
    P0087: "Raildruk te laag", P0088: "Raildruk te hoog", P0089: "Drukregelaar brandstof – prestatie",
    P0093: "Brandstoflek gedetecteerd (groot)", P0191: "Raildruksensor – bereik/prestatie", P0234: "Overboost",
    P0299: "Te weinig turbodruk", P0401: "EGR-debiet te laag", P2002: "Roetfilter – rendement onder drempel",
    P2563: "Turbo-stelsensor – bereik/prestatie", P0101: "Luchtmassameter – bereik/prestatie", P0335: "Krukassensor – circuit",
  };

  // ------------------------------------------------------------ sessie
  class Sessie {
    constructor(transport, { log = () => {}, opMeting = () => {} } = {}) {
      this.tr = transport; this.log = log; this.opMeting = opMeting; this.actief = false;
      this.rijen = ['"SECONDS";"PID";"VALUE";"UNITS";"RAW"']; this.t0 = null; this.ok = new Set(); this.isCan = true;
    }
    async cmd(c, ms) {
      if (!TOEGELATEN.test(c)) throw new Error("Commando geweigerd (alleen lezen): " + c);
      return this.tr.stuur(c, ms);
    }
    async init() {
      const id = await this.cmd("ATZ", 6000);
      for (const c of ["ATE0", "ATL0", "ATS0", "ATH0", "ATAT1", "ATSP0"]) await this.cmd(c);
      this.log(`Dongle: ${id.replace(/\s+/g, " ").trim() || "ELM327"}`);
      const a = await this.cmd("0100", 15000); // protocol zoeken kan even duren
      if (geenData(a) && !/41/.test(a)) throw new Error("Geen antwoord van de motor. Contact aan? Motor draaiend?");
      const dpn = (await this.cmd("ATDPN")).replace(/[^0-9A-F]/gi, "");
      this.isCan = /[6-9AB]$/i.test(dpn);
      this.log(`Protocol ${dpn.slice(-1)}${this.isCan ? " (CAN)" : ""}`);
      const antw = { "00": a };
      for (const b of ["20", "40", "60"]) {
        const s = ondersteund(antw); const vorige = (parseInt(b, 16)).toString(16).toUpperCase().padStart(2, "0");
        if (!s.has(vorige)) break;
        antw[b] = await this.cmd("01" + b, 4000);
      }
      this.ok = ondersteund(antw);
      try { this.spanning = (await this.cmd("ATRV")).replace(/[^0-9.V]/g, ""); } catch (_) { /* */ }
      return this.ok;
    }
    async foutcodes() {
      const opg = dtcs(await this.cmd("03", 5000), "43", this.isCan);
      let hang = []; try { hang = dtcs(await this.cmd("07", 5000), "47", this.isCan); } catch (_) { /* */ }
      return { opgeslagen: opg, hangend: hang };
    }
    pidsVoor(set) {
      const wens = set === "lucht" ? ["0C", "49", "0D", "70", "0B", "10"] : ["0C", "49", "0D", "6D", "23"];
      let uit = wens.filter((p) => this.ok.has(p));
      if (uit.includes("6D")) uit = uit.filter((p) => p !== "23");   // 6D geeft al de werkelijke raildruk
      if (uit.includes("70")) uit = uit.filter((p) => p !== "0B");   // 0B stopt bij 2.550 mbar
      return uit;
    }
    async meet(pids) {
      this.actief = true; this.t0 = performance.now(); let n = 0, kvT = -99;
      while (this.actief) {
        const lijst = pids.slice();
        const nu = (performance.now() - this.t0) / 1000;
        if (this.ok.has("05") && nu - kvT > 20) { lijst.push("05"); kvT = nu; }
        for (const p of lijst) {
          if (!this.actief) break;
          let antw; try { antw = await this.cmd("01" + p, 2000); } catch (e) { this.log(e.message); continue; }
          const ts = (performance.now() - this.t0) / 1000;
          const b = bytesVoor(antw, "41", p); if (!b) continue;
          const [naam, eh, dec] = PIDS[p]; const v = dec(b); if (v === null || v === undefined) continue;
          const ruw = b.map((x) => x.toString(16).padStart(2, "0")).join("");
          const uit = typeof v === "object" ? v : { [naam]: [v, eh] };
          for (const [nm, [w, e]] of Object.entries(uit)) {
            this.rijen.push(`${ts.toFixed(3)};"${nm}";${w.toFixed(2)};"${e}";"${ruw}"`);
            this.opMeting(nm, w, e, ts);
          }
          n++;
        }
      }
      return n;
    }
    stop() { this.actief = false; }
    csv() { return this.rijen.join("\n") + "\n"; }
  }

  const api = { BleTransport, SimTransport, Sessie, ondersteund, dtcs, bytesVoor, PIDS, DTC_TEKST, TOEGELATEN, DIENSTEN };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.ELM = api;
})(typeof self !== "undefined" ? self : this);
