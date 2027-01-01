#!/bin/sh
# Install root-owned alongside the reviewed Node binary and bundle.
set -eu
umask 077
cd /opt/oaw-r33
exec /usr/bin/env -i PATH=/usr/bin:/bin LANG=C.UTF-8 HOME=/dev/null \
  /opt/oaw-r33/node /opt/oaw-r33/staging.cjs "$@"
