"""
Comprehensive tests for piezo-processor v2 signal processing.

Tests run on the developer's Mac — no pod-specific imports (cbor2,
RawFileFollower).  Only the signal processing functions and classes
from main.py are exercised.
"""

import time
from unittest.mock import patch

import numpy as np
import pytest

# We must prevent the top-level `import cbor2` and
# `from common.raw_follower import RawFileFollower` from failing on the
# developer's Mac.  Patch sys.modules before importing main.
import sys

_stubs = {
    "cbor2": type(sys)("cbor2"),
    "common": type(sys)("common"),
    "common.raw_follower": type(sys)("common.raw_follower"),
    "common.nats_follower": type(sys)("common.nats_follower"),
    "common.dialect": type(sys)("common.dialect"),
}
_stubs["common.raw_follower"].RawFileFollower = None
_stubs["common.nats_follower"].create_follower = None
_stubs["common.dialect"].KNOWN_RECORD_TYPES = frozenset()
_stubs["common.dialect"].warn_unknown_type_once = lambda *a, **kw: None
# common.side_mode is stdlib-only: load the real module for the merge tests.
import importlib.util  # noqa: E402
from pathlib import Path  # noqa: E402
_spec = importlib.util.spec_from_file_location(
    "common.side_mode", Path(__file__).resolve().parent.parent / "common" / "side_mode.py")
_stubs["common.side_mode"] = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_stubs["common.side_mode"])
# common.bed_presence is stdlib-only too: real module for the presence gate.
_spec = importlib.util.spec_from_file_location(
    "common.bed_presence", Path(__file__).resolve().parent.parent / "common" / "bed_presence.py")
_stubs["common.bed_presence"] = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_stubs["common.bed_presence"])
_stubs["common"].__path__ = [str(Path(__file__).resolve().parent.parent / "common")]
sys.modules.update(_stubs)

from main import (  # noqa: E402
    _bandpass,
    _autocorr_quality,
    _compute_autocorr,
    compute_breathing_rate,
    compute_hrv,
    subharmonic_summation_hr,
    FrzHealthPumpState,
    PUMP_OFF_GUARD_S,
    PUMP_ACTIVE_RPM_MIN,
    PUMP_COUPLING_STD_FACTOR,
    HRTracker,
    PresenceDetector,
    PumpGate,
    SideProcessor,
    SAMPLE_RATE,
    PUMP_GUARD_S,
    VITALS_INTERVAL_S,
)

# ===================================================================
# Synthetic signal helpers
# ===================================================================

FS = SAMPLE_RATE  # 500 Hz


def make_bcg_signal(hr_bpm, duration_s, fs=FS, noise_level=0.1):
    """Generate synthetic BCG-like signal at given HR.

    BCG J-wave is approximated as a sharp pulse repeated at the heart rate.
    Add harmonics to simulate realistic BCG morphology.
    """
    t = np.arange(int(duration_s * fs)) / fs
    period = 60.0 / hr_bpm
    fundamental = np.sin(2 * np.pi * t / period)
    harmonic2 = 0.5 * np.sin(2 * np.pi * 2 * t / period)
    harmonic3 = 0.3 * np.sin(2 * np.pi * 3 * t / period)
    signal = fundamental + harmonic2 + harmonic3
    signal += noise_level * np.random.randn(len(signal))
    return (signal * 1_000_000).astype(np.float64)


def make_pump_signal(duration_s, fs=FS):
    """Generate synthetic pump spike signal (massive broadband energy)."""
    t = np.arange(int(duration_s * fs)) / fs
    return (np.random.randn(len(t)) * 500_000_000).astype(np.float64)


def make_noise(duration_s, fs=FS, amplitude=100_000):
    """Generate white noise (empty bed)."""
    return (np.random.randn(int(duration_s * fs)) * amplitude).astype(np.float64)


def make_respiratory_modulated_bcg(hr_bpm, br_bpm, duration_s, fs=FS):
    """BCG signal with amplitude modulated by respiratory cycle."""
    t = np.arange(int(duration_s * fs)) / fs
    hr_freq = hr_bpm / 60.0
    br_freq = br_bpm / 60.0
    cardiac = np.sin(2 * np.pi * hr_freq * t) + 0.5 * np.sin(
        2 * np.pi * 2 * hr_freq * t
    )
    resp_envelope = 1.0 + 0.3 * np.sin(2 * np.pi * br_freq * t)
    return (cardiac * resp_envelope * 1_000_000).astype(np.float64)


# ===================================================================
# _bandpass
# ===================================================================


class TestBandpass:
    """Verify the SOS bandpass filter passes in-band and attenuates out-of-band."""

    def test_passes_in_band_frequency(self):
        """A 3 Hz sinusoid should pass through a 1-10 Hz filter with high energy."""
        np.random.seed(42)
        t = np.arange(5 * FS) / FS
        sig = np.sin(2 * np.pi * 3.0 * t)
        out = _bandpass(sig, 1.0, 10.0, FS)
        # Most energy should survive
        assert np.std(out) > 0.5 * np.std(sig)

    def test_attenuates_out_of_band_low(self):
        """A 0.05 Hz sinusoid should be heavily attenuated by a 1-10 Hz filter."""
        t = np.arange(30 * FS) / FS
        sig = np.sin(2 * np.pi * 0.05 * t)
        out = _bandpass(sig, 1.0, 10.0, FS)
        assert np.std(out) < 0.05 * np.std(sig)

    def test_attenuates_out_of_band_high(self):
        """A 100 Hz sinusoid should be heavily attenuated by a 1-10 Hz filter.

        Edge effects from sosfiltfilt inflate residual energy on short signals,
        so we trim 20% of each end before measuring attenuation.
        """
        t = np.arange(10 * FS) / FS  # longer signal to reduce edge effects
        sig = np.sin(2 * np.pi * 100.0 * t)
        out = _bandpass(sig, 1.0, 10.0, FS)
        trim = int(len(out) * 0.2)
        assert np.std(out[trim:-trim]) < 0.15 * np.std(sig)

    def test_mixed_signal_preserves_in_band(self):
        """Filter a sum of in-band + out-of-band; the in-band component survives."""
        np.random.seed(42)
        t = np.arange(5 * FS) / FS
        in_band = np.sin(2 * np.pi * 5.0 * t)
        out_of_band = 2.0 * np.sin(2 * np.pi * 100.0 * t)
        sig = in_band + out_of_band
        out = _bandpass(sig, 1.0, 10.0, FS)
        # The output should correlate strongly with the in-band component
        corr = np.corrcoef(out[FS:-FS], in_band[FS:-FS])[0, 1]
        assert abs(corr) > 0.9

    def test_order_parameter(self):
        """Higher order filters should attenuate out-of-band more sharply."""
        t = np.arange(5 * FS) / FS
        sig = np.sin(2 * np.pi * 50.0 * t)
        out_low_order = _bandpass(sig, 1.0, 10.0, FS, order=2)
        out_high_order = _bandpass(sig, 1.0, 10.0, FS, order=6)
        assert np.std(out_high_order) < np.std(out_low_order)


# ===================================================================
# PumpGate
# ===================================================================


class TestPumpGate:
    """Dual-channel pump detection with energy spike and guard period."""

    def test_normal_data_returns_false(self):
        """Normal quiet data should not trigger pump detection."""
        np.random.seed(42)
        gate = PumpGate()
        for _ in range(20):
            left = (np.random.randn(500) * 100_000).astype(np.float64)
            right = (np.random.randn(500) * 100_000).astype(np.float64)
            result = gate.check(left, right)
        # After baseline has stabilised, normal-amplitude data should be clean
        assert result is False

    def test_pump_spike_detected(self):
        """Both channels spiking >10x baseline simultaneously should trigger pump."""
        np.random.seed(42)
        gate = PumpGate()
        # Feed several normal records to establish baseline
        for _ in range(20):
            left = (np.random.randn(500) * 1000).astype(np.float64)
            right = (np.random.randn(500) * 1000).astype(np.float64)
            assert gate.check(left, right) is False

        # Now feed a massive spike on both channels
        left_spike = (np.random.randn(500) * 500_000_000).astype(np.float64)
        right_spike = (np.random.randn(500) * 500_000_000).astype(np.float64)
        assert gate.check(left_spike, right_spike) is True

    def test_guard_period_active_after_pump(self):
        """After pump detection, subsequent checks should return True for PUMP_GUARD_S."""
        np.random.seed(42)
        gate = PumpGate()
        # Establish baseline
        for _ in range(20):
            left = (np.random.randn(500) * 1000).astype(np.float64)
            right = (np.random.randn(500) * 1000).astype(np.float64)
            gate.check(left, right)

        # Trigger pump
        left_spike = (np.random.randn(500) * 500_000_000).astype(np.float64)
        right_spike = (np.random.randn(500) * 500_000_000).astype(np.float64)
        gate.check(left_spike, right_spike)

        # Immediately after: normal data should still be dropped (guard period)
        left_normal = (np.random.randn(500) * 1000).astype(np.float64)
        right_normal = (np.random.randn(500) * 1000).astype(np.float64)
        assert gate.check(left_normal, right_normal) is True

    def test_guard_period_expires(self):
        """After PUMP_GUARD_S, the gate should clear."""
        np.random.seed(42)
        gate = PumpGate()
        # Establish baseline
        for _ in range(20):
            left = (np.random.randn(500) * 1000).astype(np.float64)
            right = (np.random.randn(500) * 1000).astype(np.float64)
            gate.check(left, right)

        # Trigger pump
        left_spike = (np.random.randn(500) * 500_000_000).astype(np.float64)
        right_spike = (np.random.randn(500) * 500_000_000).astype(np.float64)
        gate.check(left_spike, right_spike)

        # Simulate time passing beyond guard period
        gate._pump_until = time.monotonic() - 1.0

        left_normal = (np.random.randn(500) * 1000).astype(np.float64)
        right_normal = (np.random.randn(500) * 1000).astype(np.float64)
        assert gate.check(left_normal, right_normal) is False

    def test_asymmetric_spike_no_trigger(self):
        """One channel high, one low should not trigger pump (ratio check fails)."""
        np.random.seed(42)
        gate = PumpGate()
        # Establish baseline
        for _ in range(20):
            left = (np.random.randn(500) * 1000).astype(np.float64)
            right = (np.random.randn(500) * 1000).astype(np.float64)
            gate.check(left, right)

        # Asymmetric: left huge, right stays at baseline
        left_spike = (np.random.randn(500) * 500_000_000).astype(np.float64)
        right_normal = (np.random.randn(500) * 1000).astype(np.float64)
        result = gate.check(left_spike, right_normal)
        # ratio = min/max ~ 1e3^2 / (5e8)^2 ~ near zero, below PUMP_CORRELATION_MIN
        assert result is False

    def test_baseline_adapts_over_time(self):
        """Baseline should change as clean data is fed.

        The EMA update only occurs when avg < baseline * 3, so we must
        increase amplitude gradually to stay within that guard.
        """
        np.random.seed(42)
        gate = PumpGate()
        # Feed low-amplitude data to establish baseline
        for _ in range(30):
            left = (np.random.randn(500) * 1000).astype(np.float64)
            right = (np.random.randn(500) * 1000).astype(np.float64)
            gate.check(left, right)
        baseline_low = gate._baseline
        assert baseline_low is not None

        # Feed slightly higher-amplitude data (within 3x so EMA updates)
        for _ in range(200):
            left = (np.random.randn(500) * 1500).astype(np.float64)
            right = (np.random.randn(500) * 1500).astype(np.float64)
            gate.check(left, right)
        baseline_high = gate._baseline

        assert baseline_high > baseline_low

    def test_zero_energy_not_triggered(self):
        """Channels with zero data should return False (le == 0 or re == 0)."""
        gate = PumpGate()
        left = np.zeros(500, dtype=np.float64)
        right = np.zeros(500, dtype=np.float64)
        assert gate.check(left, right) is False


# ===================================================================
# _autocorr_quality
# ===================================================================


