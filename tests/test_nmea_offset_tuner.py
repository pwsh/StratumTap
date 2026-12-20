"""Tests for tools/gps-time-base/nmea_offset_tuner.py (no chrony needed)."""

import importlib.util
import sys
from pathlib import Path

import pytest

TOOL_DIR = Path(__file__).parent.parent / "tools" / "gps-time-base"
_spec = importlib.util.spec_from_file_location(
    "nmea_offset_tuner", TOOL_DIR / "nmea_offset_tuner.py"
)
tuner = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = tuner
_spec.loader.exec_module(tuner)

CONF = """\
#refclock SHM 0 refid NMEA offset 0.216 precision 1e-3 poll 3 noselect
refclock SHM 0 refid NMEA offset 0.242 delay 0.2 precision 1e-3 poll 0 filter 3
refclock PPS /dev/pps0 refid PPS lock NMEA offset 0.0 poll 3 trust
"""


def sources(nmea_error=-0.0623, pps_state="*", pps_error=1e-6, nmea_reach="377", nmea_age=0):
    return tuner.parse_sources(
        f"#,?,NMEA,0,0,{nmea_reach},{nmea_age},{nmea_error},{nmea_error},0.101\n"
        f"#,{pps_state},PPS,0,3,377,8,{pps_error},{pps_error},0.0000004\n"
        "^,?,192.0.2.1,3,6,17,61,0.0022,0.00004,0.018\n"
    )


def test_parse_reads_octal_reach():
    s = sources()
    assert s["NMEA"].reach == 0o377
    assert s["NMEA"].error_s == -0.0623
    assert s["PPS"].state == "*"


@pytest.mark.parametrize(
    "kw",
    [{"pps_state": "?"}, {"pps_error": 0.002}, {"nmea_reach": "0"}, {"nmea_age": 60}],
)
def test_errors_are_ignored_unless_both_sources_are_in_use(kw):
    assert tuner.usable_error(sources(**kw), "NMEA", "PPS") is None


def test_missing_sources_are_not_usable():
    assert tuner.usable_error({}, "NMEA", "PPS") is None


def test_correction_matches_a_real_baud_change():
    # Going from 9600 to 38400 baud moved the measured delay from 0.242 to 0.1797 s.
    error = tuner.usable_error(sources(), "NMEA", "PPS")
    delay, _ = tuner.measured_delay(0.242, [error] * 10, 10)
    assert tuner.decide(0.242, [delay], 0.005) == pytest.approx(0.1797)


def test_median_ignores_outliers():
    delay, _ = tuner.measured_delay(0.18, [0.001] * 8 + [0.3, 0.3], 10)
    assert delay == pytest.approx(0.181)
    assert tuner.decide(0.18, [delay], 0.005) is None


@pytest.mark.parametrize(
    ("current", "errors"),
    [(0.18, [0.02] * 5), (0.18, [0.45] * 10), (0.01, [-0.02] * 10), (0.9, [0.2] * 10), (0.2, [])],
)
def test_unsafe_measurements_are_refused(current, errors):
    assert tuner.measured_delay(current, errors, 10)[0] is None


def run_windows(conf, monkeypatch, delays, *extra):
    """Feed one steady delay per window (None: no samples); return the offset after each."""
    monkeypatch.setattr(tuner, "run", lambda *cmd: "")
    t = tuner.Tuner(tuner.parse_args(["--conf", str(conf), "--window", "100", *extra]))
    offsets = []
    for delay in delays:
        current = tuner.read_offset(conf.read_text(), "NMEA")
        errors = [] if delay is None else [delay - current] * 10
        monkeypatch.setattr(t, "collect", lambda errors=errors: errors)
        t.cycle()
        offsets.append(tuner.read_offset(conf.read_text(), "NMEA"))
    return offsets


def test_one_odd_window_does_not_move_the_offset(conf, monkeypatch):
    assert run_windows(conf, monkeypatch, [0.18, 0.18, 0.18, 0.21, 0.18]) == [0.18] * 5


def test_a_lasting_change_is_followed(conf, monkeypatch):
    offsets = run_windows(conf, monkeypatch, [0.18] * 6 + [0.21] * 4)
    assert offsets[5] == 0.18
    assert offsets[-1] == 0.21


def test_unusable_windows_are_not_remembered(conf, monkeypatch):
    # 0.9 s is an error of 0.72 s: possibly the wrong second, so it must not count either.
    assert run_windows(conf, monkeypatch, [0.18, None, 0.9, None, 0.9, 0.18]) == [0.18] * 6


