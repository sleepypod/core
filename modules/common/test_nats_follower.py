"""Tests for the NATS frame source (common.nats_follower).

These run on a developer machine / CI without nats-py installed: NatsFollower
lazy-imports nats only inside its background thread, so the probe, decode,
queue, and source-selection paths are all exercised without a live server.

The decode tests run the real captured payloads (common.nats_capture_fixtures)
through NatsFollower's decode path and assert the yielded dicts satisfy the
existing parsers — exactly the contract the .RAW path already relies on.
"""

import asyncio
import base64
import socket
import sqlite3
import struct
import threading
import time
from types import SimpleNamespace

import cbor2
import pytest

from common.nats_follower import (
    NATS_SENSOR_SUBJECTS,
    NATS_SUBJECT_PREFIXES,
    NatsFollower,
    NatsFollowerError,
    NatsRecordBuffer,
    create_follower,
    nats_reachable,
    subject_prefixes,
    wait_for_nats,
)
from common.raw_follower import RawFileFollower
from common.dialect import normalize_bed_temp
from common.nats_capture_fixtures import CAPTURE_FIXTURES


def _payload(subject: str) -> bytes:
    return base64.b64decode(CAPTURE_FIXTURES[subject]["payload_b64"])


# Every committed fixture is a single-map sensor subject. raw.log is outside
# the raw.sens.>/raw.frz.> subscription and intentionally not committed.
SENSOR_SUBJECTS = list(CAPTURE_FIXTURES)


@pytest.fixture(autouse=True)
def _no_pod_settings(tmp_path, monkeypatch):
    """Keep followers on auto unless a test provides a settings db."""
    monkeypatch.setenv("DATABASE_URL", f"file:{tmp_path / 'absent.db'}")


# ---------------------------------------------------------------------------
# Layer-2 reachability probe
# ---------------------------------------------------------------------------

class _FakeServer:
    """Minimal TCP server; optionally greets like NATS with an INFO line."""

    def __init__(self, greeting):
        self._greeting = greeting
        self._sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._sock.bind(("127.0.0.1", 0))
        self._sock.listen(1)
        self.port = self._sock.getsockname()[1]
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()

    def _serve(self):
        try:
            conn, _ = self._sock.accept()
            chunks = self._greeting if isinstance(self._greeting, list) else [self._greeting]
            for chunk in chunks:
                if chunk:
                    conn.sendall(chunk)
                    time.sleep(0.01)
            time.sleep(0.2)
            conn.close()
        except OSError:
            pass

    def close(self):
        try:
            self._sock.close()
        except OSError:
            pass


class TestNatsReachable:
    def test_info_greeting_is_reachable(self):
        srv = _FakeServer(b"INFO {\"server_id\":\"x\"}\r\n")
        try:
            assert nats_reachable("127.0.0.1", srv.port, timeout=1.0) is True
        finally:
            srv.close()

    def test_fragmented_info_greeting_is_reachable(self):
        srv = _FakeServer([b"IN", b"FO ", b'{"server_id":"x"}', b"\r\n"])
        try:
            assert nats_reachable("127.0.0.1", srv.port, timeout=1.0) is True
        finally:
            srv.close()

    def test_silent_socket_is_not_reachable(self):
        # Accepts the connection but never sends INFO — recv times out.
        srv = _FakeServer(b"")
        try:
            assert nats_reachable("127.0.0.1", srv.port, timeout=0.3) is False
        finally:
            srv.close()

    def test_connection_refused_is_not_reachable(self):
        # Bind then close to get a definitely-free port.
        s = socket.socket()
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
        s.close()
        assert nats_reachable("127.0.0.1", port, timeout=0.3) is False


class TestWaitForNats:
    def test_returns_true_when_reachable(self, monkeypatch):
        monkeypatch.setattr("common.nats_follower.nats_reachable",
                            lambda *a, **k: True)
        ev = threading.Event()
        assert wait_for_nats(ev, grace_seconds=5.0) is True

    def test_returns_false_after_grace_window(self, monkeypatch):
        monkeypatch.setattr("common.nats_follower.nats_reachable",
                            lambda *a, **k: False)
        ev = threading.Event()
        assert wait_for_nats(ev, grace_seconds=0.0) is False

    def test_returns_false_on_shutdown(self, monkeypatch):
        monkeypatch.setattr("common.nats_follower.nats_reachable",
                            lambda *a, **k: False)
        ev = threading.Event()
        ev.set()
        assert wait_for_nats(ev, grace_seconds=60.0) is False