class TestAutocorrQuality:
    """Autocorrelation quality metric for presence detection."""

    def test_periodic_signal_high_quality(self):
        """A clean periodic BCG signal should produce high quality (>0.3)."""
        np.random.seed(42)
        sig = make_bcg_signal(hr_bpm=70, duration_s=10, noise_level=0.05)
        q = _autocorr_quality(sig, FS)
        assert q > 0.3

    def test_white_noise_low_quality(self):
        """White noise should produce significantly lower quality than a periodic signal.

        Bandpass-filtered noise can still have modest autocorrelation peaks
        because the narrow passband induces some periodicity.  We verify that
        it stays well below the detector's acr_threshold (0.45) and is much
        lower than a clean BCG signal.
        """
        np.random.seed(42)
        sig = make_noise(duration_s=10)
        q_noise = _autocorr_quality(sig, FS)
        assert q_noise < 0.3  # below the presence detector's threshold

        # Contrast with a periodic signal for relative check
        sig_periodic = make_bcg_signal(hr_bpm=70, duration_s=10, noise_level=0.05)
        q_periodic = _autocorr_quality(sig_periodic, FS)
        assert q_periodic > q_noise

    def test_constant_signal_returns_zero(self):
        """A constant (zero-variance) signal should return 0.0."""
        sig = np.ones(5000, dtype=np.float64)
        q = _autocorr_quality(sig, FS)
        assert q == 0.0

    def test_very_short_signal_does_not_crash(self):
        """A very short signal should not raise an exception."""
        sig = np.array([1.0, 2.0, 3.0])
        q = _autocorr_quality(sig, FS)
        assert isinstance(q, float)


# ===================================================================
# PresenceDetector
# ===================================================================


class TestPresenceDetector:
    """Hysteresis state machine for in-bed presence."""

    def test_starts_absent(self):
        pd = PresenceDetector()
        assert pd.state == PresenceDetector.ABSENT

    def test_absent_to_present_via_std(self):
        """High window std exceeding enter_threshold triggers PRESENT."""
        pd = PresenceDetector()
        result = pd.update(window_std=500_000, acr_qual=0.0)
        assert result is True
        assert pd.state == PresenceDetector.PRESENT

    def test_absent_to_present_via_autocorr(self):
        """High autocorrelation quality exceeding acr_threshold triggers PRESENT."""
        pd = PresenceDetector()
        result = pd.update(window_std=0.0, acr_qual=0.5)
        assert result is True
        assert pd.state == PresenceDetector.PRESENT

    def test_present_stays_present_above_exit(self):
        """While in PRESENT, std above exit_threshold keeps state PRESENT."""
        pd = PresenceDetector()
        pd.update(window_std=500_000, acr_qual=0.0)  # enter
        assert pd.state == PresenceDetector.PRESENT

        # std between exit and enter thresholds, acr above half-threshold
        result = pd.update(window_std=200_000, acr_qual=0.3)
        assert result is True
        assert pd.state == PresenceDetector.PRESENT

    def test_present_to_absent_after_exit_count(self):
        """PRESENT -> ABSENT only after exit_count consecutive low windows."""
        pd = PresenceDetector()
        pd.update(window_std=500_000, acr_qual=0.0)  # enter PRESENT
        assert pd.state == PresenceDetector.PRESENT

        # Feed exit_count low windows (std below exit_threshold, acr below half-threshold)
        for i in range(pd.exit_count - 1):
            result = pd.update(window_std=100_000, acr_qual=0.1)
            assert result is True  # still PRESENT (hysteresis)

        # The exit_count-th low window triggers ABSENT
        result = pd.update(window_std=100_000, acr_qual=0.1)
        assert result is False
        assert pd.state == PresenceDetector.ABSENT

    def test_hysteresis_no_rapid_oscillation(self):
        """Oscillating signals near threshold should not cause rapid state changes."""
        pd = PresenceDetector()
        pd.update(window_std=500_000, acr_qual=0.0)  # enter PRESENT
        states = []

        # Alternate between low and above-exit signals
        for _ in range(20):
            # One low window
            pd.update(window_std=100_000, acr_qual=0.1)
            states.append(pd.state)
            # One above-exit window (resets consecutive_low)
            pd.update(window_std=200_000, acr_qual=0.3)
            states.append(pd.state)

        # Should stay PRESENT the entire time (never enough consecutive lows)
        assert all(s == PresenceDetector.PRESENT for s in states)

    def test_consecutive_low_resets_on_high_window(self):
        """A high window in the middle of low windows resets consecutive_low."""
        pd = PresenceDetector()
        pd.update(window_std=500_000, acr_qual=0.0)  # PRESENT

        # Two low windows
        pd.update(window_std=100_000, acr_qual=0.1)
        pd.update(window_std=100_000, acr_qual=0.1)
        assert pd.consecutive_low == 2

        # One high window resets
        pd.update(window_std=500_000, acr_qual=0.0)
        assert pd.consecutive_low == 0

    def test_absent_stays_absent_on_low_input(self):
        """While ABSENT, low std and low acr keep state ABSENT."""
        pd = PresenceDetector()
        result = pd.update(window_std=100_000, acr_qual=0.1)
        assert result is False
        assert pd.state == PresenceDetector.ABSENT


# ===================================================================
# _compute_autocorr
# ===================================================================


class TestComputeAutocorr:
    """Normalised autocorrelation via FFT."""

    def test_normalized_at_zero_lag(self):
        """autocorr[0] should equal 1.0 for non-zero signals."""
        np.random.seed(42)
        sig = np.sin(2 * np.pi * 2.0 * np.arange(5000) / FS)
        acr = _compute_autocorr(sig, FS)
        assert acr is not None
        assert abs(acr[0] - 1.0) < 1e-10

    def test_periodic_signal_has_peaks_at_expected_lags(self):
        """A sinusoid at f Hz should have autocorrelation peaks at lags k * fs/f."""
        freq = 5.0
        t = np.arange(10 * FS) / FS
        sig = np.sin(2 * np.pi * freq * t)
        acr = _compute_autocorr(sig, FS)
        assert acr is not None

        expected_lag = int(FS / freq)
        # Check that a peak exists near the expected lag
        region = acr[expected_lag - 5 : expected_lag + 6]
        assert np.max(region) > 0.9

    def test_returns_none_for_all_zeros(self):
        """All-zero signal has acr[0] == 0, should return None."""
        sig = np.zeros(5000, dtype=np.float64)
        acr = _compute_autocorr(sig, FS)
        assert acr is None

    def test_output_length_matches_input(self):
        """Autocorrelation output should have same length as input."""
        np.random.seed(42)
        sig = np.random.randn(3000)
        acr = _compute_autocorr(sig, FS)
        assert acr is not None
        assert len(acr) == len(sig)

    def test_white_noise_decays(self):
        """White noise autocorrelation should decay rapidly after lag 0."""
        np.random.seed(42)
        sig = np.random.randn(10000)
        acr = _compute_autocorr(sig, FS)
        assert acr is not None
        # At lag > 100 samples, autocorrelation should be near zero
        assert np.max(np.abs(acr[100:])) < 0.15


# ===================================================================
# subharmonic_summation_hr
# ===================================================================


class TestSubharmonicSummationHR:
    """Heart rate estimation via subharmonic summation autocorrelation."""

    def test_identifies_hr_from_clean_bcg(self):
        """Should correctly identify HR from a synthetic BCG signal."""
        np.random.seed(42)
        target_hr = 72
        sig = make_bcg_signal(target_hr, duration_s=30, noise_level=0.05)
        hr, score = subharmonic_summation_hr(sig, FS)
        assert hr is not None
        assert abs(hr - target_hr) < 5  # within 5 BPM

    def test_harmonic_signal_returns_fundamental(self):
        """A signal with strong 2nd harmonic should still return the fundamental."""
        np.random.seed(42)
        target_hr = 60
        t = np.arange(30 * FS) / FS
        period = 60.0 / target_hr
        # Fundamental + strong 2nd harmonic + modest 3rd
        sig = (
            np.sin(2 * np.pi * t / period)
            + 0.8 * np.sin(2 * np.pi * 2 * t / period)
            + 0.3 * np.sin(2 * np.pi * 3 * t / period)
        )
        sig = (sig * 1_000_000 + np.random.randn(len(sig)) * 50_000).astype(
            np.float64
        )
        hr, score = subharmonic_summation_hr(sig, FS)
        assert hr is not None
        # The fundamental should be preferred over the 2nd harmonic
        assert abs(hr - target_hr) < 8

    def test_noise_returns_none_or_low_score(self):
        """White noise should return (None, low_score) or very low score."""
        np.random.seed(42)
        sig = make_noise(duration_s=30)
        hr, score = subharmonic_summation_hr(sig, FS)
        if hr is not None:
            assert score < 0.3
        else:
            assert score < 0.2

    def test_bpm_range_respected(self):
        """Returned HR should be within the specified bpm_range."""
        np.random.seed(42)
        target_hr = 70
        sig = make_bcg_signal(target_hr, duration_s=30, noise_level=0.05)
        hr, score = subharmonic_summation_hr(sig, FS, bpm_range=(50, 100))
        if hr is not None:
            assert 50 <= hr <= 100

    def test_different_heart_rates(self):
        """Should detect a range of physiological heart rates.

        At higher BPMs the fundamental period gets short relative to the
        autocorrelation search window, and SHS may lock onto a sub-harmonic.
        We test the resting HR range where SHS is most reliable.
        """
        np.random.seed(42)
        for target_hr in [50, 60, 72, 85]:
            sig = make_bcg_signal(target_hr, duration_s=30, noise_level=0.05)
            hr, score = subharmonic_summation_hr(sig, FS)
            assert hr is not None, f"Failed to detect HR={target_hr}"
            assert abs(hr - target_hr) < 8, (
                f"HR={target_hr}: got {hr:.1f}"
            )

    def test_returns_tuple(self):
        """Return type should always be a (hr, score) tuple."""
        np.random.seed(42)
        sig = make_noise(duration_s=30)
        result = subharmonic_summation_hr(sig, FS)
        assert isinstance(result, tuple)
        assert len(result) == 2

    def test_short_signal_low_lag_range(self):
        """If max_lag <= min_lag due to narrow bpm_range + short signal, returns None."""
        sig = np.random.randn(500).astype(np.float64)
        hr, score = subharmonic_summation_hr(sig, FS, bpm_range=(45, 46))
        assert hr is None


# ===================================================================
# HRTracker
# ===================================================================


class TestHRTracker:
    """Inter-window HR consistency tracking with harmonic correction."""

    def test_first_reading_accepted(self):
        """The first reading should be accepted as-is."""
        tracker = HRTracker()
        result = tracker.update(72.0, 0.5)
        assert result == 72.0

    def test_consistent_readings_passed_through(self):
        """Consistent readings within max_delta are passed through unchanged."""
        tracker = HRTracker()
        tracker.update(72.0, 0.5)
        result = tracker.update(74.0, 0.5)
        assert result == 74.0

    def test_harmonic_correction(self):
        """170 BPM reading corrected to 85 BPM when history is around 80."""
        tracker = HRTracker()
        # Build up history around 80 BPM
        for hr in [80.0, 81.0, 79.0, 80.5, 80.0]:
            tracker.update(hr, 0.5)

        # Feed a harmonic reading (170 ~ 2x85)
        result = tracker.update(170.0, 0.5)
        assert result is not None
        # Should be corrected to half: 85
        assert abs(result - 85.0) < 1.0

    def test_subharmonic_correction(self):
        """40 BPM reading corrected to 80 BPM when history is around 80."""
        tracker = HRTracker()
        for hr in [80.0, 81.0, 79.0, 80.5, 80.0]:
            tracker.update(hr, 0.5)

        # Feed a sub-harmonic reading (40 ~ 80/2)
        result = tracker.update(40.0, 0.5)
        assert result is not None
        # Should be corrected to double: 80
        assert abs(result - 80.0) < 1.0

    def test_none_input_returns_none(self):
        """None candidate should always return None."""
        tracker = HRTracker()
        tracker.update(70.0, 0.5)
        assert tracker.update(None, 0.5) is None

    def test_does_not_poison_history_with_outlier(self):
        """An uncorrectable outlier should not be added to history."""
        tracker = HRTracker()
        for hr in [70.0, 71.0, 69.0, 70.5, 70.0]:
            tracker.update(hr, 0.5)
        history_before = list(tracker.history)

        # Feed a wild outlier that can't be halved or doubled to match
        tracker.update(200.0, 0.5)

        # History should not have 200.0 appended
        assert 200.0 not in tracker.history
        # History should be unchanged
        assert list(tracker.history) == history_before

    def test_history_length_limited(self):
        """Only the most recent history_len entries are used for median."""
        tracker = HRTracker(history_len=3)
        for hr in [60.0, 65.0, 70.0, 75.0, 80.0]:
            tracker.update(hr, 0.5)

        # Median of last 3: median([70, 75, 80]) = 75
        # A reading near 75 should pass; one near 60 should be far
        result = tracker.update(76.0, 0.5)
        assert result == 76.0

    def test_large_jump_still_returned(self):
        """A large jump that can't be corrected is still returned (just not in history)."""
        tracker = HRTracker()
        for hr in [70.0, 71.0, 69.0]:
            tracker.update(hr, 0.5)
        result = tracker.update(200.0, 0.5)
        # The value is returned even though it's an outlier
        assert result == 200.0

    def test_sustained_shift_reseeds_instead_of_freezing(self):
        """A streak of uncorrectable readings re-seeds the tracker (#4.9).
        Previously the stale median rejected every new reading forever."""
        tracker = HRTracker()
        for hr in [70.0, 71.0, 69.0, 70.5, 70.0]:
            tracker.update(hr, 0.5)

        # Sustained genuine shift the harmonic correction can't explain
        # (190: direct/half/double all inconsistent with the 70 median)
        for _ in range(HRTracker.FALLBACK_RESET_STREAK):
            tracker.update(190.0, 0.5)

        # Tracker has re-seeded at the new level…
        assert 190.0 in tracker.history
        # …and consistent readings near it are accepted into history again.
        result = tracker.update(185.0, 0.5)
        assert result == 185.0
        assert 185.0 in tracker.history

    def test_single_outlier_does_not_trigger_reseed(self):
        """One wild reading between good ones must not reset the tracker."""
        tracker = HRTracker()
        for hr in [70.0, 71.0, 69.0, 70.5, 70.0]:
            tracker.update(hr, 0.5)

        tracker.update(200.0, 0.5)  # outlier (streak 1)
        tracker.update(70.0, 0.5)   # consistent — streak resets
        tracker.update(200.0, 0.5)  # outlier (streak 1 again)
        tracker.update(200.0, 0.5)  # outlier (streak 2)

        assert 200.0 not in tracker.history

    def test_stale_high_level_never_doubles_a_resting_rate(self):
        """Night of 2026-10-30: a 110 bpm seed doubled every true ~57 reading
        to ~114 all night, because "half of the tracked level" always fit."""
        tracker = HRTracker()
        for hr in [110.0, 111.5, 110.3, 112.4, 113.2]:
            tracker.update(hr, 0.5)

        results = [tracker.update(57.0, 0.5) for _ in range(HRTracker.FALLBACK_RESET_STREAK)]

        assert results == [57.0] * HRTracker.FALLBACK_RESET_STREAK
        assert list(tracker.history) == [57.0]
        assert tracker.update(58.0, 0.5) == 58.0

    def test_reset_forgets_the_tracked_level(self):
        tracker = HRTracker()
        for hr in [110.0, 111.0, 112.0]:
            tracker.update(hr, 0.5)
        tracker.reset()
        assert tracker.update(57.0, 0.5) == 57.0
        assert list(tracker.history) == [57.0]


