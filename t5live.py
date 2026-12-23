#!/usr/bin/env python3
"""t5live – live diagnose met een WIFI-ELM327 op iPad (a-Shell) of Android (Termux / Pydroid 3).

Gebruik:   python t5live.py                 (alles meten, dongle 192.168.0.10:35000)
           python t5live.py brandstof       (enkel raildruk: meer metingen per seconde)
           python t5live.py lucht          (toerental, pedaal, turbodruk gevraagd/werkelijk, druk na IC, luchtmassa)
           python t5live.py brandstof 192.168.0.10:35000
           python t5live.py demo            (nagebootste dongle, zonder auto)
           python t5live.py brandstof --depot https://depot79.<tailnet>.ts.net [--voertuig multivan] [--storing st-p0088]
                                            (na het loggen de CSV zelf naar Depot 79 sturen zodra er weer internet is)
           python t5live.py upload --depot https://...   (wachtrij met nog niet verstuurde logs versturen)

Verbind eerst het toestel met de wifi van de dongle, contact aan (liefst motor draaiend).
Het script LEEST alleen: AT-instellingen van de dongle, meetwaarden (01) en foutcodes (03/07).
Het wist niets en schrijft niets naar de ECU. Stoppen: Enter (of Ctrl+C), of motor 15 s uit.
De CSV laad je daarna in de T5 diag-app (Log toevoegen) voor het volledige rapport.
Alleen standaard-Python, geen extra pakketten nodig.
"""
from __future__ import annotations

import math
import os
import random
import re
import socket
import sys
import threading
import time
import json
import ssl
import urllib.error
import urllib.request
from datetime import datetime

VERSIE = "0.9"
TOEGELATEN = re.compile(r"^(AT[A-Z0-9 .]*|01[0-9A-F]{2,12}|03|07|0902|22[0-9A-F]{4})$")  # 22 = UDS lezen
DREMPEL_BAR, MIN_S, KRITIEK_BAR = 100.0, 0.5, 1900.0

DTC_TEKST = {
    "P0087": "Raildruk te laag", "P0088": "Raildruk te hoog", "P0089": "Drukregelaar brandstof - prestatie",
    "P0093": "Brandstoflek (groot)", "P0191": "Raildruksensor - bereik/prestatie", "P0234": "Overboost",
    "P0299": "Te weinig turbodruk", "P0401": "EGR-debiet te laag", "P2002": "Roetfilter - rendement",
    "P2563": "Turbo-stelsensor", "P0101": "Luchtmassameter - bereik/prestatie", "P0335": "Krukassensor - circuit",
}

# PID -> (naam zoals de analyse ze herkent, eenheid, decoder)
PIDS = {
    "0C": ("Engine RPM", "rpm", lambda b: (b[0] * 256 + b[1]) / 4),
    "0D": ("Vehicle speed", "km/h", lambda b: b[0]),
    "05": ("Engine coolant temperature", "°C", lambda b: b[0] - 40),
    "49": ("Absolute pedal position D", "%", lambda b: b[0] * 100 / 255),
    "23": ("Fuel rail pressure 0x23", "kPa", lambda b: (b[0] * 256 + b[1]) * 10),
    "0B": ("Intake manifold pressure", "kPa", lambda b: b[0]),
    "10": ("Air mass (MAF)", "g/s", lambda b: (b[0] * 256 + b[1]) / 100),
    # J1979: A = welke waarden, B-C gevraagd, D-E werkelijk. Nog te toetsen op de CFCA.
    "6D": (None, None, lambda b: {"Fuel rail pressure commanded": ((b[1] * 256 + b[2]) * 10, "kPa"),
                                  "Fuel rail pressure actual": ((b[3] * 256 + b[4]) * 10, "kPa")} if len(b) >= 5 else None),
    "70": (None, None, lambda b: _boost70(b)),
    # Inlaatspruitstuk = sensor NA de intercooler. 0x87 heeft meer bereik dan 0x0B (max 255 kPa).
    "87": (None, None, lambda b: _sensor_a(b, "Intake manifold absolute pressure (na intercooler)", 0.3125, "hPa")),
    "66": (None, None, lambda b: _sensor_a(b, "Air mass (MAF sensor A)", 1 / 32, "g/s")),
}


def _s16(b):
    v = b[0] * 256 + b[1]
    return v - 65536 if v >= 32768 else v


