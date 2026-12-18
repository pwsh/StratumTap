# GPS time base

Optional extras for the server *underneath* StratumTap. Nothing here is installed by
`deploy/install.sh`, and StratumTap itself still never writes to chrony or gpsd.

| File | Purpose |
|---|---|
| `nmea_offset_tuner.py` | Measures the NMEA delay against PPS and keeps chrony's offset correct |
| `nmea-offset-tuner.service` | Runs the tuner in the background, from boot |
| `chrony.conf.example` | Base chrony configuration for GPS + PPS |
| `gpsd.default.example` | Base `/etc/default/gpsd` |
| `gps-baud.sh` | Raises an MTK33xx receiver to 38400 baud |

Setup, scheduling and the reasoning behind each setting:
**[GPS time base guide](https://pwsh.github.io/StratumTap/gps-time-base.html)**
(source: [`docs/gps-time-base.md`](../../docs/gps-time-base.md)).