class TestInt32Samples:
    """_int32_samples must tolerate truncated buffers (#4.7) — a RAW record
    cut mid-write has len % 4 != 0 and np.frombuffer raised ValueError."""

    def test_whole_samples_decoded(self):
        import main
        buf = np.array([1, -2, 3], dtype=np.int32).tobytes()
        out = main._int32_samples(buf)
        assert out.tolist() == [1, -2, 3]

    def test_truncated_tail_dropped(self):
        import main
        buf = np.array([1, -2, 3], dtype=np.int32).tobytes() + b"\x07\x07"
        out = main._int32_samples(buf)
        assert out.tolist() == [1, -2, 3]

    def test_sub_sample_buffer_is_empty(self):
        import main
        assert main._int32_samples(b"\x01\x02").size == 0

    def test_non_bytes_is_empty(self):
        import main
        assert main._int32_samples(None).size == 0
        assert main._int32_samples(12345).size == 0

    def test_lost_sample_marker_is_interpolated(self):
        import main
        lost = main.LOST_SAMPLE
        buf = np.array([100, 200, lost, 400, lost, lost, 700], dtype=np.int32).tobytes()
        assert main._int32_samples(buf).tolist() == [100, 200, 300, 400, 500, 600, 700]

    def test_lost_sample_at_a_record_edge_takes_its_neighbour(self):
        import main
        lost = main.LOST_SAMPLE
        buf = np.array([lost, -50, 10, lost], dtype=np.int32).tobytes()
        assert main._int32_samples(buf).tolist() == [-50, -50, 10, 10]

    def test_record_of_only_lost_samples_is_empty(self):
        import main
        buf = np.full(4, main.LOST_SAMPLE, dtype=np.int32).tobytes()
        assert main._int32_samples(buf).size == 0

    def test_lost_sample_does_not_trip_the_pump_gate(self):
        """The marker sits on all four channels at once: symmetric and ~450x
        the signal, exactly what the gate looks for. Decoded, it's gone."""
        import main
        rng = np.random.default_rng(7)
        gate = main.PumpGate()
        for _ in range(20):
            gate.check(rng.normal(-90_000, 200_000, 500).astype(np.int32),
                       rng.normal(-110_000, 200_000, 500).astype(np.int32))
        left = rng.normal(-90_000, 200_000, 500).astype(np.int32)
        right = rng.normal(-110_000, 200_000, 500).astype(np.int32)
        left[217] = right[217] = main.LOST_SAMPLE
        assert gate.check(left, right) is True  # raw: taken for a pump
        gate = main.PumpGate()
        for _ in range(20):
            gate.check(rng.normal(-90_000, 200_000, 500).astype(np.int32),
                       rng.normal(-110_000, 200_000, 500).astype(np.int32))
        assert gate.check(main._int32_samples(left.tobytes()),
                          main._int32_samples(right.tobytes())) is False

    def test_history_bounded_under_sustained_input(self):
        """HRTracker history must not grow unbounded — only the last
        history_len entries are ever consulted, so retaining more leaks
        memory on multi-day uptime (#325)."""
        tracker = HRTracker(history_len=5)
        # Feed ~1440 readings (equivalent to 1 day at 1/min).
        for i in range(1440):
            tracker.update(70.0 + (i % 3), 0.5)
        assert len(tracker.history) <= 5, (
            f"HRTracker.history leaked: expected ≤5 entries, "
            f"got {len(tracker.history)}"
        )

    def test_history_bound_respects_custom_history_len(self):
        """Custom history_len caps the underlying storage."""
        tracker = HRTracker(history_len=3)
        for i in range(100):
            tracker.update(70.0, 0.5)
        assert len(tracker.history) <= 3


# ===================================================================
# compute_breathing_rate
# ===================================================================


class TestComputeBreathingRate:
    """Breathing rate from Hilbert envelope + peak counting."""

    def test_detects_respiratory_rate(self):
        """Should detect breathing rate from respiratory-modulated BCG."""
        np.random.seed(42)
        target_br = 15  # breaths per minute
        sig = make_respiratory_modulated_bcg(
            hr_bpm=70, br_bpm=target_br, duration_s=90
        )
        br = compute_breathing_rate(sig, FS)
        assert br is not None
        assert abs(br - target_br) < 5

    def test_returns_none_or_gated_for_noise(self):
        """White noise should either return None or a value within the range gate.

        Bandpass-filtered noise can produce spurious peaks that happen to
        yield a plausible-looking breathing rate.  The important thing is
        that the function never returns a value outside the 6-30 BPM gate,
        and with very low amplitude noise it is unlikely to be physiological.
        """
        np.random.seed(42)
        sig = make_noise(duration_s=60, amplitude=100)
        br = compute_breathing_rate(sig, FS)
        if br is not None:
            assert 6 <= br <= 30

    def test_returns_none_for_short_signal(self):
        """Too few peaks (short signal) should return None."""
        np.random.seed(42)
        sig = make_respiratory_modulated_bcg(hr_bpm=70, br_bpm=15, duration_s=5)
        br = compute_breathing_rate(sig, FS)
        # 5 seconds is not enough for 3 respiratory peaks at 15 BPM (4s period)
        assert br is None

    def test_range_gate_rejects_extreme_values(self):
        """Values outside 6-30 BPM should be rejected."""
        np.random.seed(42)
        # Very fast "breathing" at 40 BPM (outside gate)
        sig = make_respiratory_modulated_bcg(hr_bpm=70, br_bpm=40, duration_s=90)
        br = compute_breathing_rate(sig, FS)
        # Should either be None or within 6-30
        if br is not None:
            assert 6 <= br <= 30

    def test_different_breathing_rates(self):
        """Should detect a range of normal breathing rates."""
        np.random.seed(42)
        for target_br in [10, 15, 20]:
            sig = make_respiratory_modulated_bcg(
                hr_bpm=70, br_bpm=target_br, duration_s=120
            )
            br = compute_breathing_rate(sig, FS)
            if br is not None:
                assert 6 <= br <= 30, f"BR out of range for target={target_br}: got {br}"


# ===================================================================
# compute_hrv
# ===================================================================


class TestComputeHRV:
    """HR variability index via window-level autocorrelation IBI + harmonic gate."""

    def _make_varying_ibi_signal(self, mean_hr=70, ibi_std_ms=30,
                                  duration_s=300, fs=FS):
        """Create a BCG-like signal with known, slightly varying IBI.

        Each beat is a short Gaussian pulse placed at varying intervals.
        """
        np.random.seed(42)
        n_samples = int(duration_s * fs)
        signal = np.zeros(n_samples, dtype=np.float64)

        mean_ibi_s = 60.0 / mean_hr
        ibi_std_s = ibi_std_ms / 1000.0

        t = 0.0
        while t < duration_s:
            idx = int(t * fs)
            if idx >= n_samples:
                break
            # Place a Gaussian pulse (sigma ~10ms)
            sigma = int(0.01 * fs)
            for k in range(-3 * sigma, 3 * sigma + 1):
                i = idx + k
                if 0 <= i < n_samples:
                    signal[i] += np.exp(-0.5 * (k / sigma) ** 2) * 1_000_000
            ibi = mean_ibi_s + np.random.randn() * ibi_std_s
            ibi = max(ibi, 0.4)  # floor at 400ms
            t += ibi

        # Add small noise
        signal += np.random.randn(n_samples) * 10_000
        return signal

    def test_computes_rmssd_for_varying_ibi(self):
        """HRV index should be a positive finite number for a realistic signal."""
        sig = self._make_varying_ibi_signal(mean_hr=70, ibi_std_ms=30,
                                             duration_s=300)
        hrv = compute_hrv(sig, FS)
        # We expect an HRV index; it may or may not match the exact input std
        # but should be a plausible number
        if hrv is not None:
            assert 5 <= hrv <= 100
            assert np.isfinite(hrv)

    def test_returns_none_for_insufficient_data(self):
        """Short signals should return None (not enough sub-windows)."""
        np.random.seed(42)
        sig = make_bcg_signal(70, duration_s=10)  # Only 10s, need 30s sub-windows
        hrv = compute_hrv(sig, FS)
        assert hrv is None

    def test_returns_none_or_gated_for_noise(self):
        """White noise should return None or a value within the range gate.

        Broadband noise after bandpass filtering can produce autocorrelation
        peaks in the cardiac lag range, yielding spurious IBI estimates.
        The Hampel filter and range gate (5-100 ms) provide the safety net.
        """
        np.random.seed(42)
        sig = make_noise(duration_s=300, amplitude=100)
        hrv = compute_hrv(sig, FS)
        if hrv is not None:
            assert 5 <= hrv <= 100

    def test_range_gate(self):
        """HRV index should be None or within 5-100 ms."""
        np.random.seed(42)
        sig = self._make_varying_ibi_signal(mean_hr=70, ibi_std_ms=50,
                                             duration_s=300)
        hrv = compute_hrv(sig, FS)
        if hrv is not None:
            assert 5 <= hrv <= 100

    def test_hampel_filter_removes_outliers(self):
        """Verify that compute_hrv can handle signals that would produce
        IBI outliers — the Hampel filter inside should handle them gracefully."""
        np.random.seed(42)
        sig = self._make_varying_ibi_signal(mean_hr=70, ibi_std_ms=20,
                                             duration_s=300)
        # Inject a couple of massive noise bursts to create outlier IBIs
        burst_positions = [50 * FS, 150 * FS]
        for pos in burst_positions:
            sig[pos:pos + FS] += np.random.randn(FS) * 5_000_000

        hrv = compute_hrv(sig, FS)
        # Should still produce a result (Hampel filter cleans outliers)
        # or return None gracefully — either way, no crash
        if hrv is not None:
            assert 5 <= hrv <= 100

    def test_long_clean_signal_produces_result(self):
        """A 5-minute clean BCG signal should produce a valid HRV index."""
        np.random.seed(42)
        sig = make_bcg_signal(hr_bpm=65, duration_s=300, noise_level=0.05)
        hrv = compute_hrv(sig, FS)
        # May or may not produce a result depending on SHS scoring;
        # a clean sinusoidal BCG should have very consistent IBI
        # so HRV index should be small if detected
        if hrv is not None:
            assert 5 <= hrv <= 100


# ===================================================================
# Integration-like tests
# ===================================================================