# VW-meetwaarden (UDS 22 = ReadDataByIdentifier, alleen lezen) van de motor-ECU 7E0, EDC17 / EA189.
# Bron: OBDb Volkswagen-Transporter, signalen TRANSPORTER_PQ35_* (CC BY-SA 4.0). Nog te toetsen
# tegen Car Scanner op de eigen CFCA. Namen = zoals Car Scanner ze noemt, zodat de app ze herkent.
# DID -> (naam, eenheid, decoder, rol)
# rol: b = brandstof (elke ronde), bx = brandstof-extra (elke ronde bij 'brandstof', anders om de 10 s),
#      l = lucht (elke ronde), t = traag (om de 10 s)
VW = {
    "116A": ("[ECM] Fuel pressure (high) commanded", "hPa", lambda b: _s16(b) * 100, "b"),
    "1169": ("[ECM] Fuel pressure (high) actual", "hPa", lambda b: _s16(b) * 100, "b"),
    "11BF": ("[ECM] Fuel pressure regulator", "%", lambda b: _s16(b) / 100, "b"),          # railklep N276
    "1148": ("[ECM] Fuel metering valve (N290)", "%", lambda b: _s16(b) / 100, "b"),       # doseerklep pomp
    "209A": ("[ECM] Fuel metering valve (N290, alt)", "%", lambda b: (b[0] * 256 + b[1]) / 100, "b"),
    "121E": ("[ECM] Rail setpoint via N276 valve", "hPa", lambda b: _s16(b) * 100, "bx"),
    "1139": ("[ECM] Mean injection quantity", "mg/stroke", lambda b: _s16(b) / 100, "bx"),
    "162D": ("[ECM] Fuel temperature", "°C", lambda b: (b[0] * 256 + b[1]) / 10 - 273.1, "t"),
    "2029": ("[ECM] Boost pressure commanded", "hPa", lambda b: (b[0] * 256 + b[1]) * 0.08, "l"),
    "1057": ("[ECM] Boost pressure actual", "hPa", lambda b: (b[0] * 256 + b[1]), "l"),  # bar/1000 = mbar
    "202A": ("[ECM] Charge air pressure actual (boost, alt)", "hPa", lambda b: (b[0] * 256 + b[1]) * 0.08, "l"),
    "1628": ("[ECM] Intercooler air output temperature", "°C", lambda b: (b[0] * 256 + b[1]) / 10 - 273.1, "t"),
    "114E": ("[ECM] DPF soot mass measured", "g", lambda b: _s16(b) / 100, "t"),
    "11B2": ("[ECM] DPF inlet temperature", "°C", lambda b: (b[0] * 256 + b[1]) / 10 - 273.1, "t"),
    "1156": ("[ECM] DPF distance since last regeneration", "km",
             lambda b: int.from_bytes(bytes(b[:4]), "big") / 1000 if len(b) >= 4 else None, "t"),
}
# VW-naam -> (sleutel voor het live-scherm, factor naar bar resp. mbar)
VW_ALIAS = {"[ECM] Fuel pressure (high) actual": ("Fuel rail pressure actual", 1 / 1000),
            "[ECM] Fuel pressure (high) commanded": ("Fuel rail pressure commanded", 1 / 1000),
            "[ECM] Boost pressure commanded": ("Boost pressure commanded", 1),
            "[ECM] Boost pressure actual": ("Boost pressure actual", 1)}


def _boost70(b):
    """J1979 PID 70: A = welke waarden er zijn, B-C gevraagd, D-E werkelijk (1/32 kPa, absoluut)."""
    if len(b) < 5:
        return None
    uit = {}
    if b[0] & 1:
        uit["Boost pressure commanded"] = ((b[1] * 256 + b[2]) * 0.3125, "hPa")
    if b[0] & 2:
        uit["Boost pressure actual"] = ((b[3] * 256 + b[4]) * 0.3125, "hPa")
    return uit or None


def _sensor_a(b, naam, schaal, eenheid):
    """PIDs 66/87: A = welke sensoren er zijn, B-C = sensor A."""
    if len(b) < 3 or not b[0] & 1:
        return None
    return {naam: ((b[1] * 256 + b[2]) * schaal, eenheid)}


# ---------------------------------------------------------------------------
# Verbinding
# ---------------------------------------------------------------------------
def _eigen_ip() -> str | None:
    try:
        u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        u.connect(("192.168.0.10", 35000))  # stuurt niets, kiest alleen de route
        ip = u.getsockname()[0]
        u.close()
        return ip
    except OSError:
        return None


