#!/usr/bin/env bash
# benchmark-v10 run.sh: all benchmark logic (workflow is a tiny stub)
set -e
cd "${GITHUB_WORKSPACE:-$PWD}"

echo "===== STEP: probe host + open /dev/kvm ====="
set -x
uname -a; echo "kernel: $(uname -r)"
grep -m1 -oE 'vmx|svm' /proc/cpuinfo || true
nproc; free -h; df -h /
echo 'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"' \
  | sudo tee /etc/udev/rules.d/99-kvm4all.rules
sudo udevadm control --reload-rules
sudo udevadm trigger --name-match=kvm || true
sudo chmod 666 /dev/kvm || true
ls -l /dev/kvm
set -e

echo "===== STEP: smoke test (fake control plane, no KVM) ====="
cd "${GITHUB_WORKSPACE:-$PWD}"
npm ci --ignore-scripts || npm install --ignore-scripts
node --experimental-strip-types test/smoke.mjs
set -e

echo "===== STEP: self-SSH for virtax-install ====="
set -x
sudo apt-get update -qq
sudo apt-get install -y -qq openssh-server
ssh-keygen -t ed25519 -N '' -f ~/.ssh/id_ed25519
cat ~/.ssh/id_ed25519.pub >> ~/.ssh/authorized_keys
chmod 600 ~/.ssh/authorized_keys
sudo service ssh start || sudo systemctl start ssh || sudo /usr/sbin/sshd
ssh-keyscan -H 127.0.0.1 >> ~/.ssh/known_hosts 2>/dev/null
ssh -o BatchMode=yes "$USER@127.0.0.1" 'sudo -n true && echo SELF-SSH-OK && uname -r && ls -l /dev/kvm'
set -e

echo "===== STEP: download virtax-install + vx (checksum-verified) ====="
set -ex
BASE=https://storage.googleapis.com/virtax-releases
VERSION=$(curl -fsSL "$BASE/releases/latest" | tr -d '[:space:]')
echo "virtax release: $VERSION"
mkdir -p ~/virtax-cluster && cd ~/virtax-cluster
curl -fsSL -o SHA256SUMS "$BASE/releases/$VERSION/SHA256SUMS"
cat SHA256SUMS
# virtax-install-linux-x86_64 is a bare binary, NOT a tarball
INSTALLER=$(awk '$2 ~ /^virtax-install/ && $2 ~ /linux/ && $2 ~ /x86_64/ && $2 !~ /\.tar\.gz$/ {print $2; exit}' SHA256SUMS)
echo "installer binary: $INSTALLER"
test -n "$INSTALLER"
curl -fsSL -O "$BASE/releases/$VERSION/$INSTALLER"
grep " $INSTALLER\$" SHA256SUMS | sha256sum -c -
cp "$INSTALLER" virtax-install
chmod +x virtax-install
ls -la
find . -name virtax-install -type f
# vx-linux-x86_64.tar.gz IS a tarball
VX_ARCHIVE=$(awk '$2 ~ /^vx-/ && $2 ~ /linux/ && $2 ~ /x86_64/ && $2 ~ /\.tar\.gz$/ {print $2; exit}' SHA256SUMS)
echo "vx archive: $VX_ARCHIVE"
test -n "$VX_ARCHIVE"
curl -fsSL -O "$BASE/releases/$VERSION/$VX_ARCHIVE"
grep " $VX_ARCHIVE\$" SHA256SUMS | sha256sum -c -
mkdir -p vx-extract "$HOME/.local/bin"
tar -xzf "$VX_ARCHIVE" -C vx-extract
VX_BIN=$(find vx-extract -name vx -type f | head -1)
test -n "$VX_BIN"
cp "$VX_BIN" "$HOME/.local/bin/vx"
chmod +x "$HOME/.local/bin/vx"
export PATH="$HOME/.local/bin:$PATH"
set -e

echo "===== STEP: write single-node cluster.toml for this runner ====="
set -ex
cd ~/virtax-cluster
BIN=$(find . -name virtax-install -type f | head -1)
"$BIN" init --example single-node
IFACE=$(ip route show default | awk '{print $5; exit}')
IP=$(ip -br -4 addr show "$IFACE" | awk '{print $3}' | cut -d/ -f1)
echo "iface=$IFACE ip=$IP user=$USER"
ip -br -4 addr
python3 - "$IP" "$IFACE" "$USER" <<'PY'
import re, sys
ip, iface, user = sys.argv[1], sys.argv[2], sys.argv[3]
s = open("cluster.toml").read()
# single-node: every TEST-NET placeholder (node/API/ingress) -> runner IP
s = re.sub(r"\b(?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d+\b", ip, s)
s = s.replace("ubuntu@", f"{user}@")
# ssh target: this runner itself
s = re.sub(r'(?m)^(\s*ssh\s*=\s*")[^"]*(")', rf'\g<1>{user}@127.0.0.1\g<2>', s)
s = s.replace('"eth0"', f'"{iface}"')
s = s.replace("64GiB", "12GiB")
open("cluster.toml", "w").write(s)
PY
RUNNER_IP="$IP"
sed -i "s/192\.0\.2\.[0-9]*/$RUNNER_IP/g; s/198\.51\.100\.[0-9]*/$RUNNER_IP/g; s/203\.0\.113\.[0-9]*/$RUNNER_IP/g" cluster.toml
if grep -nE '192\.0\.2\.|198\.51\.100\.|203\.0\.113\.' cluster.toml; then echo 'TEST-NET placeholder left in cluster.toml'; exit 1; fi
echo '=== cluster.toml (full, no secrets) ==='
cat cluster.toml
echo '=== end cluster.toml ==='
"$BIN" up cluster.toml --dry-run
set -e

