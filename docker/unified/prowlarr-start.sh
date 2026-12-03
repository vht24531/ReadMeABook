#!/bin/bash
# Bundled Prowlarr (fork) for the unified container.
# Documentation: documentation/deployment/fork-setup.md
#
# BUNDLED_PROWLARR=true (default): runs Prowlarr from /opt/Prowlarr as the app user, data in
# /app/config/prowlarr, port PROWLARR_PORT (9696). The API key is generated on first start;
# the app reads it from config.xml (setup wizard pre-fills http://127.0.0.1:9696 + the key).
# BUNDLED_PROWLARR=false: sleeps (an external Prowlarr is used), like the external-Redis switch.
set -e

# Proxmox LXC from the OCI image: `pct set --env` replaces the image environment, and LXC's default
# PATH has no /usr/local/bin (node, ffmpeg, whisper-cli). Set the image PATH explicitly.
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin${PATH:+:$PATH}"

if [ -f /etc/environment ]; then
    set -a
    source /etc/environment
    set +a
fi

if [ "${BUNDLED_PROWLARR:-true}" != "true" ]; then
    echo "[Prowlarr] BUNDLED_PROWLARR=${BUNDLED_PROWLARR} - bundled Prowlarr off (use an external one)"
    exec sleep infinity
fi

DATA=/app/config/prowlarr
PORT="${PROWLARR_PORT:-9696}"
PUID=${PUID:-$(id -u node)}
PGID=${PGID:-$(id -g node)}

mkdir -p "$DATA"
# First start: fixed port, in-app updater off (the image pins the version), login required
# except from local addresses (RMAB talks to it on 127.0.0.1).
if [ ! -f "$DATA/config.xml" ]; then
    cat > "$DATA/config.xml" <<EOF
<Config>
  <Port>$PORT</Port>
  <BindAddress>*</BindAddress>
  <UpdateMechanism>Docker</UpdateMechanism>
  <AuthenticationMethod>Forms</AuthenticationMethod>
  <AuthenticationRequired>DisabledForLocalAddresses</AuthenticationRequired>
  <LaunchBrowser>False</LaunchBrowser>
</Config>
EOF
fi
chown -R "$PUID:$PGID" "$DATA" 2>/dev/null || true

CMD=(/opt/Prowlarr/Prowlarr -nobrowser "-data=$DATA")
echo "[Prowlarr] Starting bundled Prowlarr on port $PORT (data $DATA)"
if [ "$(id -u)" = "0" ] && [ "${ROOTLESS_CONTAINER}" != "true" ]; then
    exec gosu "$PUID:$PGID" "${CMD[@]}"
fi
exec "${CMD[@]}"