class TestWriteVitalsResilience:
    """write_vitals must swallow sqlite3 errors and reconnect after N
    consecutive failures so transient WAL/disk issues don't kill the process (#325)."""

    def _make_db(self):
        import sqlite3
        conn = sqlite3.connect(":memory:")
        conn.execute(
            """CREATE TABLE vitals (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                side TEXT, timestamp INTEGER,
                heart_rate REAL, hrv REAL, breathing_rate REAL
            )"""
        )
        conn.execute(
            """CREATE TABLE vitals_quality (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                vitals_id INTEGER, side TEXT, timestamp INTEGER,
                quality_score REAL, flags TEXT, hr_raw REAL,
                created_at INTEGER
            )"""
        )
        return conn

    def test_happy_path_inserts(self):
        from datetime import datetime, timezone
        import main
        conn = self._make_db()
        holder = main.DBHolder(conn)
        wrote = main.write_vitals(holder, "left",
                                  datetime.now(timezone.utc),
                                  70.0, 40.0, 15.0,
                                  quality_score=0.9)
        assert holder.conn is conn
        assert wrote is True
        rows = conn.execute("SELECT * FROM vitals").fetchall()
        assert len(rows) == 1

    def test_sqlite_error_does_not_raise(self, monkeypatch):
        """A transient OperationalError must be logged, not raised."""
        from datetime import datetime, timezone
        import sqlite3
        import main

        class BadConn:
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def execute(self, *a, **k):
                raise sqlite3.OperationalError("disk I/O error")

        holder = main.DBHolder(BadConn())
        # Should not raise
        wrote = main.write_vitals(holder, "left",
                                  datetime.now(timezone.utc),
                                  70.0, 40.0, 15.0,
                                  quality_score=0.9)
        # Keeps the bad conn on the first failure, with wrote=False.
        assert holder.conn is not None
        assert wrote is False
        assert holder.write_failures == 1

    def test_reconnect_after_threshold(self, monkeypatch):
        """After _DB_RECONNECT_THRESHOLD consecutive failures, the holder's
        connection is replaced via open_biometrics_db()."""
        from datetime import datetime, timezone
        import sqlite3
        import main

        class BadConn:
            closed = False
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def execute(self, *a, **k):
                raise sqlite3.OperationalError("disk full")
            def close(self):
                self.closed = True

        replaced = []

        def fake_open():
            replaced.append(1)
            return self._make_db()

        monkeypatch.setattr(main, "open_biometrics_db", fake_open)

        bad = BadConn()
        holder = main.DBHolder(bad)
        ts = datetime.now(timezone.utc)
        for i in range(main._DB_RECONNECT_THRESHOLD):
            wrote = main.write_vitals(holder, "left", ts, 70.0, 40.0, 15.0,
                                      quality_score=0.9)
            assert wrote is False

        # After crossing the threshold the function must have reopened the DB
        assert len(replaced) == 1, \
            "expected one reconnect after _DB_RECONNECT_THRESHOLD failures"
        # The stale handle is closed and swapped out of the holder
        assert bad.closed is True
        assert holder.conn is not bad
        # Failure counter resets after reconnect
        assert holder.write_failures == 0

    def test_sibling_processor_sees_reconnected_handle(self, monkeypatch):
        """Regression: both SideProcessors share one DBHolder, so a reconnect
        triggered by one side must be visible to the other. Previously each
        side held a raw connection and the sibling kept writing to the closed
        handle forever."""
        from datetime import datetime, timezone
        import sqlite3
        import main

        class BadConn:
            closed = False
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def execute(self, *a, **k):
                raise sqlite3.OperationalError("disk full")
            def close(self):
                self.closed = True

        good = self._make_db()
        monkeypatch.setattr(main, "open_biometrics_db", lambda: good)

        holder = main.DBHolder(BadConn())
        ts = datetime.now(timezone.utc)
        # "Left side" fails through the threshold and triggers the reconnect
        for _ in range(main._DB_RECONNECT_THRESHOLD):
            main.write_vitals(holder, "left", ts, 70.0, 40.0, 15.0,
                              quality_score=0.9)

        # "Right side" writes through the same holder and must hit the fresh
        # connection, not the closed one.
        wrote = main.write_vitals(holder, "right", ts, 65.0, 35.0, 14.0,
                                  quality_score=0.8)
        assert wrote is True
        rows = good.execute("SELECT side FROM vitals").fetchall()
        assert rows == [("right",)]


class TestPresenceDetectorRelaxedReentry:
    """With the bed confirmed occupied by the capacitance sensor, re-entry
    uses the exit criteria instead of the (much higher) enter threshold, so a
    sleeper who went quiet resumes vitals without a hard movement."""

    def _absent_after_quiet(self):
        pd = PresenceDetector()
        pd.update(1_000_000, 0.8)
        for _ in range(pd.exit_count):
            pd.update(50_000, 0.05)
        assert pd.state == PresenceDetector.ABSENT
        return pd

    def test_moderate_signal_does_not_reenter_by_default(self):
        pd = self._absent_after_quiet()
        # Between exit (150k) and enter (400k), autocorr below 0.45.
        assert pd.update(250_000, 0.3) is False
        assert pd.state == PresenceDetector.ABSENT

    def test_moderate_signal_reenters_when_relaxed(self):
        pd = self._absent_after_quiet()
        assert pd.update(250_000, 0.3, relaxed=True) is True
        assert pd.state == PresenceDetector.PRESENT
        assert pd.consecutive_low == 0

    def test_relaxed_reentry_on_autocorrelation_alone(self):
        pd = self._absent_after_quiet()
        # Energy still weak, but rhythm above the exit bar (0.225).
        assert pd.update(50_000, 0.3, relaxed=True) is True

    def test_weak_window_stays_absent_even_when_relaxed(self):
        pd = self._absent_after_quiet()
        assert pd.update(100_000, 0.1, relaxed=True) is False
        assert pd.state == PresenceDetector.ABSENT

    def test_relaxed_flag_does_not_change_exit_behaviour(self):
        pd = PresenceDetector()
        pd.update(1_000_000, 0.8, relaxed=True)
        for _ in range(pd.exit_count - 1):
            assert pd.update(50_000, 0.05, relaxed=True) is True
        assert pd.update(50_000, 0.05, relaxed=True) is False
        assert pd.state == PresenceDetector.ABSENT

    def test_first_entry_from_cold_start_is_also_relaxed(self):
        pd = PresenceDetector()
        assert pd.update(200_000, 0.1, relaxed=True) is True


class TestPumpCouplingGuardWithBedPresence:
    """Both pumps running (Pod 5 steady state) raise the piezo re-entry bar
    to PUMP_COUPLING_STD_FACTOR x enter and acr > 0.6. That guard exists to
    tell a person from pump vibration; when the capacitance sensor already
    says a person is in bed it must step aside. Regression for the 05:57-07:01
    blackout on 2026-10-11 (sleeper went quiet, cap-sense occupied all along,
    pumps at 1941/2008 rpm, piezo stayed ABSENT until a hard movement)."""

    def _pumps_both_on(self):
        ps = FrzHealthPumpState()
        ps.update({"type": "frzHealth",
                   "left": {"pumpRpm": 1941}, "right": {"pumpRpm": 2008}})
        assert ps.is_symmetric_active()
        return ps

    def _proc(self, bed, acr):
        import main
        conn = TestWriteVitalsResilience()._make_db()
        proc = main.SideProcessor("left", main.DBHolder(conn), pump_state=self._pumps_both_on())
        seen = []
        proc.sink = lambda cand: seen.append(cand) or True
        if bed != "unset":
            proc.bed_occupied = lambda: bed
        return proc, seen

    def _moderate_signal(self, proc):
        """A BCG signal whose filtered energy clears the normal enter
        threshold but not the pump-coupling bar."""
        import main
        np.random.seed(7)
        sig = make_bcg_signal(62, 15, noise_level=0.05)
        filt = main._bandpass(sig, 1.0, 10.0, FS)
        w = int(5 * FS)
        med = float(np.median([np.std(filt[j:j + w]) for j in range(0, len(filt) - w + 1, w)]))
        enter = proc._presence.enter_threshold
        assert enter < med < enter * PUMP_COUPLING_STD_FACTOR, med
        return sig

    def _run(self, bed, acr=0.5):
        import main
        proc, seen = self._proc(bed, acr)
        sig = self._moderate_signal(proc)
        # Autocorrelation above the normal bar (0.45) but below the coupling bar (0.6).
        with patch("main._autocorr_quality", return_value=acr), \
                patch("main.time.time", return_value=1_000_000.0):
            proc.ingest(sig)
        return proc, seen

    def test_guard_suppresses_moderate_signal_when_bed_presence_unknown(self):
        proc, seen = self._run(None)
        assert proc._presence.state == PresenceDetector.ABSENT
        assert seen == []

    def test_guard_suppresses_when_no_bed_presence_configured(self):
        proc, seen = self._run("unset")
        assert proc._presence.state == PresenceDetector.ABSENT
        assert seen == []

    def test_bed_occupied_bypasses_guard_and_resumes_vitals(self):
        proc, seen = self._run(True)
        assert proc._presence.state == PresenceDetector.PRESENT
        assert len(seen) == 1
        assert seen[0].heart_rate is not None

    def test_bed_occupied_relaxes_reentry_below_the_normal_enter_bar(self):
        import main
        proc, seen = self._proc(True, 0.3)
        np.random.seed(7)
        sig = make_bcg_signal(62, 15, noise_level=0.05) * 0.6
        filt = main._bandpass(sig, 1.0, 10.0, FS)
        w = int(5 * FS)
        med = float(np.median([np.std(filt[j:j + w]) for j in range(0, len(filt) - w + 1, w)]))
        assert proc._presence.exit_threshold < med < proc._presence.enter_threshold, med
        with patch("main._autocorr_quality", return_value=0.3), \
                patch("main.time.time", return_value=1_000_000.0):
            proc.ingest(sig)
        assert proc._presence.state == PresenceDetector.PRESENT
        assert len(seen) == 1

    def test_bed_empty_never_relaxes_the_guard(self):
        proc, seen = self._run(False, acr=0.9)
        assert proc._presence.state == PresenceDetector.ABSENT
        assert seen == []

    def test_weak_signal_in_an_occupied_bed_writes_nothing(self):
        import main
        proc, seen = self._proc(True, 0.05)
        sig = make_noise(15, amplitude=20_000)
        with patch("main._autocorr_quality", return_value=0.05), \
                patch("main.time.time", return_value=1_000_000.0):
            proc.ingest(sig)
        assert proc._presence.state == PresenceDetector.ABSENT
        assert seen == []

    def test_cross_channel_rejected_side_is_not_relaxed_into_presence(self):
        """Single-sleeper mode: both sides read the home side as occupied,
        so the away side (coupling from the sleeper, weaker energy, rejected
        by the other side's stronger signal) must stay ABSENT even though
        its energy alone clears the relaxed re-entry bar."""
        import main
        proc, seen = self._proc(True, 0.3)
        other = main.SideProcessor("right", main.DBHolder(TestWriteVitalsResilience()._make_db()))
        other._last_med_std = proc._presence.enter_threshold * 2
        other._last_acr_qual = 0.8
        proc._other = other
        np.random.seed(7)
        sig = make_bcg_signal(62, 15, noise_level=0.05) * 0.6
        with patch("main._autocorr_quality", return_value=0.3), \
                patch("main.time.time", return_value=1_000_000.0):
            proc.ingest(sig)
        assert proc._last_acr_qual == 0.0
        assert proc._presence.state == PresenceDetector.ABSENT
        assert seen == []

    def test_away_side_inherits_home_occupancy_but_not_relaxation(self):
        """Single sleeper on the left: both processors read the left zone as
        occupied. The right (away) side's own pump coupling, in the band the
        guard exists for, must stay behind the guard — only the home side
        may treat the merged occupancy as its own."""
        import main
        proc, seen = self._proc(True, 0.5)
        proc.side = "right"
        proc.home_side = lambda: "left"
        sig = self._moderate_signal(proc)
        with patch("main._autocorr_quality", return_value=0.5), \
                patch("main.time.time", return_value=1_000_000.0):
            proc.ingest(sig)
        assert proc._presence.state == PresenceDetector.ABSENT
        assert seen == []

    def test_home_side_in_single_sleeper_mode_is_relaxed(self):
        proc, seen = self._proc(True, 0.5)
        proc.home_side = lambda: "left"
        sig = self._moderate_signal(proc)
        with patch("main._autocorr_quality", return_value=0.5), \
                patch("main.time.time", return_value=1_000_000.0):
            proc.ingest(sig)
        assert proc._presence.state == PresenceDetector.PRESENT
        assert len(seen) == 1

    def test_later_cross_channel_rejection_ends_relaxed_presence(self):
        """Relaxed entry before the sibling's values arrive, then the sibling
        shows the stronger signal: rejection must count as weak windows so
        presence exits through the normal hysteresis instead of latching on
        energy alone."""
        import main
        proc, seen = self._proc(True, 0.3)
        proc._pump_state = None
        other = main.SideProcessor("right", main.DBHolder(TestWriteVitalsResilience()._make_db()))
        proc._other = other
        np.random.seed(7)
        sig = make_bcg_signal(62, 15, noise_level=0.05) * 0.6
        states = []
        with patch("main._autocorr_quality", return_value=0.3):
            for cycle in range(1 + proc._presence.exit_count):
                if cycle == 1:
                    other._last_med_std = proc._presence.enter_threshold * 2
                    other._last_acr_qual = 0.8
                with patch("main.time.time", return_value=1_000_000.0 + cycle * 61):
                    proc.ingest(sig)
                states.append(proc._presence.state)
        assert states[0] == PresenceDetector.PRESENT
        assert states[-1] == PresenceDetector.ABSENT
        # Only the window before rejection produced vitals; the rejected
        # windows advance the exit count but are never submitted.
        assert len(seen) == 1


