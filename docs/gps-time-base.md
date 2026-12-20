---
title: GPS time base
nav_order: 7
---

# GPS time base
{: .no_toc }

How to set up the part underneath StratumTap: a GPS receiver with PPS, gpsd and chrony, plus
an optional tool that keeps the NMEA offset correct. StratumTap does not install or change any
of this for you.

<details open markdown="block">
  <summary>On this page</summary>
  {: .text-delta }
1. TOC
{:toc}
</details>

---

## How NMEA and PPS work together

A GPS receiver gives you two signals, and you need both:

- **NMEA** (serial text) says *which* second it is. It arrives late, typically by 100–500 ms,
  and the delay varies by several milliseconds.
- **PPS** (one electrical pulse per second) says *exactly when* a second starts, to about a
  microsecond. It carries no date or time.

chrony's `lock NMEA` option numbers each PPS pulse using NMEA. In `chronyc sources` a healthy
setup looks like this:

```
MS Name/IP address         Stratum Poll Reach LastRx Last sample
#? NMEA                          0   0   377     0  +4199us[+4199us] +/-  101ms
#* PPS                           0   3   377     8   +124ns[ +129ns] +/-  469ns
```

`*` means PPS steers the clock. `?` or `x` next to NMEA is **expected**: NMEA is being used to
number the pulses, it is just not averaged into the result, which would make the time worse.
What matters is that both show reach `377`.

---

## Set it up