# ---------------------------------------------------------------------------
# CBOR decode path
# ---------------------------------------------------------------------------

class TestDecodePath:
    def test_sensor_fixtures_are_present(self):
        assert SENSOR_SUBJECTS
        assert {'raw.sens.bedtemp', 'raw.frz.temp'} <= set(SENSOR_SUBJECTS)

    def _follower(self):
        return NatsFollower(threading.Event())

    @pytest.mark.parametrize("subject", SENSOR_SUBJECTS)
    def test_every_sensor_fixture_decodes_to_its_type(self, subject):
        f = self._follower()
        rec = f._handle_payload(_payload(subject))
        assert isinstance(rec, dict)
        assert rec["type"] == CAPTURE_FIXTURES[subject]["type"]
        # Decoded record was enqueued for the generator to hand out.
        assert f._queue.qsize() == 1

    def test_raw_log_is_excluded_from_sensor_fixtures(self):
        assert "raw.log" not in SENSOR_SUBJECTS

    def test_malformed_payload_is_dropped_and_counted(self):
        f = self._follower()
        assert f._handle_payload(b"\xff\xff not cbor \x00") is None
        assert f._decode_failures == 1
        assert f._queue.qsize() == 0

    def test_capsense_fixture_has_pod3_channel_dialect(self):
        rec = self._follower()._handle_payload(_payload("raw.sens.capsense"))
        for side in ("left", "right"):
            data = rec[side]
            # Pod 3 dialect: flat int channels the sleep-detector reads directly.
            assert all(isinstance(data[ch], int) for ch in ("out", "cen", "in"))
            assert data["status"] == "good"

    def test_piezo_fixture_yields_500_int32_samples_per_channel(self):
        rec = self._follower()._handle_payload(_payload("raw.sens.piezo"))
        assert rec["freq"] == 500
        for ch in ("left1", "right1"):
            buf = rec[ch]
            assert isinstance(buf, (bytes, bytearray))
            assert len(buf) == 2000  # 500 little-endian int32 = 1 s at 500 Hz
            samples = struct.unpack("<500i", bytes(buf))
            assert len(samples) == 500

    def test_piezo_sub_is_handed_out_as_piezo_dual(self):
        samples = struct.pack("<1000H", *([2068] * 1000))
        payload = cbor2.dumps({
            "type": "piezo-sub", "ts": 1765100000, "freq": 1000, "part": 0,
            "left": {"gain": 405, "samples": samples},
            "right": {"gain": 405, "samples": samples},
        })
        # The Pod 2 cover firmware only publishes rawmem.*. No fallback grace:
        # it is measured from a monotonic clock that starts near zero on a
        # freshly booted runner, which would drop this message.
        f = NatsFollower(threading.Event(), fallback_grace_seconds=0)
        rec = f._handle_payload(payload, "rawmem.sens.piezo")
        assert rec["type"] == "piezo-dual"
        assert rec["source"] == "piezo-sub"
        assert struct.unpack("<500i", rec["right1"]) == (20,) * 500
        assert f._queue.get_nowait() is rec

    def test_bedtemp_fixture_normalizes_through_dialect(self):
        rec = self._follower()._handle_payload(_payload("raw.sens.bedtemp"))
        canonical = normalize_bed_temp(rec)
        assert canonical is not None
        # v1 integer centidegrees pass straight through the normalizer.
        assert isinstance(canonical["ambient_temp"], int)
        assert isinstance(canonical["left_outer_temp"], int)

    def test_frztemp_fixture_matches_freezer_writer_shape(self):
        rec = self._follower()._handle_payload(_payload("raw.frz.temp"))
        assert rec["type"] == "frzTemp"
        for key in ("left", "right", "amb", "hs"):
            assert isinstance(rec[key], int)