class TestSideProcessorAbsenceThrottle:
    """_maybe_write must update _last_write on 'no user' so return from
    extended absence doesn't trigger burst processing until the first write
    succeeds (#325)."""

    def test_last_write_advances_on_absence(self):
        """When presence is not detected, _last_write should be advanced so
        the next ingest call does not immediately re-enter the heavy
        signal-processing path."""
        np.random.seed(42)
        proc = SideProcessor("left", db_holder=None)
        # Simulate extended absence — _last_write far in the past.
        proc._last_write = time.time() - 3600  # 1 hour ago
        assert time.time() - proc._last_write > VITALS_INTERVAL_S

        # Feed low-amplitude noise (empty bed).
        samples = make_noise(duration_s=15, amplitude=100).astype(np.int32)
        proc.ingest(samples)

        # _last_write must have been moved forward to now-ish so the NEXT
        # ingest within VITALS_INTERVAL_S will short-circuit at the cadence
        # check rather than running presence detection + suppression again.
        assert time.time() - proc._last_write < VITALS_INTERVAL_S, \
            "absence skip must update _last_write to bound burst processing"


class TestIntegration:
    """Verify that pipeline components work together on realistic signals."""

    def test_full_pipeline_on_bcg_signal(self):
        """bandpass -> autocorr -> SHS -> HR for a 30s BCG window."""
        np.random.seed(42)
        target_hr = 68
        sig = make_bcg_signal(target_hr, duration_s=30, noise_level=0.05)

        # Presence detection should recognize this as a person
        filt = _bandpass(sig, 1.0, 10.0, FS)
        std = float(np.std(filt))
        acr_q = _autocorr_quality(sig, FS)

        pd = PresenceDetector()
        present = pd.update(std, acr_q)
        assert present is True

        # HR should be close to target
        hr, score = subharmonic_summation_hr(sig, FS)
        assert hr is not None
        assert abs(hr - target_hr) < 6

    def test_empty_bed_pipeline(self):
        """Empty bed noise should produce ABSENT and no HR."""
        np.random.seed(42)
        sig = make_noise(duration_s=30, amplitude=50_000)

        filt = _bandpass(sig, 1.0, 10.0, FS)
        std = float(np.std(filt))
        acr_q = _autocorr_quality(sig, FS)

        pd = PresenceDetector()
        present = pd.update(std, acr_q)

        hr, score = subharmonic_summation_hr(sig, FS)

        # At least one of these should indicate "nobody home"
        assert not present or hr is None or score < 0.15


# ===================================================================
# FrzHealthPumpState — asymmetric pump-coupling guard
# ===================================================================

class TestFrzHealthPumpState:
    """Tracks per-side pump RPM from frzHealth records and identifies
    asymmetric pump-on configurations (own pump active, other idle) that
    cause phantom presence on Pod 3. Bug observed live 2026-05-02:
    right-side heating with pump@2000RPM produced 23 vitals rows in
    30 min with no occupant."""

    def test_ignores_non_frzhealth_records(self):
        ps = FrzHealthPumpState()
        ps.update({"type": "piezo-dual", "left": {"pumpRpm": 5000}, "right": {"pumpRpm": 5000}})
        assert ps.is_side_pump_active("left") is False
        assert ps.is_side_pump_active("right") is False

    def test_marks_pump_active_above_threshold(self):
        ps = FrzHealthPumpState()
        ps.update({
            "type": "frzHealth",
            "left": {"pumpRpm": 0},
            "right": {"pumpRpm": PUMP_ACTIVE_RPM_MIN + 100},
        })
        assert ps.is_side_pump_active("left") is False
        assert ps.is_side_pump_active("right") is True

    def test_below_threshold_is_idle(self):
        ps = FrzHealthPumpState()
        ps.update({
            "type": "frzHealth",
            "left": {"pumpRpm": PUMP_ACTIVE_RPM_MIN - 1},
            "right": {"pumpRpm": PUMP_ACTIVE_RPM_MIN - 1},
        })
        assert ps.is_side_pump_active("left") is False
        assert ps.is_side_pump_active("right") is False

    def test_alternative_field_names(self):
        """Different firmware versions emit pumpRpm / pump_rpm / rpm /
        pumpDuty. The state tracker must read all of them."""
        ps = FrzHealthPumpState()
        ps.update({
            "type": "frzHealth",
            "left": {"pump_rpm": 2000},
            "right": {"rpm": 2000},
        })
        assert ps.is_side_pump_active("left") is True
        assert ps.is_side_pump_active("right") is True

    def test_pumpRPM_uppercase_variant(self):
        """Firmware may emit pumpRPM (all-caps RPM); main.py:196 lists it
        but only the lowercase variants were exercised before."""
        ps = FrzHealthPumpState()
        ps.update({
            "type": "frzHealth",
            "left": {"pumpRPM": 2000},
            "right": {"pumpRPM": 0},
        })
        assert ps.is_side_pump_active("left") is True
        assert ps.is_side_pump_active("right") is False

    def test_pumpDuty_fallback(self):
        ps = FrzHealthPumpState()
        ps.update({
            "type": "frzHealth",
            "left": {"pumpDuty": 50},
            "right": {"pumpDuty": 0},
        })
        assert ps.is_side_pump_active("left") is True
        assert ps.is_side_pump_active("right") is False

    def test_captured_nats_nested_pump_rpm(self):
        """Field Pod 5 frzHealth carries side.pump.rpm, not flat pumpRpm."""
        ps = FrzHealthPumpState()
        ps.update({
            "type": "frzHealth",
            "left": {"pump": {"mode": "pwm", "rpm": 1868, "water": True}},
            "right": {"pump": {"mode": "pwm", "rpm": 0, "water": True}},
        })
        assert ps.is_side_pump_active("left") is True
        assert ps.is_side_pump_active("right") is False

    def test_is_asymmetric_true_when_only_own_side_running(self):
        ps = FrzHealthPumpState()
        ps.update({
            "type": "frzHealth",
            "left": {"pumpRpm": 0},
            "right": {"pumpRpm": 2000},
        })
        # The exact live observation: right is heating, left is off.
        assert ps.is_asymmetric_for("right") is True
        assert ps.is_asymmetric_for("left") is False

    def test_is_asymmetric_false_when_both_running(self):
        ps = FrzHealthPumpState()
        ps.update({
            "type": "frzHealth",
            "left": {"pumpRpm": 2000},
            "right": {"pumpRpm": 2000},
        })
        # Both pumps on → not asymmetric. The symmetric case is caught
        # by is_symmetric_active() instead — see test below.
        assert ps.is_asymmetric_for("left") is False
        assert ps.is_asymmetric_for("right") is False
        assert ps.is_symmetric_active() is True

    def test_is_symmetric_active_only_when_both_running(self):
        ps = FrzHealthPumpState()
        # Both off
        ps.update({
            "type": "frzHealth",
            "left": {"pumpRpm": 0},
            "right": {"pumpRpm": 0},
        })
        assert ps.is_symmetric_active() is False
        # Asymmetric (right only)
        ps.update({
            "type": "frzHealth",
            "left": {"pumpRpm": 0},
            "right": {"pumpRpm": 2000},
        })
        assert ps.is_symmetric_active() is False
        # Both on (Pod 5 live: 1940 / 2004 → beat 64/min in cardiac band)
        ps.update({
            "type": "frzHealth",
            "left": {"pumpRpm": 1940},
            "right": {"pumpRpm": 2004},
        })
        assert ps.is_symmetric_active() is True

    def test_is_asymmetric_false_when_both_idle(self):
        ps = FrzHealthPumpState()
        ps.update({
            "type": "frzHealth",
            "left": {"pumpRpm": 0},
            "right": {"pumpRpm": 0},
        })
        assert ps.is_asymmetric_for("left") is False
        assert ps.is_asymmetric_for("right") is False

    def test_guard_period_after_pump_off(self):
        """After own-side pump turns off, ringing in piezo continues for
        a few seconds — keep the gate active during that trailing window."""
        ps = FrzHealthPumpState()
        # Pump on
        ps.update({
            "type": "frzHealth",
            "left": {"pumpRpm": 0},
            "right": {"pumpRpm": 2000},
        })
        assert ps.is_side_pump_active("right") is True

        # Pump off — should still be "active" within guard
        ps.update({
            "type": "frzHealth",
            "left": {"pumpRpm": 0},
            "right": {"pumpRpm": 0},
        })
        assert ps.is_side_pump_active("right") is True
        assert ps.is_asymmetric_for("right") is True

    def test_guard_period_expires(self):
        ps = FrzHealthPumpState()
        ps.update({
            "type": "frzHealth",
            "left": {"pumpRpm": 0},
            "right": {"pumpRpm": 2000},
        })
        ps.update({
            "type": "frzHealth",
            "left": {"pumpRpm": 0},
            "right": {"pumpRpm": 0},
        })
        # Force guard expiry
        ps._pump_off_at["right"] = time.monotonic() - PUMP_OFF_GUARD_S - 1
        assert ps.is_side_pump_active("right") is False

    def test_handles_malformed_record_safely(self):
        ps = FrzHealthPumpState()
        # No left/right keys
        ps.update({"type": "frzHealth"})
        # Wrong types
        ps.update({"type": "frzHealth", "left": "not a dict", "right": [1, 2, 3]})
        # Non-numeric rpm
        ps.update({"type": "frzHealth", "left": {"pumpRpm": "abc"}, "right": {"pumpRpm": None}})
        assert ps.is_side_pump_active("left") is False
        assert ps.is_side_pump_active("right") is False



# ===================================================================
# Single-sleeper vitals merge
# ===================================================================


class _Mode:
    def __init__(self, home):
        self.home = home

    def home_side(self):
        return self.home

    def active_sides(self):
        return (self.home,) if self.home else ("left", "right")


class _Clock:
    def __init__(self):
        self.t = 0.0

    def __call__(self):
        return self.t


