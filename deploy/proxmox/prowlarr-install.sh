#!/usr/bin/env bash
# Prowlarr on plain Debian (12/13) — for its own Proxmox LXC (or any Debian host/VM).
# Official release tarball from GitHub (sha256-checked), runs as user `prowlarr`,
# data in /var/lib/prowlarr, systemd service, port 9696.
#
#   bash prowlarr-install.sh            # install or update to the pinned version
#   PROWLARR_PORT=9696 bash prowlarr-install.sh
#
# Prints the Prowlarr URL and API key at the end (RMAB setup needs both).
set -euo pipefail

VERSION="${PROWLARR_VERSION:-3.1.0.5799}"
PORT="${PROWLARR_PORT:-9696}"
DATA=/var/lib/prowlarr
APP=/opt/Prowlarr

case "$(dpkg --print-architecture)" in
  amd64) ARCH=x64;   SHA=e9c66fd3d2c5e94ca51e2495eb9e99ee16004dc396cac4e74905d1408fe31767 ;;
  arm64) ARCH=arm64; SHA=1e74262cf955ee60b8091d100a109d66402e5786ede5f3b68fa77347d562174a ;;
  *) echo "Unsupported architecture: $(dpkg --print-architecture)" >&2; exit 1 ;;
esac
[ -n "${PROWLARR_SHA256:-}" ] && SHA="$PROWLARR_SHA256"   # required when overriding VERSION

[ "$(id -u)" = 0 ] || { echo "Run as root" >&2; exit 1; }

echo "==> Packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends ca-certificates curl sqlite3 libicu-dev >/dev/null

echo "==> User and data directory"
id prowlarr >/dev/null 2>&1 || useradd --system --home-dir "$DATA" --shell /usr/sbin/nologin prowlarr
install -d -o prowlarr -g prowlarr -m 0750 "$DATA"

echo "==> Prowlarr $VERSION ($ARCH)"
TARBALL="Prowlarr.master.${VERSION}.linux-core-${ARCH}.tar.gz"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
curl -fsSL -o "$TMP/$TARBALL" "https://github.com/Prowlarr/Prowlarr/releases/download/v${VERSION}/${TARBALL}"
echo "$SHA  $TMP/$TARBALL" | sha256sum -c --quiet - || { echo "Checksum mismatch for $TARBALL" >&2; exit 1; }
command -v systemctl >/dev/null && systemctl stop prowlarr 2>/dev/null || true
rm -rf "$APP"
tar -xzf "$TMP/$TARBALL" -C /opt
chown -R prowlarr:prowlarr "$APP"

# Port: preset in config.xml on first install (Prowlarr keeps the rest of the file it writes)
if [ ! -f "$DATA/config.xml" ]; then
  cat > "$DATA/config.xml" <<EOF
<Config>
  <Port>$PORT</Port>
  <BindAddress>*</BindAddress>
  <UpdateMechanism>External</UpdateMechanism>
  <AuthenticationMethod>Forms</AuthenticationMethod>
  <AuthenticationRequired>DisabledForLocalAddresses</AuthenticationRequired>
</Config>
EOF
  chown prowlarr:prowlarr "$DATA/config.xml"
fi

if [ -d /run/systemd/system ]; then
  echo "==> systemd service"
  cat > /etc/systemd/system/prowlarr.service <<EOF
[Unit]
Description=Prowlarr
After=network-online.target
Wants=network-online.target

[Service]
User=prowlarr
Group=prowlarr
Type=simple
ExecStart=$APP/Prowlarr -nobrowser -data=$DATA
TimeoutStopSec=20
KillMode=process
Restart=on-failure

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --now prowlarr
else
  echo "==> No systemd here: start it with"
  echo "    su -s /bin/sh prowlarr -c '$APP/Prowlarr -nobrowser -data=$DATA'"
  [ "${PROWLARR_START_NOW:-}" = 1 ] && su -s /bin/sh prowlarr -c "nohup $APP/Prowlarr -nobrowser -data=$DATA >/dev/null 2>&1 &"
fi

echo "==> Waiting for Prowlarr"
for _ in $(seq 60); do
  curl -fs -o /dev/null "http://127.0.0.1:$PORT/ping" && break
  sleep 2
done
curl -fs -o /dev/null "http://127.0.0.1:$PORT/ping" || { echo "Prowlarr did not answer on port $PORT" >&2; exit 1; }
KEY="$(sed -n 's:.*<ApiKey>\(.*\)</ApiKey>.*:\1:p' "$DATA/config.xml")"
IP="$(hostname -I 2>/dev/null | awk '{print $1}')"

cat <<EOF

Prowlarr $VERSION is running.
  URL:     http://${IP:-<this-host>}:$PORT
  API key: $KEY   (also: Prowlarr → Settings → General)

Next: open the URL, set a login, add your indexers (Indexers → Add Indexer),
then use the URL + API key in ReadMeABook's setup.
EOF
