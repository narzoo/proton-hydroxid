#!/bin/sh
set -eu
set -a
. /opt/n8n/.proton-health.env
set +a
exec /usr/bin/python3 /opt/n8n/proton-health-notify.py