class TestSingleSleeperVitals:
    """A solo left sleeper who rolls onto the empty right side shows up on
    the right piezo with the same heartbeat, and those rows used to be
    filed under the right side. With the right side in away mode they
    belong to the left sleeper's series."""

    def _router(self, home="left"):
        import main
        conn = TestWriteVitalsResilience()._make_db()
        clock = _Clock()
        router = main.SingleSleeperVitals(main.DBHolder(conn), _Mode(home), clock=clock)
        return router, conn, clock

    @staticmethod
    def _cand(side, hr, q, minute=0):
        from datetime import datetime, timezone
        import main
        ts = datetime.fromtimestamp(1_777_000_000 + minute * 60, tz=timezone.utc)
        return main.VitalsCandidate(side, ts, hr, 40.0, 15.0, q, None, hr)

    @staticmethod
    def _rows(conn):
        return conn.execute(
            "SELECT v.side, v.heart_rate, q.quality_score FROM vitals v "
            "JOIN vitals_quality q ON q.vitals_id = v.id ORDER BY v.id").fetchall()

    def test_no_active_sleepers_discards_pending_and_new_vitals(self):
        router, conn, clock = self._router()
        router.submit(self._cand("left", 63.0, 0.3))
        router._mode.active_sides = lambda: ()
        clock.t += 60
        router.tick()
        assert router.submit(self._cand("right", 62.0, 0.7)) is True
        router.flush()
        assert self._rows(conn) == []

    def test_pair_writes_best_quality_under_home(self):
        router, conn, clock = self._router()
        assert router.submit(self._cand("left", 63.0, 0.3)) is True
        clock.t += 20
        assert router.submit(self._cand("right", 62.0, 0.7)) is True
        assert self._rows(conn) == [("left", 62.0, 0.7)]

    def test_higher_quality_wins_and_tie_keeps_earlier(self):
        router, conn, clock = self._router()
        router.submit(self._cand("right", 62.0, 0.5))
        router.submit(self._cand("left", 63.0, 0.5))
        assert self._rows(conn) == [("left", 62.0, 0.5)]  # pending kept on tie
        router.submit(self._cand("right", 60.0, 0.2))
        router.submit(self._cand("left", 61.0, 0.9))
        assert self._rows(conn)[-1] == ("left", 61.0, 0.9)

    def test_away_side_alone_is_written_as_home(self):
        # Fully rolled over: only the away side sees a heartbeat.
        router, conn, clock = self._router()
        router.submit(self._cand("right", 58.0, 0.6, minute=0))
        clock.t += 60
        router.submit(self._cand("right", 59.0, 0.6, minute=1))
        assert self._rows(conn) == [("left", 58.0, 0.6)]
        clock.t += 60
        router.tick()
        assert self._rows(conn) == [("left", 58.0, 0.6), ("left", 59.0, 0.6)]

    def test_tick_waits_for_partner_window(self):
        router, conn, clock = self._router()
        router.submit(self._cand("left", 63.0, 0.4))
        clock.t += 59
        router.tick()
        assert self._rows(conn) == []
        clock.t += 1
        router.tick()
        assert self._rows(conn) == [("left", 63.0, 0.4)]

    def test_right_home_mirrors(self):
        router, conn, clock = self._router(home="right")
        router.submit(self._cand("left", 70.0, 0.9))
        router.submit(self._cand("right", 71.0, 0.1))
        assert self._rows(conn) == [("right", 70.0, 0.9)]

    def test_per_side_mode_writes_each_side(self):
        router, conn, clock = self._router(home=None)
        router.submit(self._cand("left", 63.0, 0.4))
        router.submit(self._cand("right", 58.0, 0.6))
        assert self._rows(conn) == [("left", 63.0, 0.4), ("right", 58.0, 0.6)]

    def test_mode_switch_flushes_held_candidate_to_its_home(self):
        router, conn, clock = self._router()
        router.submit(self._cand("right", 58.0, 0.6))
        router._mode.home = None
        router.submit(self._cand("right", 59.0, 0.6))
        assert self._rows(conn) == [("left", 58.0, 0.6), ("right", 59.0, 0.6)]

    def test_flush_on_shutdown(self):
        router, conn, clock = self._router()
        router.submit(self._cand("left", 63.0, 0.4))
        router.flush()
        assert self._rows(conn) == [("left", 63.0, 0.4)]
        router.flush()
        assert len(self._rows(conn)) == 1

    def test_side_processor_routes_through_sink(self):
        import main
        conn = TestWriteVitalsResilience()._make_db()
        proc = main.SideProcessor("right", main.DBHolder(conn))
        seen = []
        proc.sink = lambda cand: seen.append(cand) or True
        signal = make_bcg_signal(60, 70)
        with patch("main.time.time", return_value=1_000_000.0):
            proc._presence.update = lambda *a, **kw: True
            proc.ingest(signal)
        assert len(seen) == 1 and seen[0].side == "right"
        assert self._rows(conn) == []


class TestSingleSleeperVitalsRetry:
    """A held (accepted) candidate must survive a failed write and be
    retried, not dropped."""

    def _flaky(self, monkeypatch, fails):
        import main
        real = main.write_vitals
        state = {"fails": fails}

        def flaky(*a, **kw):
            if state["fails"] > 0:
                state["fails"] -= 1
                return False
            return real(*a, **kw)
        monkeypatch.setattr(main, "write_vitals", flaky)

    def test_flush_failure_keeps_candidate_for_retry(self, monkeypatch):
        t = TestSingleSleeperVitals()
        router, conn, clock = t._router()
        self._flaky(monkeypatch, fails=1)
        router.submit(t._cand("right", 58.0, 0.6))
        clock.t += 60
        router.tick()                                   # write fails
        assert t._rows(conn) == []
        clock.t += 60
        router.tick()                                   # retried
        assert t._rows(conn) == [("left", 58.0, 0.6)]

    def test_paired_write_failure_keeps_best_for_retry(self, monkeypatch):
        t = TestSingleSleeperVitals()
        router, conn, clock = t._router()
        self._flaky(monkeypatch, fails=1)
        router.submit(t._cand("left", 63.0, 0.3))
        assert router.submit(t._cand("right", 62.0, 0.7)) is True   # accepted, held
        assert t._rows(conn) == []
        clock.t += 60
        router.tick()
        assert t._rows(conn) == [("left", 62.0, 0.7)]

    def test_same_side_repeat_is_refused_while_older_is_unwritten(self, monkeypatch):
        t = TestSingleSleeperVitals()
        router, conn, clock = t._router()
        self._flaky(monkeypatch, fails=1)
        router.submit(t._cand("right", 58.0, 0.6, minute=0))
        # Flushing the older held row fails: refuse the new one so the
        # side keeps it and resubmits, instead of dropping the older row.
        assert router.submit(t._cand("right", 59.0, 0.6, minute=1)) is False
        assert router.submit(t._cand("right", 59.0, 0.6, minute=1)) is True
        assert t._rows(conn) == [("left", 58.0, 0.6)]

    @pytest.mark.parametrize("next_quality", [0.2, 0.9])
    def test_failed_pair_is_not_paired_with_next_interval(self, monkeypatch, next_quality):
        t = TestSingleSleeperVitals()
        router, conn, clock = t._router()
        self._flaky(monkeypatch, fails=1)
        router.submit(t._cand("left", 63.0, 0.3))
        router.submit(t._cand("right", 62.0, 0.7))  # completed pair fails
        clock.t += 60
        assert router.submit(t._cand("left", 70.0, next_quality, minute=1))
        router.flush()
        assert t._rows(conn) == [("left", 62.0, 0.7), ("left", 70.0, next_quality)]

    def test_failed_retry_refuses_next_interval(self, monkeypatch):
        t = TestSingleSleeperVitals()
        router, conn, clock = t._router()
        self._flaky(monkeypatch, fails=2)
        router.submit(t._cand("left", 63.0, 0.3))
        router.submit(t._cand("right", 62.0, 0.7))
        newer = t._cand("left", 70.0, 0.9, minute=1)
        assert router.submit(newer) is False
        assert t._rows(conn) == []
        assert router.submit(newer) is True
        router.flush()
        assert t._rows(conn) == [("left", 62.0, 0.7), ("left", 70.0, 0.9)]

    def test_failed_timeout_is_not_repaired_with_late_partner(self, monkeypatch):
        t = TestSingleSleeperVitals()
        router, conn, clock = t._router()
        self._flaky(monkeypatch, fails=1)
        router.submit(t._cand("right", 62.0, 0.7))
        clock.t += 60
        router.tick()
        router.submit(t._cand("left", 70.0, 0.9, minute=1))
        router.flush()
        assert t._rows(conn) == [("left", 62.0, 0.7), ("left", 70.0, 0.9)]


@pytest.mark.parametrize("pump_gated", [False, True])
def test_main_flushes_pending_vitals_during_idle_poll(monkeypatch, tmp_path, pump_gated):
    """The follower can flush a lone row without yielding another record."""
    import main
    t = TestSingleSleeperVitals()
    router, conn, clock = t._router()
    router.submit(t._cand("right", 62.0, 0.7))
    monkeypatch.setattr(main, "BIOMETRICS_DB", tmp_path / "biometrics.db")
    monkeypatch.setattr(main, "open_biometrics_db", lambda: conn)
    monkeypatch.setattr(main, "SingleSleeperVitals", lambda *args: router)
    monkeypatch.setattr(main, "report_health", lambda *args: None)

    monkeypatch.setattr(main, "KNOWN_RECORD_TYPES", {"piezo-dual"})
    monkeypatch.setattr(main.PumpGate, "check", lambda *args: True)

    class IdleFollower:
        def read_records(self, on_poll):
            if pump_gated:
                on_poll()
                yield {"type": "piezo-dual", "left1": b"\x00" * 4, "right1": b"\x00" * 4}
            clock.t += 60
            on_poll()
            # Assert before main's shutdown flush can mask missing idle work.
            assert t._rows(conn) == [("left", 62.0, 0.7)]

    monkeypatch.setattr(main, "create_follower", lambda *a, **kw: IdleFollower())
    main.main()


class TestBedPresenceGate:
    """Piezo presence passes on bed vibration with nobody there (a prime, the
    pump); the sleep-detector's capacitance presence vetoes it."""

    def _run(self, occupied):
        import main
        conn = TestWriteVitalsResilience()._make_db()
        proc = main.SideProcessor("left", main.DBHolder(conn))
        seen = []
        proc.sink = lambda cand: seen.append(cand) or True
        if occupied != "unset":
            proc.bed_occupied = lambda: occupied
        signal = make_bcg_signal(60, 70)
        with patch("main.time.time", return_value=1_000_000.0):
            proc._presence.update = lambda *a, **kw: True
            proc.ingest(signal)
        return proc, seen

    def test_no_vitals_when_the_bed_reads_empty(self):
        proc, seen = self._run(False)
        assert seen == []
        # Same bookkeeping as piezo absence: no burst on the next ingest.
        assert proc._last_write == 1_000_000.0

    def test_vitals_when_the_bed_reads_occupied(self):
        _, seen = self._run(True)
        assert len(seen) == 1

    def test_unknown_bed_presence_leaves_piezo_presence_alone(self):
        _, seen = self._run(None)
        assert len(seen) == 1

    def test_no_gate_configured(self):
        _, seen = self._run("unset")
        assert len(seen) == 1