The example files are in
[`tools/gps-time-base/`](https://github.com/pwsh/StratumTap/tree/main/tools/gps-time-base).
They assume a Raspberry Pi with the receiver on the UART and PPS on GPIO 18.

1. Enable PPS and the UART in `/boot/firmware/config.txt`, turn off the serial login console
   (`raspi-config` → Interface Options → Serial Port), then reboot:

   ```
   dtoverlay=pps-gpio,gpiopin=18
   enable_uart=1
   ```

2. Install the packages and check for one pulse per second. `ppstest` needs a GPS fix first.

   ```bash
   sudo apt install gpsd gpsd-clients chrony pps-tools
   sudo ppstest /dev/pps0
   ```

3. From a checkout of this repository, back up your current files and copy in the examples.
   Edit the lines marked `CHANGE` before you restart anything.

   ```bash
   cd tools/gps-time-base
   sudo cp -a /etc/chrony/chrony.conf /etc/chrony/chrony.conf.orig
   sudo cp -a /etc/default/gpsd /etc/default/gpsd.orig
   sudo install -m 0644 chrony.conf.example /etc/chrony/chrony.conf
   sudo install -m 0644 gpsd.default.example /etc/default/gpsd
   sudo nano /etc/chrony/chrony.conf
   ```

4. Check the file, then restart:

   ```bash
   sudo chronyd -p -f /etc/chrony/chrony.conf > /dev/null && sudo systemctl restart gpsd chrony
   ```

After a minute or two, `chronyc sources` should show `#* PPS`.

### Optional: faster serial line

At 9600 baud the sentences take a large part of each second to arrive. MTK33xx receivers, such
as the Adafruit Ultimate GPS, can run at 38400:

```bash
sudo install -m 0755 gps-baud.sh /usr/local/sbin/gps-baud.sh
sudo gps-baud.sh
```

The receiver forgets this when it loses power, so run the script at boot, for example from
`/etc/rc.local`. A new baud rate changes the NMEA delay, so measure the offset again afterwards.

The script stops gpsd while it talks to the receiver. If you run your own service that reads
from gpsd, do not give it `Wants=gpsd.service` or `Requires=gpsd.service`: when that service
starts or restarts, systemd starts gpsd again in the middle of the baud change, and gpsd logs
`/dev/ttyAMA0 already opened by another process`. Use ordering only, and let the service retry:

```ini
[Unit]
After=gpsd.service rc-local.service

[Service]
Restart=always
RestartSec=10
```

### Optional: battery-backed clock (RTC)

A Raspberry Pi 4 or older has no clock that runs while the power is off, so it boots with the
wrong time until GPS or the network corrects it. An RTC module fixes that. It does not make the
time more accurate once PPS is selected.

We suggest a **DS3231** module. It is temperature-compensated to about ±2 ppm, or 0.2 s a day;
the cheaper DS1307 can drift by seconds a day. With these steps our
Raspberry Pi 4 sets its clock from the RTC about five seconds into the boot, and chrony no longer
has to step it.

> Many low-cost DS3231 boards (often sold as *ZS-042*) include a charging circuit. Do not fit a
> non-rechargeable CR2032 cell in one of those.

1. Shut down, disconnect the power and wire the module. I²C does not conflict with a receiver on
   the UART and PPS on GPIO 18.

   | Module | Raspberry Pi |
   |---|---|
   | VCC / VIN | 3.3 V (pin 1) |
   | SDA | GPIO 2 (pin 3) |
   | SCL | GPIO 3 (pin 5) |
   | GND | Ground (pin 9) |

2. Add to `/boot/firmware/config.txt`, then reboot:

   ```
   dtparam=i2c_arm=on
   dtoverlay=i2c-rtc,ds3231
   ```

3. Once `chronyc sources` shows `#* PPS`, set the RTC for the first time and read it back. On
   Debian 13, `hwclock` is in its own package.

   ```bash
   sudo apt install util-linux-extra
   sudo hwclock --systohc --utc
   sudo hwclock --show
   ```

4. Keep `rtcsync` in `chrony.conf`; the example file has it. While chrony is synchronized, the
   kernel then updates the RTC about every 11 minutes.

5. If `fake-hwclock` is installed, remove it. It restores an old saved time at boot.

   ```bash
   sudo apt purge fake-hwclock
   ```

To test it, shut down, remove the power for a few minutes and start again. This should print `1`,
which means the kernel set the system clock from the RTC:

```bash
cat /sys/class/rtc/rtc0/hctosys
```

### Check it after a reboot

Reboot once and confirm that everything returns without help:

```bash
systemctl --failed
chronyc sources
chronyc tracking
```

On our Raspberry Pi 4, PPS was selected about 80 seconds after boot. Until then the clock can be
many seconds wrong, and *RMS offset* stays high for a while after chrony corrects it.

---

## Set the NMEA offset

The example ships with `offset 0.0` on purpose. The right value depends on your receiver, baud
rate and sentence mix, so one copied from someone else will be wrong.

The offset does not change PPS accuracy. It matters because chrony must match each pulse to the
right second, which needs NMEA within half a second and preferably much closer, and because
NMEA is a fallback if PPS fails.

### Measure once

`nmea_offset_tuner.py` compares NMEA with the PPS-locked clock. It needs chrony 4.6 or newer,
root, and PPS already selected. This measures for ten minutes and changes nothing:

```bash
sudo ./nmea_offset_tuner.py --once --dry-run --window 600
```

```
INFO: offset 0.0000 s, error +182.3 ms: would change to 0.1823 s
```

### Apply it

Run it again without `--dry-run`:

```bash
sudo ./nmea_offset_tuner.py --once --window 600
```

The new offset takes effect immediately through `chronyc offset` and is saved in
`/etc/chrony/chrony.conf`. chrony is not restarted. The first time, the original file is kept
as `chrony.conf.pre-tuner`.

To set it by hand instead, put the value on the `refclock SHM 0 refid NMEA` line and restart
chrony.

If NMEA is off by 0.4 s or more the tool refuses to act, because the pulses may be matched to
the wrong second. Compare with a network server in `chronyc sources`, and set a rough value by
hand first.

---

## Schedule it

### Background service (recommended)

Measures continuously, corrects at most once an hour, and starts at boot. The delay wanders by
many milliseconds from hour to hour, so the service sets the offset to the median of its last six
hourly measurements instead of chasing each one. A lasting change is followed within a few hours:

```bash
sudo install -D -m 0755 nmea_offset_tuner.py /usr/local/lib/nmea-offset-tuner/nmea_offset_tuner.py
sudo install -m 0644 nmea-offset-tuner.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now nmea-offset-tuner
```

See what it is doing:

```bash
journalctl -u nmea-offset-tuner -f               # corrections and warnings
cat /var/lib/nmea-offset-tuner/history.csv       # one row per measurement
```

The service forgets earlier measurements when it restarts. After changing the receiver or the baud
rate, run `sudo systemctl restart nmea-offset-tuner` so that old values do not slow the correction.

It also logs a warning when PPS stops being the selected source, or NMEA stops arriving.

### cron

To measure only now and then, use `--once`. For ten minutes every night at 03:00, in
`/etc/cron.d/nmea-offset-tuner`:

```
0 3 * * * root /usr/local/lib/nmea-offset-tuner/nmea_offset_tuner.py --once --window 600
```

Use either the service or cron, not both.

### Options

| Option | Default | Meaning |
|---|---|---|
| `--window` | `3600` | Seconds per measurement |
| `--interval` | `10` | Seconds between samples |
| `--smooth` | `6` | Use the median of this many measurements. `1` follows each one. No effect with `--once` |
| `--threshold` | `0.005` | Leave the offset alone below this error, in seconds |
| `--nmea`, `--pps` | `NMEA`, `PPS` | The `refid` names in your `chrony.conf` |
| `--conf` | `/etc/chrony/chrony.conf` | File to update |
| `--history` | off | CSV file to append results to |
| `--dry-run` | off | Report only |

To change them for the service, run `sudo systemctl edit nmea-offset-tuner` and override
`ExecStart`.

### Undo

```bash
sudo systemctl disable --now nmea-offset-tuner
sudo cp -a /etc/chrony/chrony.conf.pre-tuner /etc/chrony/chrony.conf
sudo systemctl restart chrony
```

---

## Why these settings

What we found running this on a Raspberry Pi 4 with an MTK3339 receiver, chrony 4.6.1 and
gpsd 3.25 on Debian 13:

| Setting | Finding |
|---|---|
| `local stratum 10`, not `1` | The Pi has no accurate time at power-on and started 18 to 26 s wrong. With `local stratum 1` chrony can offer that time as if it were perfect. |
| `delay 0.2` on NMEA | NMEA jitter was several ms against a claimed ±1 ms, so chrony kept flagging it as a falseticker. This made the flag rare. |
| `leapseclist` | `leapsectz right/UTC` no longer works on Debian 13, which moved that file to another package. |
| `lock_all` | Keeps chronyd in memory, about 20 MB here. It is cheap insurance against paging delays; we did not measure an accuracy gain. |
| No `sourcedir /run/chrony-dhcp` | Where DHCP hands out this server as the NTP server, the server ends up using itself as a source. |
| Single quotes in `gps-baud.sh` | A widely copied version uses double quotes. The shell then empties `$PMTK251` and the receiver stays at 9600. |
| Measured offset | Going from 9600 to 38400 baud cut the delay from about 242 ms to 180 ms. It then moved by tens of ms within minutes, so a fixed value goes stale. |

### Advice we did not follow

| Suggestion | Why not |
|---|---|
| `makestep 0.2 -1` | Lets chrony jump the clock at any time. Clients of a time server should never see that. |
| Bare `allow`, gpsd `--listenany` | Opens the services to everyone who can reach the machine. gpsd also reveals your position. |
| `minpoll 4 maxpoll 4` on pool servers | Polls volunteer servers every 16 s for no benefit when PPS is in charge. |
| gpsd `--badtime` | Accepts time from the receiver before it has a valid fix. |
| gpsd `-s 38400` | Fails if the receiver falls back to 9600 after a power loss. gpsd detects the rate itself. |

### Worth trying next

- **Steady temperature.** Most of the remaining error is the Pi's crystal drifting with heat. An
  enclosure without airflow helps, as does keeping the CPU load and frequency constant.
- **A [battery-backed clock](#optional-battery-backed-clock-rtc)**, so the Pi does not boot with the wrong time.
- **A timing receiver** such as the u-blox LEA-M8T, which can hold a surveyed fixed position.

### Sources

- [Revisiting Microsecond Accurate NTP for Raspberry Pi with GPS PPS in 2025](https://austinsnerdythings.com/2025/02/14/revisiting-microsecond-accurate-ntp-for-raspberry-pi-with-gps-pps-in-2025/), Austin's Nerdy Things
- [ManiAm/raspi-ntp-server](https://github.com/ManiAm/raspi-ntp-server)
- [chrony.conf(5)](https://chrony-project.org/doc/4.6/chrony.conf.html) and [chronyc(1)](https://chrony-project.org/doc/4.6/chronyc.html)