@pytest.mark.parametrize("prefix", ["raw", "rawmem"])
def test_follower_receives_sensor_and_freezer_records(prefix):
    messages = {
        f"{prefix}.sens.piezo": _payload("raw.sens.piezo"),
        f"{prefix}.sens.bedtemp": _payload("raw.sens.bedtemp"),
        f"{prefix}.frz.health": _payload("raw.frz.health"),
        f"{prefix}.log": b"not a sensor record",
    }

    async def subscribe(pattern, *, cb):
        for subject, data in messages.items():
            if subject.startswith(pattern.removesuffix(">")):
                await cb(SimpleNamespace(subject=subject, data=data))

    async def close():
        pass

    async def connect(*args, **kwargs):
        return SimpleNamespace(subscribe=subscribe, close=close)

    shutdown = threading.Event()
    shutdown.set()  # Return after subscribing and delivering the fixtures.
    follower = NatsFollower(shutdown, fallback_grace_seconds=0)
    asyncio.run(follower._connect_and_run(SimpleNamespace(connect=connect)))

    assert follower._queue.qsize() == 3
    assert {follower._queue.get_nowait()["type"] for _ in range(3)} == {
        "piezo-dual", "bedTemp", "frzHealth",
    }
    assert follower._decode_failures == 0
    assert set(follower._sources.values()) == {prefix}


def test_follower_holds_fallback_prefix_during_startup_grace():
    follower = NatsFollower(threading.Event())
    follower._subscribed_monotonic = time.monotonic()
    assert follower._handle_payload(_payload("raw.sens.bedtemp"), "rawmem.sens.bedtemp") is None
    assert follower._handle_payload(_payload("raw.sens.bedtemp"), "raw.sens.bedtemp")
    assert follower._sources == {"sens.bedtemp": "raw"}
    assert follower._ignored == 1


def test_follower_feeds_each_subject_from_raw_first_then_rawmem():
    follower = NatsFollower(threading.Event(), fallback_grace_seconds=0)
    assert follower._handle_payload(_payload("raw.sens.bedtemp"), "raw.sens.bedtemp")
    assert follower._handle_payload(_payload("raw.sens.bedtemp"), "rawmem.sens.bedtemp") is None
    assert follower._handle_payload(_payload("raw.frz.health"), "rawmem.frz.health")

    assert follower._sources == {"sens.bedtemp": "raw", "frz.health": "rawmem"}
    assert follower._queue.qsize() == 2
    assert follower._ignored == 1


def test_follower_hands_subject_back_to_raw():
    follower = NatsFollower(threading.Event(), fallback_grace_seconds=0)
    assert follower._handle_payload(_payload("raw.sens.bedtemp"), "rawmem.sens.bedtemp")
    assert follower._handle_payload(_payload("raw.sens.bedtemp"), "raw.sens.bedtemp")
    assert follower._handle_payload(_payload("raw.sens.bedtemp"), "rawmem.sens.bedtemp") is None
    assert follower._sources == {"sens.bedtemp": "raw"}


def test_follower_lets_rawmem_take_over_when_raw_goes_silent():
    follower = NatsFollower(threading.Event(), fallback_grace_seconds=0)
    assert follower._handle_payload(_payload("raw.sens.bedtemp"), "raw.sens.bedtemp")
    assert follower._handle_payload(_payload("raw.sens.bedtemp"), "rawmem.sens.bedtemp") is None
    assert follower._handle_payload(_payload("raw.sens.bedtemp"), "rawmem.sens.bedtemp") is None

    follower._owner_last_monotonic["sens.bedtemp"] -= 61
    assert follower._handle_payload(_payload("raw.sens.bedtemp"), "rawmem.sens.bedtemp")
    assert follower._sources == {"sens.bedtemp": "rawmem"}
    assert follower._ignored == 2


def _settings_db(tmp_path, prefix="unset", column=True):
    path = tmp_path / "sleepypod.db"
    conn = sqlite3.connect(path)
    if column:
        conn.execute("CREATE TABLE device_settings (id INTEGER PRIMARY KEY, nats_subject_prefix TEXT)")
        if prefix != "unset":
            conn.execute("INSERT INTO device_settings VALUES (1, ?)", (prefix,))
    else:
        conn.execute("CREATE TABLE device_settings (id INTEGER PRIMARY KEY, bed_mode TEXT)")
        conn.execute("INSERT INTO device_settings VALUES (1, 'two')")
    conn.commit()
    conn.close()
    return path


