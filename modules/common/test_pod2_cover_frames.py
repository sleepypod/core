"""Field frames from a Pod 3 hub + Pod 2 cover through the module-side decoders.

The payloads live in src/streaming/tests/fixtures/natsFramesPod2Cover.json and
are shared with the app's decoder tests (pod2CoverFrames.test.ts), so both
sides are pinned to the same bytes.
"""
import base64
import json
import struct
from pathlib import Path

import cbor2

from common.dialect import KNOWN_RECORD_TYPES, NO_SENSOR_INT, normalize_bed_temp, normalize_piezo_record

FIXTURES = json.loads(
    (Path(__file__).resolve().parents[2] / "src/streaming/tests/fixtures/natsFramesPod2Cover.json").read_text())
CAP_SENSE = FIXTURES["capSenseEmpty"] + FIXTURES["capSenseRightOccupied"] + FIXTURES["capSenseLeftOccupied"]


def decode(entry: dict) -> dict:
    return cbor2.loads(base64.b64decode(entry["payloadB64"]))


def samples(buf: bytes) -> list:
    return list(struct.unpack(f"<{len(buf) // 4}i", buf))


class TestWireShapes:
    def test_every_record_type_is_known_to_the_modules(self):
        entries = (FIXTURES["piezoSub"] + FIXTURES["bedTemp"] + FIXTURES["sensHealth"]
                   + FIXTURES["frzHealth"] + CAP_SENSE)
        assert {decode(e)["type"] for e in entries} == {"piezo-sub", "bedTemp", "sensHealth", "frzHealth", "capSense"}
        assert {decode(e)["type"] for e in entries} <= KNOWN_RECORD_TYPES

    def test_non_piezo_payloads_decode_to_their_recorded_values(self):
        for entry in FIXTURES["bedTemp"] + FIXTURES["sensHealth"] + FIXTURES["frzHealth"] + CAP_SENSE:
            assert decode(entry) == entry["decoded"]

    def test_piezo_sub_is_one_kilohertz_uint16_per_side(self):
        for entry in FIXTURES["piezoSub"]:
            rec = decode(entry)
            assert (rec["freq"], rec["part"]) == (1000, 0)
            for side in ("left", "right"):
                assert rec[side]["gain"] == 405
                assert len(rec[side]["samples"]) == 2000
                raw = struct.unpack("<1000H", rec[side]["samples"])
                assert (min(raw), max(raw)) == (entry["decoded"][side]["min"], entry["decoded"][side]["max"])


class TestPiezoConversion:
    def test_converts_to_the_samples_the_app_decoder_produces(self):
        dual = normalize_piezo_record(decode(FIXTURES["piezoSub"][0]))
        assert (dual["type"], dual["freq"], dual["source"]) == ("piezo-dual", 500, "piezo-sub")
        assert dual["sourceGain"] == {"left": 405, "right": 405}
        assert samples(dual["left1"]) == FIXTURES["expectedPiezoDual"]["left1"]
        assert samples(dual["right1"]) == FIXTURES["expectedPiezoDual"]["right1"]
        assert "left2" not in dual and "right2" not in dual

    def test_consecutive_records_keep_one_baseline(self):
        a, b = (normalize_piezo_record(decode(e)) for e in FIXTURES["piezoSub"])
        assert b["ts"] == a["ts"] + 1
        # The dead left channel is flat ADC noise: both records sit on the same counts.
        assert len(set(samples(a["left1"]) + samples(b["left1"]))) <= 4


class TestBedTemp:
    def test_ambient_and_humidity_survive_while_every_bed_zone_is_dropped(self):
        for entry in FIXTURES["bedTemp"]:
            rec = decode(entry)
            assert set(rec["left"].values()) == set(rec["right"].values()) == {NO_SENSOR_INT}
            row = normalize_bed_temp(rec)
            assert (row["ambient_temp"], row["mcu_temp"], row["humidity"]) == (rec["amb"], rec["mcu"], rec["hu"])
            zones = [row[f"{side}_{zone}_temp"] for side in ("left", "right") for zone in ("outer", "center", "inner")]
            assert zones == [None] * 6