def verbind_wifi(host: str, poort: int, eigen_adres: bool = True):
    """Probeert het opgegeven adres en daarna de gangbare adressen van wifi-ELM327's."""
    kandidaten = [(host, poort)]
    if eigen_adres:
        ip = _eigen_ip()
        if ip:
            print(f"Eigen adres van dit toestel: {ip}")
            net = ip.rsplit(".", 1)[0]
            kandidaten += [(f"{net}.10", 35000), (f"{net}.1", 35000), (f"{net}.123", 35000)]
        kandidaten += [("192.168.0.10", 35000), ("192.168.0.123", 35000), ("192.168.1.10", 35000),
                       ("192.168.4.1", 35000), ("10.10.100.254", 8899)]
    gezien, fout = [], OSError("geen adres")
    for h, p in kandidaten:
        if (h, p) in gezien:
            continue
        gezien.append((h, p))
        print(f"Verbinden met {h}:{p} …")
        try:
            return Wifi(h, p, 4 if len(gezien) == 1 else 2)
        except OSError as e:
            print(f"  lukt niet: {e}")
            fout = e
    raise fout


class Wifi:
    def __init__(self, host: str, poort: int, timeout: float = 5):
        self.s = socket.create_connection((host, poort), timeout=timeout)
        self.s.settimeout(0.2)

    def stuur(self, cmd: str, timeout: float = 3.0) -> str:
        if not TOEGELATEN.match(cmd):
            raise ValueError(f"Commando geweigerd (alleen lezen): {cmd}")
        self.s.setblocking(False)  # oude rommel weggooien zonder te wachten
        try:
            while self.s.recv(1024):
                pass
        except (BlockingIOError, socket.timeout):
            pass
        finally:
            self.s.settimeout(0.2)
        self.s.sendall((cmd + "\r").encode())
        buf, einde = b"", time.monotonic() + timeout
        while time.monotonic() < einde:
            try:
                d = self.s.recv(1024)
            except socket.timeout:
                continue
            if not d:
                raise ConnectionError("Verbinding met de dongle verbroken")
            buf += d
            if b">" in buf:
                return buf.split(b">")[0].decode(errors="replace")
        raise TimeoutError(f"time-out op {cmd}")

    def sluit(self):
        try:
            self.s.close()
        except OSError:
            pass


class Demo:
    """Nagebootste dongle + motor met de fout (overdruk bij volle trek)."""
    def __init__(self):
        self.t0 = time.monotonic()

    def _z(self):
        s = (time.monotonic() - self.t0) % 40
        if s < 10:
            rpm, ped, rg = 900, 0, 270
        elif s < 22:
            x = (s - 10) / 12
            rpm, ped = 1500 + 2500 * x, 100
            rg = min(400 + rpm * 0.42, 1800)
        else:
            rpm, ped, rg = 1800, 30, 300 + 1800 * 0.28
        rw = rg + random.uniform(-10, 10)
        if ped == 100 and rg > 1600:
            rw = rg + 150 + (rg - 1600) * 1.6
        return rpm, ped, rg, rw

    def stuur(self, cmd, timeout=3.0):
        if not TOEGELATEN.match(cmd):
            raise ValueError(cmd)
        time.sleep(0.03)
        if cmd.startswith("AT"):
            return {"ATZ": "ELM327 v1.5 (demo)", "ATDPN": "A6", "ATRV": "13.9V"}.get(cmd, "OK")
        if cmd == "03":
            return "43010088"
        if cmd == "07":
            return "47010088"
        if cmd.startswith("22"):
            did = cmd[2:]
            rpm, ped, rg, rw = self._z()
            bg = 1000 + max(0, rpm - 1200) * 0.55 if ped > 50 else 1020
            bw = bg - (250 if ped > 50 and rpm > 3000 else 0)
            h = lambda v, n=2: f"{max(0, round(v)) & (256 ** n - 1):0{2 * n}X}"  # noqa: E731
            data = {"116A": h(rg * 10), "1169": h(rw * 10), "11BF": h((45 if ped < 50 else 30) * 100),
                    "1148": h((35 if ped < 50 else 90) * 100), "121E": h(rg * 10), "1139": h((8 if ped < 50 else 45) * 100),
                    "162D": h((38 + 273.1) * 10),
                    "2029": h(bg / 0.08), "1057": h(bw), "114E": h(150), "11B2": h((280 + 273.1) * 10),
                    "1628": h((35 + 273.1) * 10), "1156": h(123456, 4)}.get(did)
            return f"62{did}{data}" if data else "7F2231"
        pid = cmd[2:4]
        if pid in ("00", "20", "40", "60", "80"):
            basis, m = int(pid, 16), 0
            for q in ("05", "0B", "0C", "0D", "10", "20", "23", "40", "49", "60", "6D", "70", "80", "87"):
                n = int(q, 16) - basis - 1
                if 0 <= n < 32:
                    m |= 1 << (31 - n)
            return f"41{pid}{m:08X}"
        rpm, ped, rg, rw = self._z()
        bg = 1000 + max(0, rpm - 1200) * 0.55 if ped > 50 else 1020
        bw = bg - (250 if ped > 50 and rpm > 3000 else 0) + random.uniform(-15, 15)  # te weinig boost bovenin
        maf = max(8, rpm * 0.012 * bw / 1013)
        h = lambda v, n: f"{max(0, round(v)):0{2 * n}X}"  # noqa: E731
        data = {"0C": h(rpm * 4, 2), "0D": h(rpm / 45, 1), "05": h(128, 1), "49": h(ped * 2.55, 1),
                "23": h(rw * 10, 2), "6D": "03" + h(rg * 10, 2) + h(rw * 10, 2) + "000000",
                "70": "03" + h(bg * 32 / 10, 2) + h(bw * 32 / 10, 2) + "00000000" + "00",
                "87": "01" + h((bw - 15) * 32 / 10, 2) + "0000", "0B": h(min(255, (bw - 15) / 10), 1),
                "10": h(maf * 100, 2)}.get(pid)
        return f"41{pid}{data}" if data else "NO DATA"

    def sluit(self):
        pass


