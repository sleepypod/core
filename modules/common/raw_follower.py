"""
Shared RAW file follower for SleepyPod biometrics modules.

Tails the newest .RAW file in a directory, yielding decoded CBOR records
as they are appended by the hardware daemon.
"""

import time
import logging
from pathlib import Path
from typing import Optional

import cbor2

from common.cbor_raw import read_raw_record
from common.dialect import normalize_piezo_record

log = logging.getLogger(__name__)

MAX_CONSECUTIVE_FAILURES = 5
# When recovering from corruption, scan forward up to this many bytes looking
# for the next valid CBOR outer map header (0xa2). Bounds the recovery time on
# large corrupt regions without stalling for minutes (#325).
CORRUPTION_SCAN_CHUNK = 4096
RAW_RECORD_MAGIC = 0xa2  # outer map header for {seq, data} CBOR record


def _safe_mtime(p: Path) -> float:
    """Return mtime, or 0.0 if the file was deleted between glob and stat."""
    try:
        return p.stat().st_mtime
    except FileNotFoundError:
        return 0.0


class RawFileFollower:
    """Follow the newest .RAW file, yielding decoded CBOR records.

    Args:
        data_dir: Directory containing .RAW files.
        shutdown_event: A threading.Event that signals shutdown.
        poll_interval: Seconds to sleep when no new data is available.
    """

    def __init__(self, data_dir: Path, shutdown_event, poll_interval: float = 0.01):
        self.data_dir = data_dir
        self._shutdown = shutdown_event
        self._poll_interval = poll_interval
        self._file = None
        self._path = None
        self._last_pos = 0
        self._consecutive_failures = 0

    def _find_latest(self) -> Optional[Path]:
        # SEQNO.RAW is a firmware metadata file, not sensor data (see #246)
        candidates = [p for p in self.data_dir.glob("*.RAW")
                      if p.name != "SEQNO.RAW" and _safe_mtime(p) > 0]
        candidates.sort(key=_safe_mtime, reverse=True)
        return candidates[0] if candidates else None

    def _scan_for_next_magic(self, start: int) -> int:
        """Scan forward from *start+1* for the next CBOR outer-map magic byte.

        Returns the offset of the next 0xa2 within the next CORRUPTION_SCAN_CHUNK
        bytes, or start+CORRUPTION_SCAN_CHUNK if none is found. Bounds recovery
        time on corrupt regions — scanning 4 KiB takes one poll cycle instead
        of ~400 seconds of 1-byte-per-100-ms advances (#325).
        """
        if self._file is None:
            return start + 1
        try:
            self._file.seek(start + 1)
            chunk = self._file.read(CORRUPTION_SCAN_CHUNK)
        except OSError:
            return start + 1
        if not chunk:
            return start + 1
        idx = chunk.find(bytes([RAW_RECORD_MAGIC]))
        if idx >= 0:
            return start + 1 + idx
        return start + 1 + len(chunk)

    def read_records(self, on_poll=None):
        """Yield records; call optional on_poll on the reader thread even while idle."""
        while not self._shutdown.is_set():
            if on_poll is not None:
                on_poll()
                if self._shutdown.is_set():
                    break
            latest = self._find_latest()
            if latest is None:
                time.sleep(1)
                continue

            if latest != self._path:
                # Open before closing the old handle: the file can rotate
                # away between _find_latest() and open(), and an unhandled
                # FileNotFoundError here used to kill the whole module.
                try:
                    new_file = open(latest, "rb")
                except OSError as e:
                    log.warning("RAW file %s vanished before open (%s); retrying",
                                latest.name, e)
                    time.sleep(self._poll_interval)
                    continue
                log.info("Switched to RAW file: %s", latest.name)
                if self._file:
                    self._file.close()
                self._file = new_file
                self._path = latest
                self._last_pos = 0
                self._consecutive_failures = 0

            try:
                data_bytes = read_raw_record(self._file)
                if data_bytes is None:
                    self._last_pos = self._file.tell()
                    self._consecutive_failures = 0
                    continue  # empty placeholder record
                inner = cbor2.loads(data_bytes)
                self._last_pos = self._file.tell()
                self._consecutive_failures = 0
                yield normalize_piezo_record(inner) if isinstance(inner, dict) else inner
            except (ValueError, cbor2.CBORDecodeError, OSError) as e:
                self._consecutive_failures += 1
                if self._consecutive_failures >= MAX_CONSECUTIVE_FAILURES:
                    skip_to = self._scan_for_next_magic(self._last_pos)
                    log.warning("Skipping past corrupt data at offset %d → %d after %d failures: %s",
                                self._last_pos, skip_to, self._consecutive_failures, e)
                    self._last_pos = skip_to
                    self._consecutive_failures = 0
                else:
                    log.debug("Error reading RAW record (attempt %d): %s",
                              self._consecutive_failures, e)
                self._file.seek(self._last_pos)
                time.sleep(0.1)
            except EOFError:
                self._file.seek(self._last_pos)
                self._consecutive_failures = 0
                time.sleep(self._poll_interval)

        # Clean up file handle on shutdown
        if self._file:
            self._file.close()
            self._file = None