class TestDetectorCheckpointVitals:
    """Real detector → checkpoint → reader → unmocked piezo/vitals pipeline."""

    @staticmethod
    def detector(monkeypatch):
        health = type(sys)("common.health")
        health.report_health = lambda *a, **kw: None
        monkeypatch.setitem(sys.modules, "common.health", health)
        spec = importlib.util.spec_from_file_location(
            "common.calibration", Path(__file__).resolve().parent.parent / "common/calibration.py")
        calibration = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(calibration)
        monkeypatch.setitem(sys.modules, "common.calibration", calibration)
        monkeypatch.setattr(sys.modules["common.dialect"], "log_capsense_status_once", lambda *a: None, raising=False)
        spec = importlib.util.spec_from_file_location(
            "gate_sleep_detector", Path(__file__).resolve().parent.parent / "sleep-detector/main.py")
        detector = importlib.util.module_from_spec(spec)
        monkeypatch.setitem(sys.modules, spec.name, detector)
        spec.loader.exec_module(detector)
        return detector

    @staticmethod
    def tracker(detector, side="left"):
        import sqlite3
        conn = sqlite3.connect(":memory:")
        conn.executescript("""
            CREATE TABLE movement (side TEXT, timestamp INTEGER, total_movement INTEGER,
                PRIMARY KEY(side, timestamp));
            CREATE TABLE sleep_records (id INTEGER PRIMARY KEY, side TEXT,
                entered_bed_at INTEGER, left_bed_at INTEGER, sleep_duration_seconds INTEGER,
                times_exited_bed INTEGER, present_intervals TEXT, not_present_intervals TEXT,
                created_at INTEGER);
        """)
        return detector.SessionTracker(side, detector.DBHolder(conn), None, detector.PumpGateCapSense())

    @staticmethod
    def frame(level=1000, side="left"):
        return {"type": "capSense", side: {"out": level, "cen": level, "in": level}}

    def feed(self, tracker, start, seconds, level):
        for offset in range(0, seconds, 5):
            tracker.process(start + offset, self.frame(level, tracker.side))
        return start + seconds

    @staticmethod
    def vitals(path, now, expected):
        import main
        from common.bed_presence import BedPresence
        bed = BedPresence(path, wall=lambda: now)
        assert bed.occupied("left") is expected
        seen = []
        proc = main.SideProcessor("left", main.DBHolder(TestWriteVitalsResilience()._make_db()))
        proc.sink = lambda cand: seen.append(cand) or True
        proc.bed_occupied = lambda: bed.occupied("left")
        with patch("main.time.time", return_value=now):
            proc.ingest(make_bcg_signal(60, 70))
        assert len(seen) == (0 if expected is False else 1)

    @pytest.mark.parametrize("scenario", ["occupied_bootstrap", "missing_side", "lost_side"])
    def test_unknown_capacitance_does_not_suppress_valid_vitals(self, monkeypatch, tmp_path, scenario):
        detector = self.detector(monkeypatch)
        tracker = self.tracker(detector)
        now = time.time()
        if scenario == "occupied_bootstrap":
            self.feed(tracker, now - 7200, 7200, 1600)
        elif scenario == "lost_side":
            ts = self.feed(tracker, now - 2400, 600, 1600)
            self.feed(tracker, ts, 1200, 1000)
            assert tracker.baseline.absence_ready
        if scenario != "occupied_bootstrap":
            for offset in range(0, 600, 5):
                tracker.process(now - 600 + offset, self.frame(side="right"))
        path = tmp_path / "state.json"
        assert detector.save_state(path, [tracker])
        self.vitals(path, now, None)

    def test_unloading_enables_empty_bed_veto_and_survives_restart_and_profile_reuse(self, monkeypatch, tmp_path):
        detector = self.detector(monkeypatch)
        tracker = self.tracker(detector)
        now = time.time()
        ts = self.feed(tracker, now - 2400, 600, 1600)
        self.feed(tracker, ts, 1800, 1000)
        assert tracker.baseline.absence_ready
        path = tmp_path / "state.json"
        assert detector.save_state(path, [tracker])
        self.vitals(path, now, False)
        restored = self.tracker(detector)
        restored.restore(tracker.snapshot(), now)
        # A restart requires fresh evidence even with a trusted baseline.
        assert restored.snapshot()["vitals_presence"] is None
        restored.process(now, self.frame())
        assert detector.save_state(path, [restored])
        self.vitals(path, now, False)
        profile = detector.AdaptiveBaseline.from_profile(tracker.baseline.to_params(), "capSense", now)
        assert profile.absence_ready
        restored.baseline = profile
        self.feed(restored, now + 5, 60, 1600)
        assert detector.save_state(path, [restored])
        self.vitals(path, now + 65, True)

    def test_untrusted_seed_stays_untrusted_through_state_and_profile(self, monkeypatch):
        detector = self.detector(monkeypatch)
        tracker = self.tracker(detector)
        self.feed(tracker, time.time() - 600, 600, 1600)
        assert not detector.AdaptiveBaseline.from_state(tracker.baseline.snapshot()).absence_ready
        params = tracker.baseline.to_params()
        assert not detector.AdaptiveBaseline.from_profile(params, "capSense", 1).absence_ready
        params.pop("absence_ready")
        assert not detector.AdaptiveBaseline.from_profile(params, "capSense", 1).absence_ready
        tracker.baseline.absence_ready = True
        tracker.baseline.reseed({"out": 1600, "cen": 1600, "in": 1600}, "cap-reset")
        assert not tracker.baseline.absence_ready

    def test_merged_absence_requires_both_sides_and_away_presence_keeps_vitals(self, monkeypatch, tmp_path):
        detector = self.detector(monkeypatch)
        home, away = self.tracker(detector), self.tracker(detector, "right")
        now = time.time()
        for tracker in (home, away):
            tracker.baseline = detector.AdaptiveBaseline("capSense", {"out": 1000, "cen": 1000, "in": 1000}, 300, absence_ready=True)
        path = tmp_path / "state.json"
        detector.process_single_sleeper(home, away, now, self.frame())
        detector.save_state(path, [home, away])
        self.vitals(path, now, None)
        both = self.frame()
        both["right"] = self.frame(1600, "right")["right"]
        detector.process_single_sleeper(home, away, now + 5, both)
        detector.save_state(path, [home, away])
        self.vitals(path, now + 5, True)
        both["right"] = self.frame()["left"]
        for offset in range(10, 60, 5):
            detector.process_single_sleeper(home, away, now + offset, both)
        detector.save_state(path, [home, away])
        self.vitals(path, now + 60, False)


    @pytest.mark.parametrize("record", [
        {"type": "capSense", "left": {"status": 0}},
        {"type": "capSense", "left": {"out": 1000}},
        {"type": "capSense", "left": {"out": float("nan"), "cen": 1000, "in": 1000}},
        {"type": "capSense2", "left": {"values": [-1.0] * 8}},
        {"type": "capSense2", "left": {"values": [1000.0] * 5}},
    ])
    def test_invalid_side_payload_cannot_refresh_empty_evidence(self, monkeypatch, tmp_path, record):
        detector = self.detector(monkeypatch)
        tracker = self.tracker(detector)
        now = time.time()
        tracker.baseline = detector.AdaptiveBaseline("capSense", {"out": 1000, "cen": 1000, "in": 1000}, 300, absence_ready=True)
        tracker.process(now - 5, self.frame())
        assert tracker.snapshot()["vitals_presence"] is False
        tracker.process(now, record)
        path = tmp_path / "state.json"
        detector.save_state(path, [tracker])
        self.vitals(path, now, None)

# ===================================================================
# Beat detection wiring
# ===================================================================


def _hb_db():
    import sqlite3
    import main
    conn = TestWriteVitalsResilience()._make_db()
    conn.execute(
        """CREATE TABLE heartbeats (
            id INTEGER PRIMARY KEY AUTOINCREMENT, side TEXT, timestamp INTEGER,
            beats TEXT, quality REAL, UNIQUE(side, timestamp))"""
    )
    return conn, main.DBHolder(conn)


def _hb_rows(conn):
    import json
    return [(side, ts, json.loads(beats), q) for side, ts, beats, q in conn.execute(
        "SELECT side, timestamp, beats, quality FROM heartbeats ORDER BY side, timestamp")]


class TestHeartbeatStorage:
    def test_write_and_ignore_replayed_minute(self):
        import main
        from beats import Chunk
        conn, holder = _hb_db()
        chunk = Chunk(1_790_000_040, [120, 1110, None, 3050], 0.8766)
        assert main.write_heartbeats(holder, "left", chunk) is True
        assert main.write_heartbeats(holder, "left", chunk) is True  # restart replay
        assert _hb_rows(conn) == [("left", 1_790_000_040, [120, 1110, None, 3050], 0.877)]

    def test_missing_table_is_reported_not_raised(self):
        import main
        from beats import Chunk
        conn = TestWriteVitalsResilience()._make_db()
        assert main.write_heartbeats(main.DBHolder(conn), "left", Chunk(60, [1], 0.5)) is False


class TestBeatFrontRouting:
    def _front(self, home):
        import main
        conn, holder = _hb_db()
        return main.BeatFront(holder, _Mode(home)), conn

    def test_per_side_writes_each_side(self):
        from beats import Chunk
        front, conn = self._front(None)
        front._write({"left": [Chunk(60, [0, 1000], 0.9)], "right": [Chunk(60, [5, 1005], 0.7)]})
        assert [(r[0], r[1]) for r in _hb_rows(conn)] == [("left", 60), ("right", 60)]

    def test_single_sleeper_keeps_the_better_side_under_home(self):
        from beats import Chunk
        front, conn = self._front("left")
        # Rolled onto the right: its chunk has more beats this minute.
        front._write({"left": [Chunk(60, [0, None, 3000], 0.6)],
                      "right": [Chunk(60, [0, 1000, 2000, 3000], 0.9)]})
        assert _hb_rows(conn) == [("left", 60, [0, 1000, 2000, 3000], 0.9)]

    def _occupied(self, front, left_open, right_open):
        """Both sides present, each tracker still open at the given minute."""
        front._was_present = {"left": True, "right": True}
        front.trackers["left"]._chunk_start = left_open
        front.trackers["right"]._chunk_start = right_open

    def test_single_sleeper_waits_for_the_other_side_to_finish_the_minute(self):
        from beats import Chunk
        front, conn = self._front("left")
        # Left finishes minute 60 first; right is still inside it.
        self._occupied(front, 120, 60)
        front._write({"left": [Chunk(60, [0, None, 3000], 0.6)], "right": []})
        assert _hb_rows(conn) == []
        # Right finishes it on a later record with the better chunk.
        self._occupied(front, 120, 120)
        front._write({"left": [], "right": [Chunk(60, [0, 1000, 2000, 3000], 0.9)]})
        assert _hb_rows(conn) == [("left", 60, [0, 1000, 2000, 3000], 0.9)]

    def test_a_minute_only_one_side_saw_is_stored_once_the_other_moves_on(self):
        from beats import Chunk
        front, conn = self._front("left")
        self._occupied(front, 120, None)
        front.trackers["right"]._last_committed_end = 100.0
        front._write({"left": [Chunk(60, [0, 1000], 0.8)], "right": []})
        assert _hb_rows(conn) == []
        front.trackers["right"]._last_committed_end = 130.0
        front._write({"left": [], "right": []})
        assert _hb_rows(conn) == [("left", 60, [0, 1000], 0.8)]

    def test_a_held_minute_is_not_kept_past_the_hold_limit(self):
        import main
        from beats import Chunk
        front, conn = self._front("left")
        self._occupied(front, 120, 60)  # right never moves on
        front._write({"left": [Chunk(60, [0, 1000], 0.8)], "right": []})
        front._latest_ts = 120.0 + main.HEARTBEAT_HOLD_MAX_S + 1
        front._write({"left": [], "right": []})
        assert _hb_rows(conn) == [("left", 60, [0, 1000], 0.8)]

    def test_switching_sensor_starts_the_minute_with_a_break(self):
        """The two trackers' beat anchors differ, so no interval may span
        a minute from one sensor and the next from the other."""
        from beats import Chunk
        front, conn = self._front("left")
        front._write({"left": [Chunk(60, [0, 1000, 2000], 0.9)], "right": [Chunk(60, [80], 0.5)]})
        front._write({"left": [Chunk(120, [0], 0.5)], "right": [Chunk(120, [80, 1080, 2080], 0.9)]})
        front._write({"left": [], "right": [Chunk(180, [None, 40, 1040], 0.9)]})
        assert [r[2] for r in _hb_rows(conn)] == [[0, 1000, 2000], [None, 80, 1080, 2080], [None, 40, 1040]]

    def test_a_held_minute_keeps_the_home_side_it_was_queued_for(self):
        from beats import Chunk
        front, conn = self._front("left")
        self._occupied(front, 120, 60)  # right still inside minute 60
        front._write({"left": [Chunk(60, [0, 1000], 0.8)], "right": []})
        front._mode.home = "right"
        self._occupied(front, 120, 120)
        front._write({"left": [], "right": []})
        assert _hb_rows(conn) == [("left", 60, [0, 1000], 0.8)]

    def test_leaving_single_sleeper_mode_stores_held_minutes_first(self):
        from beats import Chunk
        front, conn = self._front("left")
        self._occupied(front, 120, 60)
        front._write({"left": [Chunk(60, [0, 1000], 0.8)], "right": []})
        front._mode.home = None
        front._write({"left": [Chunk(120, [0, 1000], 0.8)], "right": [Chunk(120, [5, 1005], 0.7)]})
        assert [(r[0], r[1]) for r in _hb_rows(conn)] == [("left", 60), ("left", 120), ("right", 120)]

    def test_entering_single_sleeper_mode_breaks_at_a_sensor_switch(self):
        """Per-side minutes from the left sensor, then the right sensor wins
        under the left side: no interval may span the two."""
        from beats import Chunk
        front, conn = self._front(None)
        front._write({"left": [Chunk(60, [0, 1000], 0.9)], "right": []})
        front._mode.home = "left"
        front._write({"left": [Chunk(120, [0], 0.2)], "right": [Chunk(120, [80, 1080], 0.9)]})
        assert [r[2] for r in _hb_rows(conn)] == [[0, 1000], [None, 80, 1080]]

    def test_leaving_the_bed_stores_the_minute_in_progress(self):
        import main
        import numpy as np
        conn, holder = _hb_db()
        here = {"left": True}
        front = main.BeatFront(holder, _Mode(None), present=lambda s: here.get(s, False))
        flushes = []
        tr = front.trackers["left"]
        tr.push = lambda *a, **k: None
        tr.take_chunks = lambda flush_before=None: flushes.append(flush_before) or []
        x = np.zeros(5)
        front.push(0.0, x, None, x, None)
        here["left"] = False
        front.push(1.0, x, None, x, None)
        assert flushes == [None, float("inf")]

    def test_a_failed_write_is_retried(self):
        import main
        from beats import Chunk
        conn = TestWriteVitalsResilience()._make_db()
        holder = main.DBHolder(conn)
        now = [0.0]
        front = main.BeatFront(holder, _Mode(None), clock=lambda: now[0])
        front._write({"left": [Chunk(60, [0, 1000], 0.8)], "right": []})
        assert holder.write_failures == 1
        conn.execute("CREATE TABLE heartbeats (id INTEGER PRIMARY KEY AUTOINCREMENT, side TEXT, "
                     "timestamp INTEGER, beats TEXT, quality REAL, UNIQUE(side, timestamp))")
        now[0] += main.HEARTBEAT_RETRY_INTERVAL_S
        front._write({"left": [], "right": []})
        assert _hb_rows(conn) == [("left", 60, [0, 1000], 0.8)]
        assert holder.write_failures == 0

    def test_beats_are_stored_compactly(self):
        import main
        from beats import Chunk
        conn, holder = _hb_db()
        main.write_heartbeats(holder, "left", Chunk(60, [0, None, 1000], 0.8))
        assert conn.execute("SELECT beats FROM heartbeats").fetchone()[0] == "[0,null,1000]"

    def test_both_trackers_get_the_other_side_as_reference(self):
        import numpy as np
        front, _ = self._front(None)
        calls = {}
        for side, tr in front.trackers.items():
            tr.push = (lambda s: lambda ts, o1, o2, r1, r2, masked=False: calls.setdefault(s, (o1, r1)))(side)
            tr.take_chunks = lambda *a, **k: []
        l1, r1 = np.full(5, 1), np.full(5, 2)
        front.push(0.0, l1, None, r1, None)
        assert calls["left"][0] is l1 and calls["left"][1] is r1
        assert calls["right"][0] is r1 and calls["right"][1] is l1

    def _spy(self, front):
        calls = {"left": [], "right": []}
        for side, tr in front.trackers.items():
            tr.push = (lambda s: lambda *a, masked=False: calls[s].append("masked" if masked else "push"))(side)
            tr.gap = (lambda s: lambda: calls[s].append("gap"))(side)
            tr.take_chunks = lambda *a, **k: []
        return calls

    def test_only_present_sides_are_tracked(self):
        import main
        import numpy as np
        conn, holder = _hb_db()
        front = main.BeatFront(holder, _Mode(None), present=lambda s: s == "right")
        calls = self._spy(front)
        front.push(0.0, np.zeros(5), None, np.zeros(5), None)
        assert calls == {"left": [], "right": ["push"]}

    def test_leaving_the_bed_is_one_gap(self):
        import main
        import numpy as np
        conn, holder = _hb_db()
        here = {"left": True}
        front = main.BeatFront(holder, _Mode(None), present=lambda s: here.get(s, False))
        calls = self._spy(front)
        x = np.zeros(5)
        front.push(0.0, x, None, x, None)
        here["left"] = False
        front.push(1.0, x, None, x, None)
        front.push(2.0, x, None, x, None)
        here["left"] = True
        front.push(3.0, x, None, x, None)
        assert calls["left"] == ["push", "gap", "push"]
        assert calls["right"] == []

    def test_a_gated_record_is_pushed_masked_not_as_a_gap(self):
        import main
        import numpy as np
        conn, holder = _hb_db()
        front = main.BeatFront(holder, _Mode(None), present=lambda s: True)
        calls = self._spy(front)
        x = np.zeros(5)
        front.push(0.0, x, None, x, None, masked=True)
        assert calls == {"left": ["masked"], "right": ["masked"]}

    def test_rate_hint_reaches_that_sides_tracker(self, monkeypatch):
        import main
        conn, holder = _hb_db()
        front = main.BeatFront(holder, _Mode(None))
        monkeypatch.setattr(main.time, "time", lambda: 1234.0)
        front.set_rate_hint("right", 0.9)
        assert (front.trackers["right"]._hint, front.trackers["right"]._hint_at) == (0.9, 1234.0)
        assert front.trackers["left"]._hint is None

    def test_rate_hint_is_timed_by_the_record_not_the_wall_clock(self, monkeypatch):
        """Replayed records are hours old; the hint must age with them."""
        import main
        import numpy as np
        conn, holder = _hb_db()
        front = main.BeatFront(holder, _Mode(None), present=lambda s: False)
        monkeypatch.setattr(main.time, "time", lambda: 9_999_999.0)
        front.push(5000.0, np.zeros(5), None, np.zeros(5), None)
        front.set_rate_hint("left", 0.9)
        assert front.trackers["left"]._hint_at == 5000.0

    def test_empty_bed_vibration_writes_no_beats(self):
        """A steady mechanical rhythm looks like a pulse to the detector;
        with nobody present it must never reach the table."""
        import main
        import numpy as np
        conn, holder = _hb_db()
        front = main.BeatFront(holder, _Mode(None), present=lambda s: False)
        t = np.arange(500) / 500.0
        for sec in range(180):
            hum = (4e5 * np.sin(2 * np.pi * 1.9 * (t + sec))).astype(np.int32)
            front.push(1000.0 + sec, hum, hum, hum, hum)
        front.flush()
        assert _hb_rows(conn) == []