# ---------------------------------------------------------------------------
# Decoderen
# ---------------------------------------------------------------------------
def _schoon(r: str) -> list[str]:
    r = r.replace("SEARCHING...", "")
    return [re.sub(r"^[0-9A-F]:", "", re.sub(r"[^0-9A-F]", "", x.upper())) for x in re.split(r"[\r\n]+", r) if x.strip()]


def bytes_voor(antw: str, mode: str, pid: str):
    for r in _schoon(antw):
        i = r.find(mode + pid)
        if i >= 0:
            h = r[i + len(mode) + len(pid):]
            return [int(h[k:k + 2], 16) for k in range(0, len(h) - 1, 2)]
    return None


def ondersteund(antwoorden: dict) -> set:
    s = set()
    for basis, antw in antwoorden.items():
        b = bytes_voor(antw, "41", basis)
        if not b or len(b) < 4:
            continue
        for i in range(32):
            if b[i >> 3] & (0x80 >> (i & 7)):
                s.add(f"{int(basis, 16) + i + 1:02X}")
    return s


def dtcs(antw: str, mode: str, is_can: bool) -> list[str]:
    codes = []
    for r in _schoon(antw):
        i = r.find(mode)
        if i < 0:
            continue
        r = r[i + 2:][2 if is_can else 0:]
        for k in range(0, len(r) - 3, 4):
            w = int(r[k:k + 4], 16)
            if w:
                c = "PCBU"[w >> 14] + str((w >> 12) & 3) + r[k + 1:k + 4]
                if c not in codes:
                    codes.append(c)
    return codes


# ---------------------------------------------------------------------------
# Diagnose
# ---------------------------------------------------------------------------
def uitvoermap() -> str:
    for p in ("/storage/emulated/0/Download", "/sdcard/Download",
              os.path.expanduser("~/storage/downloads"), os.path.expanduser("~/Documents")):
        if os.path.isdir(p) and os.access(p, os.W_OK):
            return p
    return os.getcwd()


def vraag_keuze() -> list[str]:
    """Zonder argumenten (bv. in Pydroid of a-Shell zonder opties): even vragen."""
    try:
        k = input("Wat meten?  [Enter] alles   1 = enkel brandstof   2 = enkel luchtzijde   3 = demo : ").strip()
    except EOFError:
        return []
    return {"1": ["brandstof"], "2": ["lucht"], "3": ["demo"]}.get(k, [])


# ---------------------------------------------------------------------------
# Depot 79: CSV zelf doorsturen (via Tailscale, geen wachtwoord nodig: Tailscale zegt wie je bent)
# ---------------------------------------------------------------------------
def optie(argv, naam, std=None):
    for i, a in enumerate(argv):
        if a == naam and i + 1 < len(argv):
            return argv[i + 1]
        if a.startswith(naam + "="):
            return a.split("=", 1)[1]
    return std


def wachtrij() -> str:
    d = os.path.join(uitvoermap(), "depot79-wachtrij")
    os.makedirs(d, exist_ok=True)
    return d


