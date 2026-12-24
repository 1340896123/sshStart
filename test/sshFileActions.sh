#!/usr/bin/env bash
# Exercise the production commands with real files on a loopback OpenSSH server.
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
ssh-keygen -q -t ed25519 -f "$root/client" -N ''
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
cat > "$root/sshd_config" <<CONF
ListenAddress 127.0.0.1
Port $port
HostKey $root/host
AuthorizedKeysFile $root/client.pub
PidFile $root/sshd.pid
AllowUsers $(id -un)
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM no
DisableForwarding yes
Subsystem sftp internal-sftp
CONF
/usr/sbin/sshd -D -e -f "$root/sshd_config" &
pid=$!
export SSHSTAR_FILE_TEST_DIR="$root" SSHSTAR_FILE_TEST_PORT="$port" SSHSTAR_FILE_TEST_USER="$(id -un)"
USERPROFILE="$root/profile" cargo test --locked --lib file_actions::tests::openssh_file_actions -- --exact --ignored