class TestRateHint:
    def test_window_rate_is_passed_to_the_beat_tracker(self, monkeypatch):
        """Each window's tracked heart rate guides the beat tracker (as a
        period); the vitals themselves are unchanged."""
        import main
        from common.biometrics.signal import WindowEstimate
        proc = main.SideProcessor("left", main.DBHolder(TestWriteVitalsResilience()._make_db()))
        written = []
        proc.sink = lambda cand: written.append(cand) or True
        hints = []
        proc.rate_hint = hints.append
        monkeypatch.setattr(proc._estimator, "estimate",
                            lambda now, *a: WindowEstimate(now, 72.0, 40.0, 15.0, 72.0, 0.9, ()))
        monkeypatch.setattr(main.PresenceDetector, "update", lambda self, *a, **k: True)
        proc.ingest(np.random.default_rng(3).normal(0, 5e5, 15 * main.SAMPLE_RATE))
        assert hints == [pytest.approx(60 / 72)]
        assert written[0].heart_rate == 72.0 and written[0].hrv == 40.0

    def test_no_hint_without_a_heart_rate(self, monkeypatch):
        import main
        from common.biometrics.signal import WindowEstimate
        proc = main.SideProcessor("left", main.DBHolder(TestWriteVitalsResilience()._make_db()))
        proc.sink = lambda cand: True
        hints = []
        proc.rate_hint = hints.append
        monkeypatch.setattr(proc._estimator, "estimate",
                            lambda now, *a: WindowEstimate(now, None, None, 15.0, None, 0.0, ()))
        monkeypatch.setattr(main.PresenceDetector, "update", lambda self, *a, **k: True)
        proc.ingest(np.random.default_rng(3).normal(0, 5e5, 15 * main.SAMPLE_RATE))
        assert hints == []



class TestHeartbeatRetryBackoff:
    @pytest.mark.parametrize('message', ['database is locked', 'disk I/O error'])
    def test_outage_backoff_preserves_order_and_limits_reconnects(self, monkeypatch, message):
        import sqlite3
        import main
        from beats import Chunk
        from unittest.mock import MagicMock
        now = [100.0]
        conn = MagicMock()
        conn.execute.side_effect = sqlite3.OperationalError(message)
        holder = main.DBHolder(conn)
        reconnect = MagicMock()
        monkeypatch.setattr(main, '_reconnect_db', reconnect)
        front = main.BeatFront(holder, _Mode(None), clock=lambda: now[0])
        chunks = [Chunk(t, [0, 1000], .8) for t in range(60, 601, 60)]
        front._write({'left': chunks})
        assert conn.execute.call_count == 1
        assert holder.write_failures == 1
        for _ in range(100):
            front._write({})
        assert conn.execute.call_count == 1
        # Even forced shutdown flush must respect backoff.
        front.flush()
        assert conn.execute.call_count == 1
        for attempt in range(2, main._DB_RECONNECT_THRESHOLD + 1):
            now[0] += main.HEARTBEAT_RETRY_INTERVAL_S
            front._write({})
            assert conn.execute.call_count == attempt
        assert reconnect.call_count == 1
        assert holder.write_failures == 0
        assert [c for _, c in front._retry] == chunks
        conn.execute.side_effect = None
        now[0] += main.HEARTBEAT_RETRY_INTERVAL_S
        front._write({'right': [Chunk(660, [0], .7)]})
        successful = conn.execute.call_args_list[main._DB_RECONNECT_THRESHOLD:]
        assert [call.args[1][1] for call in successful] == list(range(60, 661, 60))
        assert front._retry == []
        assert holder.write_failures == 0

    def test_failure_after_success_stops_and_capacity_stays_bounded(self, monkeypatch):
        import main
        from beats import Chunk
        from unittest.mock import Mock
        conn, holder = _hb_db()
        writer = Mock(side_effect=[True, False])
        monkeypatch.setattr(main, 'write_heartbeats', writer)
        front = main.BeatFront(holder, _Mode(None), clock=lambda: 0)
        front._write({'left': [Chunk(t, [0], .8) for t in range(35)]})
        assert writer.call_count == 2
        assert len(front._retry) == main.HEARTBEAT_RETRY_MAX
        assert [c.start for _, c in front._retry] == list(range(5, 35))
        front._write({})
        assert writer.call_count == 2
        conn.close()

class TestHeartbeatLifecycleRetries:
    @pytest.mark.parametrize('recovers', [True, False])
    def test_shutdown_gets_one_final_attempt_inside_backoff(self, monkeypatch, recovers):
        import main
        from beats import Chunk
        from unittest.mock import Mock
        _, holder = _hb_db()
        writer = Mock(return_value=False)
        monkeypatch.setattr(main, 'write_heartbeats', writer)
        front = main.BeatFront(holder, _Mode(None), clock=lambda: 0)
        chunks = [Chunk(60, [0], .8), Chunk(120, [0], .8)]
        front._write({'left': chunks})
        writer.return_value = recovers
        front.flush(shutdown=True)
        assert writer.call_count == (3 if recovers else 2)
        assert [c for _, c in front._retry] == ([] if recovers else chunks)
        assert [call.args[2].start for call in writer.call_args_list] == ([60, 60, 120] if recovers else [60, 60])
        holder.conn.close()

    def test_idle_poll_retries_only_after_deadline(self, monkeypatch):
        import main
        from beats import Chunk
        from unittest.mock import Mock
        _, holder = _hb_db()
        writer = Mock(return_value=False)
        monkeypatch.setattr(main, 'write_heartbeats', writer)
        now = [0.0]
        front = main.BeatFront(holder, _Mode(None), clock=lambda: now[0])
        front._write({'left': [Chunk(60, [0], .8)]})
        writer.return_value = True
        now[0] = main.HEARTBEAT_RETRY_INTERVAL_S - .01
        front.tick()
        assert writer.call_count == 1
        now[0] += .01
        front.tick()
        assert writer.call_count == 2
        assert front._retry == []
        holder.conn.close()

    def test_main_wires_idle_poll_and_shutdown_flush(self, monkeypatch, tmp_path):
        import main
        from unittest.mock import MagicMock
        monkeypatch.setattr(main, 'BIOMETRICS_DB', tmp_path / 'biometrics.db')
        conn = MagicMock()
        monkeypatch.setattr(main, 'open_biometrics_db', lambda: conn)
        for name in ['PumpGate', 'FrzHealthPumpState', 'SideProcessor', 'SingleSleeperMode',
                     'BedPresence', 'RuntimeCoordinator', 'report_health']:
            monkeypatch.setattr(main, name, MagicMock())
        front, vitals = MagicMock(), MagicMock()
        monkeypatch.setattr(main, 'BeatFront', MagicMock(return_value=front))
        monkeypatch.setattr(main, 'SingleSleeperVitals', MagicMock(return_value=vitals))
        follower = MagicMock()
        def read_records(*, on_poll):
            on_poll()
            return iter(())
        follower.read_records.side_effect = read_records
        monkeypatch.setattr(main, 'create_follower', MagicMock(return_value=follower))
        main.main()
        front.tick.assert_called_once_with()
        vitals.tick.assert_called_once_with()
        front.flush.assert_called_once_with(shutdown=True)
        vitals.flush.assert_called_once_with()
        conn.close.assert_called_once_with()

    @pytest.mark.parametrize("source, reaches_vitals", [(None, True), ("piezo-sub", False)])
    def test_converted_pod2_cover_records_never_reach_vitals(self, monkeypatch, tmp_path, source, reaches_vitals):
        import main
        from unittest.mock import MagicMock
        monkeypatch.setattr(main, 'BIOMETRICS_DB', tmp_path / 'biometrics.db')
        monkeypatch.setattr(main, 'open_biometrics_db', lambda: MagicMock())
        monkeypatch.setattr(main, 'KNOWN_RECORD_TYPES', {"piezo-dual"})
        for name in ['FrzHealthPumpState', 'SingleSleeperMode', 'BedPresence',
                     'RuntimeCoordinator', 'SingleSleeperVitals', 'report_health']:
            monkeypatch.setattr(main, name, MagicMock())
        gate = MagicMock()
        gate.return_value.check.return_value = False
        monkeypatch.setattr(main, 'PumpGate', gate)
        side = MagicMock()
        monkeypatch.setattr(main, 'SideProcessor', MagicMock(return_value=side))
        front = MagicMock()
        monkeypatch.setattr(main, 'BeatFront', MagicMock(return_value=front))
        record = {"type": "piezo-dual", "ts": 1765100000, "freq": 500,
                  "left1": b"\x01\x00\x00\x00" * 500, "right1": b"\x01\x00\x00\x00" * 500}
        if source:
            record["source"] = source
        follower = MagicMock()
        follower.read_records.side_effect = lambda *, on_poll: iter([record])
        monkeypatch.setattr(main, 'create_follower', MagicMock(return_value=follower))
        main.main()
        assert front.push.called is reaches_vitals
        assert side.ingest.called is reaches_vitals