def _ssl():
    try:
        import certifi  # type: ignore
        return ssl.create_default_context(cafile=certifi.where())
    except Exception:
        return ssl.create_default_context()


def stuur_naar_depot(depot: str, meta: dict, pad: str, timeout: float = 20) -> str:
    """Eén CSV naar Depot 79. Geeft de meting-id terug; gooit OSError bij geen verbinding."""
    with open(pad, encoding="utf-8") as fh:
        tekst = fh.read()
    body = dict(meta, naam=os.path.basename(pad), tekst=tekst, bron=f"t5live {VERSIE}")
    url = f"{depot.rstrip('/')}/api/voertuig/{meta.get('voertuig', 'multivan')}/meting-csv"
    req = urllib.request.Request(url, data=json.dumps(body).encode(), method="POST",
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=_ssl()) as r:
            return json.loads(r.read()).get("id", "?")
    except urllib.error.HTTPError as e:
        try:
            fout = json.loads(e.read()).get("fout", "")
        except Exception:
            fout = ""
        raise ValueError(f"Depot 79 weigerde de log ({e.code}) {fout}") from None


def zet_in_wachtrij(meta: dict, pad: str) -> str:
    j = os.path.join(wachtrij(), os.path.basename(pad) + ".json")
    with open(j, "w", encoding="utf-8") as fh:
        json.dump(dict(meta, csv=pad), fh)
    return j


def verwerk_wachtrij(depot: str, timeout: float = 8) -> int:
    n = 0
    for f in sorted(os.listdir(wachtrij())):
        if not f.endswith(".json"):
            continue
        j = os.path.join(wachtrij(), f)
        with open(j, encoding="utf-8") as fh:
            meta = json.load(fh)
        pad = meta.pop("csv")
        try:
            mid = stuur_naar_depot(depot, meta, pad, timeout)
        except ValueError as e:
            print(f"  {os.path.basename(pad)}: {e}")
            continue
        except OSError:
            break
        os.remove(j)
        n += 1
        print(f"  verstuurd: {os.path.basename(pad)} -> Depot 79 meting {mid}")
    return n


def upload_met_geduld(depot: str, meta: dict, pad: str, max_min: float = 15) -> None:
    """Na het loggen staat het toestel vaak nog op de wifi van de dongle (geen internet).
    Blijf proberen tot er verbinding is; lukt het niet, dan blijft de log in de wachtrij."""
    zet_in_wachtrij(meta, pad)
    print("\n=== Naar Depot 79 ===")
    print("Verbind de iPad nu weer met je gewone wifi of 4G (Tailscale aan). Ik probeer elke 5 s,"
          f" max {max_min:.0f} min. Stoppen: Ctrl+C (log blijft dan in de wachtrij).")
    eind = time.monotonic() + max_min * 60
    try:
        while time.monotonic() < eind:
            if verwerk_wachtrij(depot, timeout=6):
                print("Klaar: open Depot 79, de meting staat er (met grafiek en afwijkingen).")
                return
            if not [f for f in os.listdir(wachtrij()) if f.endswith(".json")]:
                return
            print("  nog geen verbinding met Depot 79…", end="\r", flush=True)
            time.sleep(5)
    except KeyboardInterrupt:
        pass
    print("\nNiet verstuurd. Later: python3 t5live.py upload --depot " + depot)


