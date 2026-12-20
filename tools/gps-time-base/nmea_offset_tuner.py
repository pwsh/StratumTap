#!/usr/bin/env python3
"""Keep chrony's NMEA refclock offset accurate, using PPS as the reference.

PPS marks exactly when a second starts; NMEA says which second it is, but arrives
late by however long the receiver and the serial line take. chrony subtracts that
delay with the ``offset`` option on the NMEA refclock. The right value depends on the
receiver, baud rate and sentence mix, so it is measured here instead of guessed.

Every window (an hour by default) the tool takes the median error of NMEA against the
PPS-locked clock, which gives the delay for that window. The delay wanders by many
milliseconds from hour to hour, so the offset follows the median of the last few windows
instead of chasing each one. When that differs from the current offset by more than the
threshold, it is applied live with ``chronyc offset`` and saved in chrony.conf. chronyd is
never restarted.

Earlier windows are kept in memory only: restart the tool after changing the receiver or
the baud rate, so that it starts afresh.

It also logs a warning when PPS stops being the selected source or NMEA goes quiet.

This does not change PPS accuracy: the PPS offset cannot be measured from the machine
it disciplines, and this tool never touches it.

Standard library only. Needs chrony 4.6+ (``chronyc offset``) and root.
"""

from __future__ import annotations

import argparse
import csv
import logging
import os
import re
import shutil
import signal
import statistics
import subprocess
import sys
import tempfile
import time
from collections import deque
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

log = logging.getLogger("nmea-offset-tuner")

# PPS is matched to the nearest NMEA second, so an NMEA error near half a second may
# really be a whole-second mistake. Never auto-correct there.
MAX_ERROR_S = 0.4
MAX_OFFSET_S = 1.0
# NMEA samples are only meaningful while PPS holds the clock at least this tightly.
MAX_PPS_ERROR_S = 1e-4
MAX_SAMPLE_AGE_S = 10
# chronyd keeps showing samples taken with the old offset for a moment.
SETTLE_S = 60


class TunerError(Exception):
    pass


@dataclass(frozen=True)
class Source:
    state: str
    reach: int
    age_s: int
    error_s: float


def parse_sources(text: str) -> dict[str, Source]:
    """Parse ``chronyc -c -n sources`` into {name: Source}."""
    out = {}
    for row in csv.reader(text.splitlines()):
        if len(row) < 10:
            continue
        try:
            out[row[2]] = Source(row[1], int(row[5], 8), int(row[6]), float(row[7]))
        except ValueError:
            continue
    return out


def pps_ok(src: Source | None) -> bool:
    return src is not None and src.state == "*" and src.reach > 0


def nmea_ok(src: Source | None) -> bool:
    return src is not None and src.reach > 0 and src.age_s <= MAX_SAMPLE_AGE_S


def usable_error(sources: dict[str, Source], nmea: str, pps: str) -> float | None:
    """The NMEA error in seconds, or None when it cannot be trusted right now."""
    n, p = sources.get(nmea), sources.get(pps)
    if not (pps_ok(p) and nmea_ok(n)) or abs(p.error_s) > MAX_PPS_ERROR_S:
        return None
    return n.error_s


def measured_delay(current: float, errors: list[float], expected: int) -> tuple[float | None, str]:
    """The NMEA delay seen in one window as (seconds or None, reason)."""
    if len(errors) < max(1, expected * 0.6):
        return None, f"only {len(errors)} of {expected} samples usable"
    error = statistics.median(errors)
    if abs(error) > MAX_ERROR_S:
        return None, "error too large to correct safely; check the GPS and the offset by hand"
    delay = current + error
    if not 0 <= delay <= MAX_OFFSET_S:
        return None, f"computed offset {delay:.4f} s is out of range"
    return delay, "measured"


def decide(current: float, delays: Sequence[float], threshold: float) -> float | None:
    """The offset to change to, or None to keep the current one."""
    target = statistics.median(delays)
    return round(target, 4) if abs(target - current) >= threshold else None


_OFFSET = re.compile(r"(\soffset\s+)([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)")


def _refclock_line(text: str, refid: str) -> re.Match[str]:
    pattern = rf"^[ \t]*refclock[ \t][^\n#]*\brefid[ \t]+{re.escape(refid)}\b[^\n]*$"
    found = list(re.finditer(pattern, text, re.M))
    if len(found) != 1:
        raise TunerError(
            f"expected one active 'refclock ... refid {refid}' line, found {len(found)}"
        )
    return found[0]


def read_offset(text: str, refid: str) -> float:
    m = _OFFSET.search(_refclock_line(text, refid).group())
    return float(m.group(2)) if m else 0.0


def replace_offset(text: str, refid: str, value: float) -> str:
    line = _refclock_line(text, refid)
    old = line.group()
    if _OFFSET.search(old):
        new = _OFFSET.sub(lambda m: f"{m.group(1)}{value:.4f}", old, count=1)
    else:
        new = re.sub(rf"(\brefid[ \t]+{re.escape(refid)}\b)", rf"\g<1> offset {value:.4f}", old)
    return text[: line.start()] + new + text[line.end() :]


def run(*cmd: str) -> str:
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired) as e:
        raise TunerError(f"{cmd[0]}: {e}") from e
    if p.returncode:
        raise TunerError(f"{' '.join(cmd)}: {(p.stderr or p.stdout).strip()}")
    return p.stdout


