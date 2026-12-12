#!/usr/bin/env python3
"""
Guided piezo capture for covers whose heart-rate and breathing data doesn't
show up (first written for Pod 2 covers that send `piezo-sub`).

Run it through `sp-piezo-diag`, which picks the right Python, adds the
regular support bundle and packs everything into one file to send back.

For each phase (empty bed, someone lying on the left, then on the right) it
records every sensor message from NATS, then reports, per side:

  - what the firmware sends: record type, rate, gain, raw sample range;
  - whether the piezo responds to a body: heartbeat-band (1–20 Hz) and
    breathing-band energy against the empty bed, and a heart rate from
    autocorrelation;
  - whether capacitance sees the same person, as a cross-check;
  - whether this install's decoder turns the records into piezo-dual.

It needs nats-py, cbor2 and numpy, which the piezo-processor's environment
already has, so no network access is required. Captures are written under
--out (default /tmp) and never to eMMC.
"""

import argparse
import asyncio
import base64
import gzip
import json
import math
import os
import sqlite3
import struct
import sys
import time
from pathlib import Path
from urllib.parse import quote

import cbor2
import numpy as np

MODULES_DIR = Path(os.environ.get("SLEEPYPOD_MODULES_DIR", "/opt/sleepypod/modules"))
sys.path.insert(0, str(MODULES_DIR))

try:
    from common.dialect import normalize_piezo_record
except ImportError:  # an install from before piezo-sub support
    normalize_piezo_record = None

NATS_SERVER = "nats://127.0.0.1:4222"
SUBJECTS = ("*.sens.>", "*.frz.health")

PHASES = {
    "empty": "Make sure NOBODY is on the bed (pets too). Stay off it until the capture ends.",
    "left": "Lie still on your back on the side the sleepypod app calls LEFT. Breathe normally.",
    "right": "Lie still on your back on the side the sleepypod app calls RIGHT. Breathe normally.",
}
SIDE_HINT = "  Not sure which side that is? Pick one and use the other next; the report reads the side from the capacitance sensors."

# Each heartbeat shows up on a piezo as a short ballistocardiogram burst whose
# energy sits roughly between 1 and 20 Hz; the beat rate is the rhythm of its
# envelope, not a tone in the 1–2 Hz range.
BCG_BAND = (1.0, 20.0)       # Hz
BREATH_BAND = (0.1, 0.6)     # Hz, 6–36 breaths/min
HR_LAGS_BPM = (45, 120)


# ── capture ──────────────────────────────────────────────────────────────────

async def capture(seconds: float, out_path: Path, server: str) -> int:
    import nats

    nc = await nats.connect(server, connect_timeout=5, max_reconnect_attempts=3)
    count = 0
    errors = []
    with gzip.open(out_path, "wt") as out:
        async def handler(msg):
            nonlocal count
            # nats-py only logs callback exceptions, so keep the first one
            # and fail the capture instead of saving a silently short file.
            try:
                out.write(json.dumps({
                    "t": time.time(),
                    "subject": msg.subject,
                    "payload": base64.b64encode(msg.data).decode(),
                }) + "\n")
                count += 1
            except Exception as e:
                errors.append(e)

        for subject in SUBJECTS:
            await nc.subscribe(subject, cb=handler)
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            left = int(end - time.monotonic())
            print(f"\r  recording… {left:3d}s left, {count} messages", end="", flush=True)
            await asyncio.sleep(1)
        print()
        await nc.drain()
    if errors:
        raise RuntimeError(f"could not save {len(errors)} message(s): {errors[0]}")
    return count


def load_capture(path: Path) -> list:
    records = []
    with gzip.open(path, "rt") as f:
        for line in f:
            msg = json.loads(line)
            try:
                rec = cbor2.loads(base64.b64decode(msg["payload"]))
            except Exception:
                continue
            if isinstance(rec, dict):
                rec["_subject"] = msg["subject"]
                records.append(rec)
    return records


# ── analysis ─────────────────────────────────────────────────────────────────

def band_rms(x: np.ndarray, fs: float, band) -> float:
    if x.size < fs * 4:
        return float("nan")
    spec = np.fft.rfft(x - x.mean())
    freqs = np.fft.rfftfreq(x.size, 1 / fs)
    spec[(freqs < band[0]) | (freqs > band[1])] = 0
    return float(np.sqrt(np.mean(np.fft.irfft(spec, x.size) ** 2)))


