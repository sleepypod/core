"""Synthetic piezo-sub captures through the field diagnostic's analysis."""
import base64
import gzip
import json
import os
from pathlib import Path
import importlib.util
import struct
import tempfile
import unittest

import cbor2
import numpy as np

ROOT = Path(__file__).resolve().parents[2]
os.environ['SLEEPYPOD_MODULES_DIR'] = str(ROOT / 'modules')


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


diag = load('piezo_diag', 'scripts/piezo-diag.py')
RNG = np.random.default_rng(7)


def piezo_sub(ts, left, right):
    side = lambda x: {'gain': 405, 'samples': struct.pack(f'<{x.size}H', *np.clip(x, 0, 4095).astype(int))}
    return {'type': 'piezo-sub', 'ts': ts, 'freq': 1000, 'part': 0, 'left': side(left), 'right': side(right)}


def pulse(seconds, bpm, amplitude):
    """A ballistocardiogram-like burst per beat at 1 kHz, plus breathing."""
    t = np.arange(seconds * 1000) / 1000
    beats = np.zeros_like(t)
    for start in np.arange(0, seconds, 60 / bpm):
        i = int(start * 1000)
        burst = beats[i:i + 400]
        burst += np.sin(np.linspace(0, 6 * np.pi, burst.size)) * np.hanning(burst.size)
    return amplitude * beats + 3 * np.sin(2 * np.pi * 0.25 * t)


def write_capture(path, seconds, left_extra=None, cap_left=3000, cap_right=3000, subjects=('rawmem',)):
    with gzip.open(path, 'wt') as f:
        for s in range(seconds):
            sl = slice(s * 1000, (s + 1) * 1000)
            noise = lambda: 2068 + RNG.normal(0, 4, 1000)
            left = noise() + (left_extra[sl] if left_extra is not None else 0)
            for rec in (piezo_sub(1765100000 + s, left, noise()),
                        {'type': 'capSense', 'ts': 1765100000 + s,
                         'left': {'out': cap_left, 'cen': cap_left, 'in': cap_left, 'status': 'good'},
                         'right': {'out': cap_right, 'cen': cap_right, 'in': cap_right, 'status': 'good'}}):
                for prefix in subjects:
                    subject = f'{prefix}.sens.piezo' if rec['type'] == 'piezo-sub' else f'{prefix}.sens.capsense'
                    f.write(json.dumps({'t': 0, 'subject': subject,
                                        'payload': base64.b64encode(cbor2.dumps(rec)).decode()}) + '\n')


class AnalysisTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.out = Path(self.tmp.name)
        write_capture(self.out / 'capture-empty.ndjson.gz', 60)
        write_capture(self.out / 'capture-left.ndjson.gz', 60, left_extra=pulse(60, 66, 40), cap_left=3200)

    def tearDown(self):
        self.tmp.cleanup()

    def analyse(self, phase):
        return diag.analyse_phase(diag.load_capture(self.out / f'capture-{phase}.ndjson.gz'))

    def test_reports_the_firmware_record_shape_and_decoder(self):
        empty = self.analyse('empty')
        self.assertEqual(empty['piezo_types'], ['piezo-sub'])
        self.assertEqual(empty['piezo_subjects'], ['rawmem.sens.piezo'])
        self.assertEqual(empty['piezo_freq'], ['1000'])
        self.assertEqual(empty['decoder'], 'installed, converts to piezo-dual')
        self.assertEqual(empty['left']['raw']['samples_per_record'], 1000)
        self.assertEqual(empty['left']['raw']['gain'], ['405'])
        self.assertEqual(empty['left']['signal']['seconds'], 60.0)

    def test_fallback_conversion_matches_the_installed_decoder(self):
        rec = piezo_sub(1, 2068 + RNG.normal(0, 30, 1000), np.full(1000, 2048.0))
        installed = diag.normalize_piezo_record(rec)
        fallback = diag._fallback_normalize(rec)
        self.assertEqual(fallback['left1'], installed['left1'])
        self.assertEqual(fallback['right1'], installed['right1'])

    def test_a_body_on_the_left_reads_as_a_response_with_its_heart_rate(self):
        phases = {'empty': self.analyse('empty'), 'left': self.analyse('left')}
        left = phases['left']['left']['signal']
        self.assertAlmostEqual(left['heart_rate_bpm'], 66, delta=4)
        self.assertGreater(left['heart_rate_r'], 0.3)
        lines = diag.verdicts(phases)
        self.assertIn('  => piezo RESPONDS to a body', lines)
        self.assertTrue(any("capacitance change vs empty: {'out': 200.0" in line for line in lines))

    def test_a_phase_on_the_pods_other_side_is_read_from_that_side(self):
        # Asked for "right", but the body (and its capacitance) is on the pod's left.
        write_capture(self.out / 'capture-right.ndjson.gz', 60, left_extra=pulse(60, 66, 40), cap_left=3200)
        phases = {'empty': self.analyse('empty'), 'right': self.analyse('right')}
        self.assertEqual(diag.occupied_side(phases['right'], phases['empty']), 'left')
        lines = diag.verdicts(phases)
        self.assertIn("RIGHT phase: capacitance rose on the pod's LEFT side, so this phase is read as LEFT occupied",
                      lines)
        self.assertIn('  => piezo RESPONDS to a body', lines)
        self.assertTrue(any("capacitance change vs empty: {'out': 200.0" in line for line in lines))

    def test_the_asked_side_stands_when_capacitance_does_not_single_one_out(self):
        phases = {'empty': self.analyse('empty'), 'left': self.analyse('left')}
        self.assertEqual(diag.occupied_side(phases['left'], phases['empty']), 'left')
        self.assertIsNone(diag.occupied_side(phases['empty'], phases['empty']))
        write_capture(self.out / 'capture-right.ndjson.gz', 60, cap_left=3200, cap_right=3200)
        both = self.analyse('right')
        self.assertIsNone(diag.occupied_side(both, phases['empty']))
        self.assertFalse(any('phase:' in line for line in diag.verdicts({'empty': phases['empty'], 'right': both})))

    def test_an_empty_bed_shows_no_body_signal(self):
        phases = {'empty': self.analyse('empty'), 'left': self.analyse('empty')}
        self.assertIn('  => piezo shows NO clear body signal', diag.verdicts(phases))

    def test_steady_interference_in_both_phases_is_not_a_body(self):
        hum = 30 * np.sin(2 * np.pi * 5 * np.arange(60_000) / 1000)
        write_capture(self.out / 'capture-empty.ndjson.gz', 60, left_extra=hum)
        write_capture(self.out / 'capture-left.ndjson.gz', 60, left_extra=hum)
        phases = {'empty': self.analyse('empty'), 'left': self.analyse('left')}
        self.assertGreater(phases['left']['left']['signal']['heart_rate_r'], 0.3)
        self.assertIn('  => piezo shows NO clear body signal', diag.verdicts(phases))

    def test_rhythm_without_an_empty_bed_is_not_attributed_to_a_body(self):
        lines = diag.verdicts({'left': self.analyse('left')})
        self.assertIn('  => periodic activity present; capture an empty bed to tell whether it is a body', lines)

    def test_frames_on_both_subject_prefixes_are_counted_once(self):
        write_capture(self.out / 'capture-empty.ndjson.gz', 30, subjects=('raw', 'rawmem'))
        empty = self.analyse('empty')
        self.assertEqual(empty['piezo_subjects'], ['raw.sens.piezo', 'rawmem.sens.piezo'])
        self.assertEqual(empty['left']['signal']['seconds'], 30.0)

    def test_report_is_strict_json_and_reads_a_database_under_an_awkward_path(self):
        import json as _json
        import sqlite3
        db = self.out / 'data #1' / 'biometrics.db'
        db.parent.mkdir()
        conn = sqlite3.connect(db)
        conn.executescript(
            'CREATE TABLE vitals (side TEXT, timestamp INTEGER);'
            'CREATE TABLE calibration_runs (side TEXT, sensor_type TEXT, status TEXT, error_message TEXT,'
            ' quality_score REAL, created_at INTEGER);'
            'CREATE TABLE calibration_profiles (side TEXT, sensor_type TEXT, status TEXT, parameters TEXT,'
            ' quality_score REAL, created_at INTEGER);')
        conn.close()
        self.assertEqual(diag.pipeline_state(str(db))['vitals_last_24h'], {})
        safe = diag._json_safe({'a': [float('nan'), 1.5], 'b': {'c': float('nan')}})
        self.assertEqual(_json.loads(_json.dumps(safe, allow_nan=False)), {'a': [None, 1.5], 'b': {'c': None}})

    def test_a_side_without_samples_is_reported_as_unmeasured(self):
        empty, left = self.analyse('empty'), self.analyse('left')
        left['left']['signal'] = diag.signal_stats([], 'left')
        lines = diag.verdicts({'empty': empty, 'left': left})
        self.assertIn('  => NO usable samples on this side; nothing measured', lines)


if __name__ == '__main__':
    unittest.main()
