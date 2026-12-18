#!/bin/bash
# Switch an MTK33xx receiver (Adafruit Ultimate GPS) to 38400 baud, then restart the
# time stack. Run as root at boot, for example from /etc/rc.local.
#
# The single quotes matter. In double quotes the shell expands $PMTK251 to nothing,
# the receiver gets a broken command, and the port silently stays at 9600.
set -u
DEV="${1:-/dev/ttyAMA0}"

systemctl stop gpsd.service gpsd.socket
gpsctl -f -x '$PMTK251,38400*27\r\n' "$DEV"
systemctl start gpsd.service
systemctl restart chrony