def band_filter(x: np.ndarray, fs: float, band) -> np.ndarray:
    spec = np.fft.rfft(x - x.mean())
    freqs = np.fft.rfftfreq(x.size, 1 / fs)
    spec[(freqs < band[0]) | (freqs > band[1])] = 0
    return np.fft.irfft(spec, x.size)


def heart_rate(x: np.ndarray, fs: float):
    """Heart rate from the autocorrelation of the BCG band's envelope.

    Returns (bpm, r): r is the normalised autocorrelation at that lag. A real
    pulse on a still sleeper usually gives r above ~0.3; noise stays near 0.
    """
    if x.size < fs * 20:
        return None, None
    # Downsample the envelope to 50 Hz: enough for 45–120 bpm, cheap on the pod.
    env = np.abs(band_filter(x, fs, BCG_BAND))
    step = max(1, int(fs // 50))
    env = env[: env.size - env.size % step].reshape(-1, step).mean(axis=1)
    efs = fs / step
    env = env - env.mean()
    denom = float(np.dot(env, env))
    if denom == 0:
        return None, None
    lo = int(efs * 60 / HR_LAGS_BPM[1])
    hi = int(efs * 60 / HR_LAGS_BPM[0])
    lags = range(max(1, lo - 1), min(hi + 1, env.size - 1) + 1)
    r = {lag: float(np.dot(env[:-lag], env[lag:]) / denom) for lag in lags}
    # Only true peaks count: at the ends of the range the autocorrelation is
    # often just still falling or rising, which isn't a beat period.
    peaks = [lag for lag in lags if lo <= lag <= hi and lag - 1 in r and lag + 1 in r
             and r[lag] >= r[lag - 1] and r[lag] >= r[lag + 1]]
    if not peaks:
        return None, None
    best = max(peaks, key=r.get)
    return round(60 * efs / best, 1), round(r[best], 3)


def breathing_rate(x: np.ndarray, fs: float):
    if x.size < fs * 30:
        return None
    spec = np.abs(np.fft.rfft(x - x.mean()))
    freqs = np.fft.rfftfreq(x.size, 1 / fs)
    mask = (freqs >= BREATH_BAND[0]) & (freqs <= BREATH_BAND[1])
    if not mask.any():
        return None
    return round(float(freqs[mask][np.argmax(spec[mask])]) * 60, 1)


def raw_side_stats(records: list, side: str) -> dict:
    """Stats on what the firmware sent, before any conversion."""
    stats: dict = {"records": 0}
    if not records:
        return stats
    rtype = records[0].get("type")
    values = []
    gains = set()
    for rec in records:
        if rtype == "piezo-sub":
            data = rec.get(side) or {}
            buf = data.get("samples") or b""
            n = len(buf) // 2
            values.append(np.frombuffer(bytes(buf[: n * 2]), dtype="<u2").astype(np.int64))
            gains.add(data.get("gain"))
        else:
            buf = rec.get(f"{side}1") or b""
            n = len(buf) // 4
            values.append(np.frombuffer(bytes(buf[: n * 4]), dtype="<i4").astype(np.int64))
            gains.add(rec.get("gain"))
    per_record_p2p = [int(v.max() - v.min()) for v in values if v.size]
    allv = np.concatenate(values) if values else np.empty(0)
    stats.update({
        "records": len(records),
        "samples_per_record": int(np.median([v.size for v in values])) if values else 0,
        "gain": sorted(str(g) for g in gains),
        "mean": round(float(allv.mean()), 1) if allv.size else None,
        "std": round(float(allv.std()), 2) if allv.size else None,
        "min": int(allv.min()) if allv.size else None,
        "max": int(allv.max()) if allv.size else None,
        "median_record_p2p": int(np.median(per_record_p2p)) if per_record_p2p else None,
    })
    if rtype == "piezo-sub" and allv.size:
        stats["saturated_samples"] = int(((allv == 0) | (allv >= 4095)).sum())
    return stats


def signal_stats(records: list, side: str) -> dict:
    """Body-signal stats on the 500 Hz piezo-dual signal the modules see."""
    chunks = []
    for rec in records:
        buf = rec.get(f"{side}1") or b""
        n = len(buf) // 4
        chunks.append(np.frombuffer(bytes(buf[: n * 4]), dtype="<i4").astype(np.float64))
    x = np.concatenate(chunks) if chunks else np.empty(0)
    fs = 500.0
    bpm, r = heart_rate(x, fs)
    return {
        "seconds": round(x.size / fs, 1),
        "bcg_band_rms": round(band_rms(x, fs, BCG_BAND), 3),
        "breath_band_rms": round(band_rms(x, fs, BREATH_BAND), 3),
        "heart_rate_bpm": bpm,
        "heart_rate_r": r,
        "breathing_rate_bpm": breathing_rate(x, fs),
    }


def capsense_stats(records: list) -> dict:
    out = {}
    for side in ("left", "right"):
        chans: dict = {}
        for rec in records:
            data = rec.get(side)
            if rec.get("type") == "capSense" and isinstance(data, dict):
                for ch in ("out", "cen", "in"):
                    if isinstance(data.get(ch), (int, float)):
                        chans.setdefault(ch, []).append(data[ch])
            elif rec.get("type") == "capSense2" and isinstance(data, dict):
                for i, v in enumerate(data.get("values") or []):
                    if isinstance(v, (int, float)):
                        chans.setdefault(f"ch{i}", []).append(v)
        out[side] = {ch: round(float(np.mean(v)), 1) for ch, v in chans.items()}
    return out


def analyse_phase(records: list) -> dict:
    piezo = [r for r in records if str(r.get("type", "")).startswith("piezo")]
    # Firmware can publish the same frames on raw.* and rawmem.*; pooling both
    # would count every sample twice. Keep the busiest piezo subject.
    piezo_subjects = sorted({r["_subject"] for r in piezo})
    if len(piezo_subjects) > 1:
        busiest = max(piezo_subjects, key=lambda sub: sum(r["_subject"] == sub for r in piezo))
        piezo = [r for r in piezo if r["_subject"] == busiest]
    types = sorted({str(r.get("type")) for r in records})
    piezo_types = sorted({str(r.get("type")) for r in piezo})
    result: dict = {
        "record_types": types,
        "piezo_types": piezo_types,
        "piezo_subjects": piezo_subjects,
        "piezo_subject_used": piezo[0]["_subject"] if piezo else None,
        "piezo_freq": sorted({str(r.get("freq")) for r in piezo}),
        "piezo_part": sorted({str(r.get("part")) for r in piezo if "part" in r}),
        "capsense": capsense_stats(records),
    }
    sens = [r for r in records if r.get("type") == "sensHealth"]
    if sens:
        last = sens[-1]
        result["sensHealth"] = {k: v for k, v in last.items() if k != "_subject" and not isinstance(v, (bytes, bytearray))}
    pumps = [r for r in records if r.get("type") == "frzHealth"]
    if pumps:
        result["frzHealth_last"] = {k: v for k, v in pumps[-1].items() if k != "_subject" and not isinstance(v, (bytes, bytearray))}

    if not piezo:
        result["note"] = "no piezo records in this phase"
        return result

    ts = [r.get("ts") for r in piezo if isinstance(r.get("ts"), (int, float))]
    if len(ts) > 1:
        steps = np.diff(sorted(ts))
        result["ts_step_median_s"] = round(float(np.median(steps)), 3)
        result["ts_gaps_over_2s"] = int((steps > 2).sum())

    converted = piezo
    if piezo[0].get("type") == "piezo-sub":
        if normalize_piezo_record is None:
            result["decoder"] = "missing — this install predates piezo-sub support"
            converted = [_fallback_normalize(r) for r in piezo]
        else:
            converted = [normalize_piezo_record(r) for r in piezo]
            ok = all(c.get("type") == "piezo-dual" for c in converted)
            result["decoder"] = "installed, converts to piezo-dual" if ok else "installed but did NOT convert"
    for side in ("left", "right"):
        result[side] = {
            "raw": raw_side_stats(piezo, side),
            "signal": signal_stats(converted, side),
        }
    return result


def _fallback_normalize(rec: dict) -> dict:
    """Same conversion as common.dialect.normalize_piezo_record, for installs without it."""
    out = {"type": "piezo-dual", "ts": rec.get("ts"), "freq": 500}
    for side in ("left", "right"):
        buf = (rec.get(side) or {}).get("samples") or b""
        n = len(buf) // 2
        n -= n % 2
        raw = struct.unpack(f"<{n}H", bytes(buf[: n * 2]))
        paired = [(raw[i] + raw[i + 1] - 4096) // 2 for i in range(0, n, 2)]
        out[f"{side}1"] = struct.pack(f"<{len(paired)}i", *paired)
    return out


def capsense_delta(phase: dict, empty, side: str) -> dict:
    now = phase.get("capsense", {}).get(side, {})
    base = (empty or {}).get("capsense", {}).get(side, {})
    return {ch: round(now[ch] - base[ch], 1) for ch in now if ch in base}


def occupied_side(phase: dict, empty):
    """The side whose capacitance rose against the empty bed, or None when unclear.

    People disagree on which side is "left" (as you lie in bed, or looking from
    the foot), so the side the user was asked to lie on can be the pod's other
    side. Capacitance sees the body either way.
    """
    change, base = {}, {}
    for side in ("left", "right"):
        delta = capsense_delta(phase, empty, side)
        change[side] = sum(abs(v) for v in delta.values())
        base[side] = sum((empty or {}).get("capsense", {}).get(side, {}).get(ch, 0) for ch in delta)
    side, other = sorted(change, key=change.get, reverse=True)
    if base[side] <= 0 or change[side] < 0.02 * base[side] or change[side] < 1.5 * change[other]:
        return None
    return side


def verdicts(phases: dict) -> list:
    lines = []
    empty = phases.get("empty")
    for asked in ("left", "right"):
        phase = phases.get(asked)
        if not phase:
            continue
        if "left" not in phase:
            lines.append(f"{asked.upper()} occupied: no piezo records captured")
            continue
        occupied = occupied_side(phase, empty) or asked
        if occupied != asked:
            lines.append(
                f"{asked.upper()} phase: capacitance rose on the pod's {occupied.upper()} side, "
                f"so this phase is read as {occupied.upper()} occupied")
        sig = phase[occupied]["signal"]
        base = empty[occupied]["signal"] if empty and occupied in empty else None
        ratio = None
        if base and base["bcg_band_rms"] > 0 and not math.isnan(sig["bcg_band_rms"]):
            ratio = sig["bcg_band_rms"] / base["bcg_band_rms"]
        cap_delta = capsense_delta(phase, empty, occupied)
        r_now = sig["heart_rate_r"] or 0
        r_base = (base or {}).get("heart_rate_r") or 0
        lines.append(
            f"{occupied.upper()} occupied: heartbeat-band energy x{ratio:.2f} vs empty" if ratio is not None
            else f"{occupied.upper()} occupied: no empty-bed baseline")
        lines.append(
            f"  heart rate {sig['heart_rate_bpm']} bpm (r={sig['heart_rate_r']}, empty bed r={r_base or 'n/a'}), "
            f"breathing {sig['breathing_rate_bpm']} /min")
        lines.append(f"  capacitance change vs empty: {cap_delta or 'n/a'}")
        if not sig["seconds"]:
            lines.append("  => NO usable samples on this side; nothing measured")
        elif ratio is None:
            # Steady interference (a pump, mains hum) is periodic too, so a
            # rhythm means nothing without an empty bed to compare against.
            periodic = "periodic activity present" if r_now >= 0.3 else "no periodic activity"
            lines.append(f"  => {periodic}; capture an empty bed to tell whether it is a body")
        elif ratio >= 2 or (r_now >= 0.3 and r_now - r_base >= 0.2):
            lines.append("  => piezo RESPONDS to a body")
        else:
            lines.append("  => piezo shows NO clear body signal")
    return lines


# ── pipeline state ───────────────────────────────────────────────────────────

def pipeline_state(db_path: str) -> dict:
    state: dict = {"db": db_path}
    try:
        # Quote the path: a custom data directory may contain URI characters
        # such as "#" or "?", which would otherwise drop "mode=ro".
        conn = sqlite3.connect(f"file:{quote(db_path)}?mode=ro", uri=True, timeout=5)
    except Exception as e:
        state["error"] = str(e)
        return state
    try:
        since = int(time.time()) - 24 * 3600
        state["vitals_last_24h"] = dict(conn.execute(
            "SELECT side, COUNT(*) FROM vitals WHERE timestamp > ? GROUP BY side", (since,)).fetchall())
        state["piezo_calibration_runs"] = [
            dict(zip(("side", "status", "error", "quality", "created_at"), row))
            for row in conn.execute(
                "SELECT side, status, error_message, quality_score, created_at FROM calibration_runs "
                "WHERE sensor_type = 'piezo' ORDER BY created_at DESC LIMIT 6").fetchall()]
        state["piezo_calibration_profiles"] = [
            dict(zip(("side", "status", "parameters", "quality", "created_at"), row))
            for row in conn.execute(
                "SELECT side, status, parameters, quality_score, created_at FROM calibration_profiles "
                "WHERE sensor_type = 'piezo'").fetchall()]
    except Exception as e:
        state["error"] = str(e)
    finally:
        conn.close()
    return state


def _json_safe(value):
    """NaN (a side too short to measure) as null, so report.json stays valid JSON."""
    if isinstance(value, float) and math.isnan(value):
        return None
    if isinstance(value, dict):
        return {k: _json_safe(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_json_safe(v) for v in value]
    return value


# ── main ─────────────────────────────────────────────────────────────────────

def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default="/tmp/piezo-diag", help="directory for captures and the report")
    ap.add_argument("--phases", default="empty,left,right", help="comma-separated: empty,left,right")
    ap.add_argument("--seconds", type=int, default=90, help="seconds per phase (default 90)")
    ap.add_argument("--no-prompt", action="store_true", help="don't wait for Enter between phases")
    ap.add_argument("--server", default=NATS_SERVER)
    ap.add_argument("--db", default=os.environ.get("BIOMETRICS_DB_PATH", "/persistent/sleepypod-data/biometrics.db"))
    ap.add_argument("--analyse-only", action="store_true", help="re-analyse captures already in --out")
    args = ap.parse_args()

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    phases = [p.strip() for p in args.phases.split(",") if p.strip()]
    unknown = [p for p in phases if p not in PHASES]
    if unknown:
        ap.error(f"unknown phase(s): {', '.join(unknown)}")

    if not args.analyse_only:
        for i, phase in enumerate(phases, 1):
            print(f"\n[{i}/{len(phases)}] {phase.upper()}: {PHASES[phase]}")
            if phase != "empty":
                print(SIDE_HINT)
            if args.no_prompt:
                print("  starting in 15 s…")
                time.sleep(15)
            else:
                input("  Press Enter when ready… ")
                print("  settling for 10 s…")
                time.sleep(10)
            path = out / f"capture-{phase}.ndjson.gz"
            try:
                n = asyncio.run(capture(args.seconds, path, args.server))
            except Exception as e:
                print(f"  capture failed: {e}", file=sys.stderr)
                return 1
            print(f"  saved {n} messages")

    results = {}
    for phase in phases:
        path = out / f"capture-{phase}.ndjson.gz"
        if path.exists():
            results[phase] = analyse_phase(load_capture(path))

    report = {
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "decoder_installed": normalize_piezo_record is not None,
        "phases": results,
        "occupied_side_by_capacitance": {
            phase: occupied_side(res, results.get("empty")) for phase, res in results.items() if phase != "empty"},
        "verdicts": verdicts(results),
        "pipeline": pipeline_state(args.db),
    }
    (out / "report.json").write_text(json.dumps(_json_safe(report), indent=2, default=str, allow_nan=False))

    print("\n── summary ──")
    for phase, res in results.items():
        print(f"{phase}: piezo {res.get('piezo_types')} on {res.get('piezo_subjects')} "
              f"freq {res.get('piezo_freq')}; decoder: {res.get('decoder', 'n/a')}")
    for line in report["verdicts"]:
        print(line)
    pipe = report["pipeline"]
    print(f"vitals rows in the last 24 h: {pipe.get('vitals_last_24h', pipe.get('error'))}")
    for run in pipe.get("piezo_calibration_runs", [])[:2]:
        print(f"last piezo calibration ({run['side']}): {run['status']} {run['error'] or ''}")
    print(f"\nfull report: {out / 'report.json'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