def main(argv):
    depot = optie(argv, "--depot")
    meta = {"voertuig": optie(argv, "--voertuig", "multivan"), "storing_id": optie(argv, "--storing", ""),
            "omstandigheden": optie(argv, "--notitie", "")}
    # opties met waarde uit argv halen zodat de rest werkt zoals vroeger
    schoon, skip = [], False
    for a in argv:
        if skip:
            skip = False
            continue
        if a in ("--depot", "--voertuig", "--storing", "--notitie"):
            skip = True
            continue
        if a.split("=", 1)[0] in ("--depot", "--voertuig", "--storing", "--notitie"):
            continue
        schoon.append(a)
    argv = schoon
    if "upload" in argv:
        if not depot:
            print("Gebruik: python3 t5live.py upload --depot https://depot79.<tailnet>.ts.net")
            return 2
        n = verwerk_wachtrij(depot, timeout=15)
        print(f"{n} log(s) verstuurd." if n else "Niets verstuurd (wachtrij leeg of geen verbinding).")
        return 0
    if depot:  # oude logs die nog wachten meteen proberen (kort: we staan misschien al op de dongle-wifi)
        try:
            verwerk_wachtrij(depot, timeout=3)
        except Exception:
            pass
    if not argv:
        argv = vraag_keuze()
    zet = "lucht" if "lucht" in argv else ("brandstof" if "brandstof" in argv else "alles")
    demo = "demo" in argv
    adres = next((a for a in argv if re.match(r"^\d+\.\d+\.\d+\.\d+(:\d+)?$", a)), "192.168.0.10:35000")
    expliciet = any(re.match(r"^\d+\.\d+\.\d+\.\d+(:\d+)?$", a) for a in argv)
    host, _, poort = adres.partition(":")
    print(f"t5live {VERSIE} – set '{zet}' – leest alleen\n")

    try:
        dongle = Demo() if demo else verbind_wifi(host, int(poort or 35000), eigen_adres=not expliciet)
    except OSError as e:
        print(f"Geen verbinding met de dongle ({e}).\n"
              "Controleer:\n"
              "  1. iPad: Instellingen > Privacy en beveiliging > Lokaal netwerk > a-Shell AAN\n"
              "     (Android: Pydroid mag 'apparaten in de buurt' gebruiken)\n"
              "  2. Car Scanner en andere OBD-apps volledig afgesloten (dongle aanvaardt 1 verbinding)\n"
              "  3. Verbonden met de wifi van de dongle, contact aan\n"
              "  4. Ander adres? Zie Instellingen > Wifi > (i) > Router, en start dan bv.\n"
              "     python3 t5live.py 192.168.0.123:35000")
        return 1
    print("Verbonden met de dongle.")

    try:
        idt = dongle.stuur("ATZ", 6)
        for c in ("ATE0", "ATL0", "ATS0", "ATH0", "ATAT1", "ATSP0"):
            dongle.stuur(c)
        print("Dongle:", " ".join(idt.split()) or "ELM327")
        print("Motor zoeken (kan tot 15 s duren)…")
        a = dongle.stuur("0100", 15)
        if "41" not in a.replace(" ", ""):
            print("Geen antwoord van de motor:", " ".join(a.split()), "\nContact aan? Motor draaiend?")
            return 1
        dpn = re.sub(r"[^0-9A-F]", "", dongle.stuur("ATDPN").upper())
        is_can = dpn[-1:] in "6789AB" and dpn != ""
        antw = {"00": a}
        for b in ("20", "40", "60", "80"):
            if b not in ondersteund(antw):
                break
            antw[b] = dongle.stuur("01" + b, 4)
        ok = ondersteund(antw)
        try:
            print("Accuspanning:", dongle.stuur("ATRV").strip())
        except (TimeoutError, ValueError):
            pass

        opg = dtcs(dongle.stuur("03", 5), "43", is_can)
        try:
            hang = [c for c in dtcs(dongle.stuur("07", 5), "47", is_can) if c not in opg]
        except TimeoutError:
            hang = []
        print("\nFoutcodes motor (alleen gelezen, niet gewist):")
        for c, s in [(c, "opgeslagen") for c in opg] + [(c, "hangend") for c in hang]:
            print(f"  {c}  {DTC_TEKST.get(c, '')}  ({s})")
        if not opg and not hang:
            print("  geen")

        # brandstof: raildruk gevraagd+werkelijk. lucht: turbodruk gevraagd+werkelijk, druk na intercooler,
        # luchtmassa. Snelheid om schakelen te herkennen. 'alles' = beide (minder metingen per signaal).
        wens = {"lucht": ["0C", "49", "70", "87", "0B", "10", "66", "0D"],
                "brandstof": ["0C", "49", "0D", "6D", "23"],
                "alles": ["0C", "49", "6D", "23", "70", "87", "0B", "10", "66", "0D"]}[zet]
        pids = [p for p in wens if p in ok]

        # VW-meetwaarden proberen (alleen bij CAN; fysiek adres motor-ECU 7E0)
        vw_ok = []
        if is_can:
            try:
                dongle.stuur("ATSH7E0")
                print("\nVW-meetwaarden zoeken (motor-ECU 7E0)…")
                for did, (nm, eh, dec, _) in VW.items():
                    try:
                        b = bytes_voor(dongle.stuur("22" + did, 2), "62", did)
                    except TimeoutError:
                        b = None
                    v = dec(b) if b and len(b) >= 2 else None
                    if v is None:
                        print(f"  {did}  {nm}: niet beschikbaar")
                        continue
                    vw_ok.append(did)
                    print(f"  {did}  {nm}: {v:.1f} {eh}")
            except (TimeoutError, ValueError) as e:
                print("  VW-meetwaarden niet beschikbaar:", e)
        if "1148" in vw_ok and "209A" in vw_ok:
            vw_ok.remove("209A")
        snel_rol = {"alles": ("b", "l"), "brandstof": ("b", "bx"), "lucht": ("l",)}[zet]
        traag_rol = {"alles": ("bx", "t"), "brandstof": ("t",), "lucht": ("t",)}[zet]
        snel_vw = [d for d in vw_ok if VW[d][3] in snel_rol]
        traag_vw = [d for d in vw_ok if VW[d][3] in traag_rol]
        # VW-waarden vervangen de standaard-PIDs (die zijn hier afgekapt of ontbreken)
        if {"1169", "116A"} <= set(snel_vw):
            pids = [p for p in pids if p not in ("6D", "23")]
        if "1057" in snel_vw or "202A" in snel_vw:
            pids = [p for p in pids if p not in ("70", "87", "0B")]
        for beter, slechter in (("6D", "23"), ("87", "0B"), ("10", "66")):
            if beter in pids and slechter in pids:
                pids.remove(slechter)
        if zet != "brandstof" and "2029" not in snel_vw:
            if "70" not in ok:
                print("\nLET OP: de ECU geeft geen gevraagde turbodruk (PID 70). Log die met Car Scanner.")
            print("\nDruk VOOR de intercooler ('air cooler inlet') is een VAG-meetwaarde, geen standaard-OBD:"
                  "\ndie kan dit script niet lezen. Werkelijke druk hier = sensor NA de intercooler.")
        if zet != "lucht" and "6D" not in ok and "116A" not in snel_vw:
            print("\nLET OP: de ECU geeft geen gevraagde raildruk (PID 6D). Overdruk (R1) is dan niet te zien;"
                  "\nlog die waarde met Car Scanner.")
        namen = {"6D": "raildruk gevraagd+werkelijk", "70": "turbodruk gevraagd+werkelijk",
                 "87": "inlaatdruk na intercooler", "66": "luchtmassa"}
        print("\nMeten:", ", ".join([PIDS[p][0] or namen[p] for p in pids] + [VW[d][0] for d in snel_vw]))
        if traag_vw:
            print("Om de 10 s:", ", ".join(VW[d][0] for d in traag_vw))
        print(">>> STOPPEN: druk op ENTER (of zet de motor uit). Niet naar het scherm kijken tijdens het rijden.\n")
        stop = threading.Event()

        def wacht_op_enter():
            try:
                if sys.stdin.readline():  # lege string = geen invoer mogelijk → niet stoppen
                    stop.set()
            except (OSError, ValueError):
                pass
        threading.Thread(target=wacht_op_enter, daemon=True).start()

        naam = f"live_{zet}_{datetime.now():%Y-%m-%d_%H-%M-%S}.csv"
        pad = os.path.join(uitvoermap(), naam)
        f = open(pad, "w", encoding="utf-8")
        f.write("SECONDS;PID;VALUE;UNITS;RAW\n")
        f.write(f'0;"Notitie: foutcodes {" ".join(opg + [c + "(h)" for c in hang]) or "geen"}";;;\n')
        t0, n, kv_t, vw_t = time.monotonic(), 0, -99.0, -99.0
        w = {}
        over_sinds, uit_sinds, perioden, max_d = None, None, 0, -math.inf
        in_periode = False
        try:
            while not stop.is_set():
                lijst = list(pids) + snel_vw
                if "05" in ok and time.monotonic() - t0 - kv_t > 20:
                    lijst.append("05")
                    kv_t = time.monotonic() - t0
                if traag_vw and time.monotonic() - t0 - vw_t > 10:
                    lijst += traag_vw
                    vw_t = time.monotonic() - t0
                for p in lijst:
                    if stop.is_set():
                        break
                    is_vw = len(p) == 4
                    try:
                        r = dongle.stuur(("22" if is_vw else "01") + p, 2)
                    except TimeoutError:
                        continue
                    ts = time.monotonic() - t0
                    b = bytes_voor(r, "62" if is_vw else "41", p)
                    if not b or (is_vw and len(b) < 2):
                        continue
                    nm, eh, dec = VW[p][:3] if is_vw else PIDS[p]
                    v = dec(b)
                    if v is None:
                        continue
                    ruw = "".join(f"{x:02x}" for x in b)
                    for k, (val, e) in (v.items() if isinstance(v, dict) else [(nm, (v, eh))]):
                        f.write(f'{ts:.3f};"{k}";{val:.2f};"{e}";"{ruw}"\n')
                        w[k] = val / 100 if e == "kPa" and "rail" in k.lower() else val
                        if k in VW_ALIAS:
                            w[VW_ALIAS[k][0]] = val * VW_ALIAS[k][1]
                    n += 1
                ts = time.monotonic() - t0
                rw = w.get("Fuel rail pressure actual", w.get("Fuel rail pressure 0x23"))
                rg = w.get("Fuel rail pressure commanded")
                d = (rw - rg) if (rw is not None and rg is not None) else None
                alarm = ""
                if d is not None and d > DREMPEL_BAR:
                    over_sinds = ts if over_sinds is None else over_sinds
                    if ts - over_sinds >= MIN_S:
                        max_d = max(max_d, d)
                        if not in_periode:
                            perioden += 1
                            in_periode = True
                        alarm = "  \a<<< OVERDRUK"
                        if rw > KRITIEK_BAR:
                            alarm = "  \a\a<<< > 1900 bar: GAS LOS, STOP MET TESTEN"
                else:
                    over_sinds, in_periode = None, False
                rpm = w.get("Engine RPM")
                if rpm is not None and rpm < 100:
                    uit_sinds = ts if uit_sinds is None else uit_sinds
                    if ts - uit_sinds > 15:
                        print("\nMotor uit: loggen gestopt.")
                        break
                else:
                    uit_sinds = None
                fmt = lambda x: "  -  " if x is None else f"{x:5.0f}"  # noqa: E731
                if zet == "alles":
                    bw = w.get("Boost pressure actual", w.get("Intake manifold absolute pressure (na intercooler)",
                               None if w.get("Intake manifold pressure") is None else w["Intake manifold pressure"] * 10))
                    print(f"\r{ts:6.0f}s  tpm {fmt(rpm)}  rail+ {fmt(d)} bar  turbo {fmt(bw)}/"
                          f"{fmt(w.get('Boost pressure commanded'))} mbar{alarm}      ", end="", flush=True)
                elif zet == "lucht":
                    bw = w.get("Boost pressure actual", w.get("Intake manifold absolute pressure (na intercooler)",
                               None if w.get("Intake manifold pressure") is None else w["Intake manifold pressure"] * 10))
                    maf = w.get("Air mass (MAF)", w.get("Air mass (MAF sensor A)"))
                    print(f"\r{ts:6.0f}s  tpm {fmt(rpm)}  turbo {fmt(bw)}/{fmt(w.get('Boost pressure commanded'))} mbar"
                          f"  lucht {fmt(maf)} g/s      ", end="", flush=True)
                else:
                    print(f"\r{ts:6.0f}s  tpm {fmt(rpm)}  rail {fmt(rw)}/{fmt(rg)} bar  verschil {fmt(d)}{alarm}      ",
                          end="", flush=True)
                if n % 20 == 0:
                    f.flush()
            print("\nGestopt.")
        except KeyboardInterrupt:
            print("\nGestopt.")
        finally:
            f.close()

        print(f"\nOpgeslagen: {pad}  ({n} metingen)")
        print("\n=== Snelle diagnose ===")
        if perioden:
            print(f"Raildruk te hoog: {perioden}x, max +{max_d:.0f} bar boven de gevraagde. Past bij P0088.")
            print("Volgorde: doseerklep N290 -> retourleidingen -> railklep N276 -> pomp.")
        elif zet == "lucht":
            print("Turbodruk/luchtmassa: beoordeling in de T5 diag-app.")
        elif "6D" in pids or "116A" in snel_vw:
            if zet == "alles":
                print("Turbodruk/luchtmassa: beoordeling in de T5 diag-app.")
            print("Geen overdruk gezien. Was er een volle trek tot ~4.000 tpm met warme motor?")
        else:
            print("Geen gevraagde raildruk beschikbaar: overdruk niet te beoordelen.")
        print("Dit is een richting op basis van vaste regels, geen zekere diagnose.")
        if depot and n:
            dongle.sluit()
            meta["preset"] = "AIR" if zet == "lucht" else "FUEL"
            upload_met_geduld(depot, meta, pad)
        else:
            print("Volledig rapport: open Depot 79 (Log FUEL/AIR -> CSV importeren) of de T5 diag-app.")
        return 0
    except (ConnectionError, OSError, TimeoutError) as e:
        print(f"\nFout: {e}")
        return 1
    finally:
        dongle.sluit()


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
