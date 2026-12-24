#!/usr/bin/env bash
# Linux integration test. Runs a loopback-only OpenSSH server with disposable keys.
set -euo pipefail
cd "$(dirname "$0")/../src-tauri"
umask 077
root=$(mktemp -d)
cleanup() {
  if [[ -n ${pid:-} ]]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" || true
  fi
  rm -rf "$root"
}
trap cleanup EXIT
ssh-keygen -q -t ed25519 -f "$root/host" -N ''
ssh-keygen -q -t ed25519 -f "$root/primary" -N 'integration-only'
ssh-keygen -q -t rsa -b 2048 -m PEM -f "$root/jump" -N ''
ssh-keygen -q -t ed25519 -f "$root/rejected" -N ''
cat "$root/primary.pub" "$root/jump.pub" > "$root/authorized_keys"
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
cat > "$root/sshd_config" <<EOF
ListenAddress 127.0.0.1
Port $port
HostKey $root/host
AuthorizedKeysFile $root/authorized_keys
PidFile $root/sshd.pid
AllowUsers $(id -un)
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM no
AllowTcpForwarding local
PermitOpen 127.0.0.1:$port
ForceCommand /bin/true
EOF
/usr/sbin/sshd -D -e -f "$root/sshd_config" &
pid=$!
export SSHSTAR_KEY_TEST_DIR="$root" SSHSTAR_KEY_TEST_PORT="$port" SSHSTAR_KEY_TEST_USER="$(id -un)"
for client in a b; do
  USERPROFILE="$root/$client" cargo test --locked --lib cloud_sync::tests::openssh_login_key_migration -- --exact --ignored
  if [[ $client == a ]]; then
    mv "$root/a" "$root/old-home"
    mv "$root/primary" "$root/old-primary"
    mv "$root/jump" "$root/old-jump"
  fi
done