def test_subject_prefixes_default_to_auto_without_a_settings_db(tmp_path):
    assert subject_prefixes(tmp_path / "absent.db") == NATS_SUBJECT_PREFIXES


def test_subject_prefixes_read_auto_on_an_older_schema(tmp_path):
    assert subject_prefixes(_settings_db(tmp_path, column=False)) == NATS_SUBJECT_PREFIXES


@pytest.mark.parametrize("stored", [None, "unset"])
def test_subject_prefixes_read_auto_when_unset(tmp_path, stored):
    assert subject_prefixes(_settings_db(tmp_path, stored)) == NATS_SUBJECT_PREFIXES


def test_subject_prefixes_read_a_pinned_prefix(tmp_path):
    assert subject_prefixes(_settings_db(tmp_path, "rawmem")) == ("rawmem",)


@pytest.mark.parametrize("stored", ["raw.sens", "*", ">", "", "raw mem", "x" * 33])
def test_subject_prefixes_ignore_an_invalid_pin(tmp_path, stored):
    assert subject_prefixes(_settings_db(tmp_path, stored)) == NATS_SUBJECT_PREFIXES


def test_subject_prefixes_read_auto_when_the_db_is_unreadable(tmp_path):
    path = tmp_path / "sleepypod.db"
    path.write_bytes(b"not a sqlite database" * 100)
    assert subject_prefixes(path) == NATS_SUBJECT_PREFIXES


def test_follower_reads_the_pinned_prefix_from_database_url(tmp_path, monkeypatch):
    monkeypatch.setenv("DATABASE_URL", f"file:{_settings_db(tmp_path, 'rawmem')}")
    follower = NatsFollower(threading.Event())
    assert follower._subjects == ("rawmem.sens.>", "rawmem.frz.>")


def test_follower_defaults_to_both_prefixes():
    assert NatsFollower(threading.Event())._subjects == NATS_SENSOR_SUBJECTS


def test_pinned_follower_feeds_its_prefix_without_a_startup_grace():
    follower = NatsFollower(threading.Event(), prefixes=("rawmem",))
    follower._subscribed_monotonic = time.monotonic()
    assert follower._handle_payload(_payload("raw.sens.bedtemp"), "rawmem.sens.bedtemp")
    assert follower._sources == {"sens.bedtemp": "rawmem"}
    assert follower._ignored == 0


def test_record_buffer_passes_prefixes_through():
    buf = NatsRecordBuffer(threading.Event(), prefixes=("custom",))
    assert buf._follower._subjects == ("custom.sens.>", "custom.frz.>")


def test_undecodable_raw_message_does_not_claim_subject():
    follower = NatsFollower(threading.Event(), fallback_grace_seconds=0)
    assert follower._handle_payload(b"\xff not cbor", "raw.sens.bedtemp") is None
    assert follower._handle_payload(_payload("raw.sens.bedtemp"), "rawmem.sens.bedtemp")
    assert follower._sources == {"sens.bedtemp": "rawmem"}


# ---------------------------------------------------------------------------
# Bounded queue — drop-oldest semantics
# ---------------------------------------------------------------------------

class TestOfferDropOldest:
    def test_full_queue_drops_oldest(self):
        f = NatsFollower(threading.Event(), queue_maxsize=2)
        f._offer({"n": 1})
        f._offer({"n": 2})
        f._offer({"n": 3})  # overflows — oldest ({"n": 1}) is dropped
        assert f._dropped == 1
        assert f._queue.get_nowait() == {"n": 2}
        assert f._queue.get_nowait() == {"n": 3}


# ---------------------------------------------------------------------------
# Generator lifecycle
# ---------------------------------------------------------------------------

class TestReadRecords:
    def test_yields_records_then_raises_on_fatal(self):
        from common.nats_follower import _FATAL
        f = NatsFollower(threading.Event())
        f._started = True  # skip the background thread; feed the queue directly
        f._offer({"type": "capSense", "n": 1})
        f._offer({"type": "capSense", "n": 2})
        f._offer(_FATAL)

        gen = f.read_records()
        assert next(gen)["n"] == 1
        assert next(gen)["n"] == 2
        with pytest.raises(NatsFollowerError):
            next(gen)

    def test_shutdown_stops_the_generator(self):
        ev = threading.Event()
        f = NatsFollower(ev)
        f._started = True
        ev.set()
        assert list(f.read_records()) == []