def test_smooth_1_follows_every_window(conf, monkeypatch):
    assert run_windows(conf, monkeypatch, [0.18, 0.21, 0.19], "--smooth", "1") == [0.18, 0.21, 0.19]


@pytest.mark.parametrize("value", ["0", "-1", "x"])
def test_smooth_must_be_a_positive_count(value):
    with pytest.raises(SystemExit):
        tuner.parse_args(["--smooth", value])


def test_only_the_active_nmea_line_changes():
    out = tuner.replace_offset(CONF, "NMEA", 0.1797)
    assert tuner.read_offset(out, "NMEA") == 0.1797
    before, after = CONF.splitlines(), out.splitlines()
    assert [i for i in range(3) if before[i] != after[i]] == [1]
    assert "delay 0.2 precision 1e-3" in after[1]


def test_offset_is_added_when_absent():
    out = tuner.replace_offset("refclock SHM 0 refid NMEA poll 0\n", "NMEA", 0.18)
    assert out == "refclock SHM 0 refid NMEA offset 0.1800 poll 0\n"


@pytest.mark.parametrize("text", ["", "refclock SHM 0 refid NMEA\nrefclock SHM 1 refid NMEA\n"])
def test_ambiguous_config_is_rejected(text):
    with pytest.raises(tuner.TunerError):
        tuner.read_offset(text, "NMEA")


@pytest.fixture
def conf(tmp_path):
    path = tmp_path / "chrony.conf"
    path.write_text(CONF)
    path.chmod(0o640)
    return path


def test_save_is_checked_backed_up_and_keeps_the_mode(conf, monkeypatch):
    monkeypatch.setattr(tuner, "run", lambda *cmd: "")
    tuner.save_offset(conf, "NMEA", 0.18)
    tuner.save_offset(conf, "NMEA", 0.19)
    assert tuner.read_offset(conf.read_text(), "NMEA") == 0.19
    assert conf.stat().st_mode & 0o777 == 0o640
    assert (conf.parent / "chrony.conf.pre-tuner").read_text() == CONF
    assert len(list(conf.parent.iterdir())) == 2


def test_failed_save_restores_the_running_offset(conf, monkeypatch):
    live = []

    def fake_run(*cmd):
        if cmd[0] == "chronyc":
            live.append(cmd[-1])
            return ""
        raise tuner.TunerError("bad config")

    monkeypatch.setattr(tuner, "run", fake_run)
    t = tuner.Tuner(tuner.parse_args(["--conf", str(conf)]))
    with pytest.raises(tuner.TunerError):
        t.apply(0.242, 0.18)
    assert live == ["0.1800", "0.2420"]
    assert conf.read_text() == CONF


def test_cycle_applies_and_records(conf, tmp_path, monkeypatch):
    calls = []

    def fake_run(*cmd):
        calls.append(cmd)
        if cmd[-1] == "sources":
            return "#,?,NMEA,0,0,377,0,-0.0623,-0.0623,0.1\n#,*,PPS,0,3,377,8,1e-6,1e-6,4e-7\n"
        return ""

    monkeypatch.setattr(tuner, "run", fake_run)
    history = tmp_path / "history.csv"
    base = ["--conf", str(conf), "--window", "0.2", "--interval", "0.02", "--history", str(history)]

    assert tuner.Tuner(tuner.parse_args([*base, "--dry-run"])).cycle() is False
    assert conf.read_text() == CONF
    assert not [c for c in calls if c[1] == "offset"]

    assert tuner.Tuner(tuner.parse_args(base)).cycle() is True
    assert tuner.read_offset(conf.read_text(), "NMEA") == 0.1797
    assert ("chronyc", "offset", "NMEA", "0.1797") in calls
    assert history.read_text().count("\n") == 3


def test_losing_a_source_warns_once(caplog):
    t = tuner.Tuner(tuner.parse_args([]))
    with caplog.at_level("INFO"):
        for s in (sources(), sources(pps_state="?"), sources(pps_state="?"), sources()):
            t.watch(s)
    assert [r.levelname for r in caplog.records].count("WARNING") == 1


def test_example_config_has_a_placeholder_offset():
    assert tuner.read_offset((TOOL_DIR / "chrony.conf.example").read_text(), "NMEA") == 0.0