def save_offset(conf: Path, refid: str, value: float) -> None:
    """Atomically rewrite the offset, after chronyd has checked the new file."""
    text = replace_offset(conf.read_text(), refid, value)
    st = conf.stat()
    backup = conf.with_name(conf.name + ".pre-tuner")
    if not backup.exists():
        shutil.copy2(conf, backup)
    fd, name = tempfile.mkstemp(dir=conf.parent, prefix=f".{conf.name}.")
    try:
        with os.fdopen(fd, "w") as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(name, st.st_mode & 0o7777)
        os.chown(name, st.st_uid, st.st_gid)
        chronyd = shutil.which("chronyd") or "/usr/sbin/chronyd"
        run(chronyd, "-p", "-f", name)
        os.replace(name, conf)
    except BaseException:
        Path(name).unlink(missing_ok=True)
        raise


class Tuner:
    def __init__(self, args: argparse.Namespace) -> None:
        self.a = args
        self.health: dict[str, bool] = {}
        self.delays: deque[float] = deque(maxlen=args.smooth)

    def set_live(self, value: float) -> None:
        run("chronyc", "offset", self.a.nmea, f"{value:.4f}")

    def apply(self, old: float, new: float) -> None:
        self.set_live(new)
        try:
            save_offset(self.a.conf, self.a.nmea, new)
        except (TunerError, OSError):
            self.set_live(old)  # keep the running value and the file in step
            raise

    def watch(self, sources: dict[str, Source]) -> None:
        """Log once when a source stops or resumes being used."""
        for name, ok, problem in (
            (self.a.pps, pps_ok(sources.get(self.a.pps)), "is not the selected source"),
            (self.a.nmea, nmea_ok(sources.get(self.a.nmea)), "is not delivering samples"),
        ):
            if self.health.get(name) == ok:
                continue
            self.health[name] = ok
            if ok:
                log.info("%s is in use", name)
            else:
                log.warning("%s %s", name, problem)

    def record(self, offset: float, errors: list[float], action: str) -> None:
        path = self.a.history
        if path is None:
            return
        fresh = not path.exists()
        with path.open("a", newline="") as f:
            w = csv.writer(f)
            if fresh:
                w.writerow(["utc", "samples", "offset_s", "median_error_s", "stdev_s", "action"])
            med = f"{statistics.median(errors):.6f}" if errors else ""
            dev = f"{statistics.pstdev(errors):.6f}" if errors else ""
            stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            w.writerow([stamp, len(errors), f"{offset:.4f}", med, dev, action])

    def collect(self) -> list[float]:
        errors = []
        end = time.monotonic() + self.a.window
        while time.monotonic() < end:
            try:
                sources = parse_sources(run("chronyc", "-c", "-n", "sources"))
            except TunerError as e:
                log.debug("%s", e)
                sources = {}
            self.watch(sources)
            error = usable_error(sources, self.a.nmea, self.a.pps)
            if error is not None:
                errors.append(error)
            time.sleep(self.a.interval)
        return errors

    def cycle(self) -> bool:
        """Measure one window and correct if needed. True when a change was applied."""
        offset = read_offset(self.a.conf.read_text(), self.a.nmea)
        if not self.a.dry_run:
            self.set_live(offset)  # in case the file was edited without a restart
        errors = self.collect()
        if read_offset(self.a.conf.read_text(), self.a.nmea) != offset:
            log.info("offset in %s was changed by hand; measuring again", self.a.conf)
            return False
        expected = max(1, int(self.a.window / self.a.interval))
        delay, reason = measured_delay(offset, errors, expected)
        new = None
        if delay is not None:
            self.delays.append(delay)
            new = decide(offset, self.delays, self.a.threshold)
            reason = f"within threshold (windows: {len(self.delays)})"
        med = f"{statistics.median(errors) * 1e3:+.1f} ms" if errors else "unknown"
        if new is None:
            log.info("offset %.4f s kept, error %s: %s", offset, med, reason)
            self.record(offset, errors, "kept: " + reason)
            return False
        if self.a.dry_run:
            log.info("offset %.4f s, error %s: would change to %.4f s", offset, med, new)
            self.record(offset, errors, f"dry run: {new:.4f}")
            return False
        self.apply(offset, new)
        log.info(
            "offset %.4f s -> %.4f s, error was %s (windows: %d)",
            offset,
            new,
            med,
            len(self.delays),
        )
        self.record(offset, errors, f"changed to {new:.4f}")
        return True


def positive(value: str) -> float:
    number = float(value)
    if not number > 0:
        raise argparse.ArgumentTypeError("must be greater than 0")
    return number


def count(value: str) -> int:
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError("must be at least 1")
    return number


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("--conf", type=Path, default=Path("/etc/chrony/chrony.conf"))
    p.add_argument("--nmea", default="NMEA", help="refid of the NMEA refclock (default NMEA)")
    p.add_argument("--pps", default="PPS", help="refid of the PPS refclock (default PPS)")
    p.add_argument("--window", type=positive, default=3600, help="seconds per measurement")
    p.add_argument("--interval", type=positive, default=10, help="seconds between samples")
    p.add_argument("--threshold", type=positive, default=0.005, help="correct above this (s)")
    p.add_argument(
        "--smooth", type=count, default=6, help="use the median of this many windows (default 6)"
    )
    p.add_argument("--history", type=Path, help="append one CSV row per window to this file")
    p.add_argument("--once", action="store_true", help="measure one window, then exit")
    p.add_argument("--dry-run", action="store_true", help="measure and report, change nothing")
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s: %(message)s")
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    tuner = Tuner(args)
    while True:
        pause = 0
        try:
            pause = SETTLE_S if tuner.cycle() else 0
        except (TunerError, OSError) as e:
            log.error("%s", e)
            if args.once:
                return 1
            pause = SETTLE_S
        if args.once:
            return 0
        time.sleep(pause)


if __name__ == "__main__":
    sys.exit(main())