# ---------------------------------------------------------------------------
# Source selection
# ---------------------------------------------------------------------------

class TestCreateFollower:
    def test_selects_nats_when_reachable(self, monkeypatch, tmp_path):
        monkeypatch.setattr("common.nats_follower.nats_reachable",
                            lambda *a, **k: True)
        src = create_follower(tmp_path, threading.Event(), poll_interval=0.01)
        assert isinstance(src, NatsFollower)

    def test_falls_back_to_raw_when_unreachable(self, monkeypatch, tmp_path):
        monkeypatch.setattr("common.nats_follower.nats_reachable",
                            lambda *a, **k: False)
        src = create_follower(tmp_path, threading.Event(),
                              poll_interval=0.01, grace_seconds=0.0)
        assert isinstance(src, RawFileFollower)


# ---------------------------------------------------------------------------
# Calibrator live buffer
# ---------------------------------------------------------------------------

class TestNatsRecordBuffer:
    def test_accumulates_by_type_and_snapshots(self):
        buf = NatsRecordBuffer(threading.Event())
        # Drive the drain body directly by appending as _drain would.
        for _ in range(3):
            buf._buffers["capSense"].append({"type": "capSense"})
        buf._buffers["piezo-dual"].append({"type": "piezo-dual"})
        snap = buf.snapshot()
        assert len(snap["capSense"]) == 3
        assert len(snap["piezo-dual"]) == 1
        assert buf.total() == 4

    def test_maxlen_bounds_retention_to_newest(self):
        buf = NatsRecordBuffer(threading.Event(),
                               maxlen={"capSense": 2})
        for i in range(5):
            buf._buffers["capSense"].append({"type": "capSense", "i": i})
        snap = buf.snapshot()
        assert [r["i"] for r in snap["capSense"]] == [3, 4]

class TestCollectorFailures:
    def test_fatal_survives_queue_overwrite(self):
        from common.nats_follower import _FATAL, NatsFollowerError
        follower = NatsFollower(threading.Event(), queue_maxsize=1)
        follower._started = True
        follower._offer(_FATAL)
        follower._offer({'type': 'capSense'})
        gen = follower.read_records()
        assert next(gen) == {'type': 'capSense'}
        with pytest.raises(NatsFollowerError):
            next(gen)

    @pytest.mark.parametrize('failure', [RuntimeError('collector failed'), None])
    def test_collector_terminal_conditions_are_fatal(self, failure):
        from common.nats_follower import NatsFollowerError
        buf = NatsRecordBuffer(threading.Event())
        def records():
            if failure:
                raise failure
            yield from ()
        buf._follower.read_records = records
        buf._drain()
        with pytest.raises(NatsFollowerError):
            buf.raise_if_fatal()

    def test_drain_routes_valid_records_and_retains_default_limits(self):
        shutdown = threading.Event()
        buf = NatsRecordBuffer(shutdown, maxlen={'capSense': 2})
        def records():
            yield None
            yield {'type': []}
            yield {'type': {}}
            yield {'type': 'unknown'}
            for i in range(4):
                yield {'type': 'capSense', 'i': i}
            yield {'type': 'piezo-dual'}
            shutdown.set()
        buf._follower.read_records = records
        buf._drain()
        buf.raise_if_fatal()
        snap = buf.snapshot()
        assert [r['i'] for r in snap['capSense']] == [2, 3]
        assert snap['piezo-dual'] == [{'type': 'piezo-dual'}]
        assert buf.total() == 3


def test_poll_callback_runs_while_nats_queue_idle(monkeypatch):
    import queue
    ev = threading.Event()
    follower = NatsFollower(ev)
    follower._started = True
    calls = []

    def poll():
        calls.append(threading.get_ident())
        if len(calls) == 2:
            ev.set()

    def empty(**kwargs):
        raise queue.Empty

    monkeypatch.setattr(follower._queue, "get", empty)
    assert list(follower.read_records(on_poll=poll)) == []
    assert calls == [threading.get_ident()] * 2