echo "===== STEP: allow forwarding (preflight FORWARD DROP warning) ====="
set -x
sudo iptables -L FORWARD -n --line-numbers || true
sudo iptables -L DOCKER-USER -n --line-numbers 2>/dev/null || sudo iptables -N DOCKER-USER || true
sudo iptables -I DOCKER-USER -j ACCEPT
sudo sysctl -w net.ipv4.ip_forward=1 || true
sudo iptables -L DOCKER-USER -n --line-numbers || true
set -e

echo "===== STEP: install virtax on this runner (one server) ====="
cd ~/virtax-cluster
BIN=$(find . -name virtax-install -type f | head -1)
set -o pipefail
if ! "$BIN" up cluster.toml 2>&1 | tee up.log; then
  echo "=== install failed, diagnostics ==="
  sudo systemctl status virtax-control virtax-console --no-pager -l || true
  sudo journalctl -u virtax-control -n 100 --no-pager || true
  sudo journalctl -u virtax-console -n 100 --no-pager || true
  ss -tlnp || sudo ss -tlnp || true
  ip addr || true
  ip route || true
  sudo iptables -L FORWARD -n -v --line-numbers || true
  sudo iptables -L DOCKER-USER -n -v --line-numbers || true
  exit 1
fi
echo "--- state files (names only) ---"
find .virtax-state -type f | head -50
set -e

echo "===== STEP: connect vx + extract operator key (masked) ====="
set -e
cd ~/virtax-cluster
echo "--- .virtax-state files (names+sizes only) ---"
find .virtax-state -type f -exec ls -l {} \; | sort -k9
# operator API key: docs say ./.virtax-state/api-key (NOT node-key/ca-key/kek)
KEY=""
for f in .virtax-state/api-key .virtax-state/operator-key .virtax-state/operator-api-key; do
  if [ -f "$f" ]; then KEY=$(tr -d '[:space:]' < "$f"); echo "key file: $f"; break; fi
done
if [ -z "$KEY" ]; then
  for f in $(find .virtax-state -type f | sort); do
    case "$f" in *node-key*|*ca-key*|*ca.pem*|*kek*) continue;; esac
    case "$f" in *api*key*|*operator*) KEY=$(tr -d '[:space:]' < "$f"); echo "key file (fallback): $f"; break;; esac
  done
fi
if [ -z "$KEY" ]; then echo "operator key file not found in .virtax-state"; exit 1; fi
echo "::add-mask::$KEY"
echo "VIRTAX_API_KEY=$KEY" >> "${GITHUB_ENV:-/dev/null}"
IP=$(ip -br -4 addr show "$(ip route show default | awk '{print $5; exit}')" | awk '{print $3}' | cut -d/ -f1)
echo "VIRTAX_API=$IP" >> "${GITHUB_ENV:-/dev/null}"
export VIRTAX_API="$IP" VIRTAX_API_KEY="$KEY"
echo "VIRTAX_API set: ${VIRTAX_API:+yes} key set: ${VIRTAX_API_KEY:+yes}"
vx whoami
vx node list
set -e

echo "===== STEP: vx help discovery (real command tree) ====="
set +e
vx --help; vx help
for c in machine disk network point node key; do echo "=== vx $c --help ==="; vx "$c" --help; done
for c in "machine create" "machine exec" "machine wait" "machine stop" "machine remove" "disk from-image" "disk wait" "network create"; do echo "=== vx $c --help ==="; vx $c --help; done
true
set -e

echo "===== STEP: vx machine create timed (real KVM) ====="
set +e
echo "bench env VIRTAX_API=${VIRTAX_API:-UNSET} key=${VIRTAX_API_KEY:+set}"
test -n "$VIRTAX_API" && test -n "$VIRTAX_API_KEY" || { echo "vx env missing"; exit 1; }
cd ~/virtax-cluster
which jq || sudo apt-get install -y -qq jq
T0=$(date +%s%3N)
NET=$(vx network create --name bench --json | tee /tmp/net.json | jq -r .id)
echo "network=$NET"
BOOT=$(vx disk from-image docker.io/library/busybox:1.37 --name bench-boot --json | tee /tmp/boot.json | jq -r .id)
echo "boot disk=$BOOT"
vx disk wait "$BOOT"; echo "disk wait rc=$? elapsed_ms=$(( $(date +%s%3N) - T0 ))"
T1=$(date +%s%3N)
M=$(vx machine create "$BOOT" --name bench1 --cpus 2 --memory 2G --wait --json -- sleep 3600 | tee /tmp/m.json | jq -r '.id // .arrived.id // empty')
echo "machine=$M create+wait_ms=$(( $(date +%s%3N) - T1 ))"
vx machine list || vx machine list --json
vx machine exec "$M" -- hostname
vx machine exec "$M" -- sh -c 'echo VX-EXEC-OK; uname -a; ping -c1 -W2 127.0.0.1'
echo "exec rc=$? total_ms=$(( $(date +%s%3N) - T0 ))"
vx machine stop "$M" --wait; vx machine remove "$M" --disks boot
true
set -e

echo "===== STEP: real benchmark (cold vs fork-from-point) ====="
cd "${GITHUB_WORKSPACE:-$PWD}"
set +e
free -h; BENCH_FORKS=5 node --experimental-strip-types bench/bench.mjs 2>&1 | tee bench.log
BENCH_RC=${PIPESTATUS[0]}
echo "bench rc=$BENCH_RC"
free -h; cat bench.json || echo "no bench.json"
exit $BENCH_RC
