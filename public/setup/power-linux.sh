#!/bin/sh
# WoLDock power-control setup for Linux.
#
#   curl -fsSL http://<woldock>:4321/setup/power-linux.sh | sudo bash -s -- 'ssh-ed25519 AAAA...'
#
# Creates a dedicated, unprivileged "woldock" user whose key can only run
# poweroff/reboot through sudo. Safe to re-run.

set -eu

USER_NAME=woldock
PUBLIC_KEY="${1:-}"

die() {
  printf '%s\n' "$*" >&2
  exit 1
}

[ "$(id -u)" -eq 0 ] || die "Run this as root (use sudo)."

case "$PUBLIC_KEY" in
  ssh-ed25519\ *|ssh-rsa\ *|ecdsa-sha2-*\ *) ;;
  *) die "Usage: ... | sudo bash -s -- 'ssh-ed25519 AAAA... user@host'" ;;
esac

case "$PUBLIC_KEY" in
  *"
"*) die "The public key must be a single line." ;;
esac

# ---- user ----------------------------------------------------------------
if ! id "$USER_NAME" >/dev/null 2>&1; then
  if command -v useradd >/dev/null 2>&1; then
    useradd -m -s /bin/bash "$USER_NAME"
  elif command -v adduser >/dev/null 2>&1; then
    adduser -D -s /bin/sh "$USER_NAME" 2>/dev/null || adduser -D "$USER_NAME"
  else
    die "Cannot create a user: neither useradd nor adduser is available."
  fi
  echo "Created user $USER_NAME."
else
  echo "User $USER_NAME already exists."
fi

HOME_DIR="$(getent passwd "$USER_NAME" 2>/dev/null | cut -d: -f6 || true)"
[ -n "$HOME_DIR" ] || HOME_DIR="/home/$USER_NAME"

# ---- ssh key -------------------------------------------------------------
mkdir -p "$HOME_DIR/.ssh"
chmod 700 "$HOME_DIR/.ssh"
touch "$HOME_DIR/.ssh/authorized_keys"
chmod 600 "$HOME_DIR/.ssh/authorized_keys"

if ! grep -qF "$PUBLIC_KEY" "$HOME_DIR/.ssh/authorized_keys" 2>/dev/null; then
  printf '%s\n' "$PUBLIC_KEY" >> "$HOME_DIR/.ssh/authorized_keys"
  echo "Installed the WoLDock public key."
else
  echo "Public key already installed."
fi

chown -R "$USER_NAME:" "$HOME_DIR/.ssh" 2>/dev/null || chown -R "$USER_NAME" "$HOME_DIR/.ssh"

# ---- sudo: only the power commands --------------------------------------
command -v sudo >/dev/null 2>&1 || die "sudo is not installed. Install it and re-run."

SUDO_FILE=/etc/sudoers.d/woldock-power
SYSTEMCTL="$(command -v systemctl || true)"

if [ -n "$SYSTEMCTL" ]; then
  cat > "$SUDO_FILE" <<EOF
$USER_NAME ALL=(root) NOPASSWD: $SYSTEMCTL poweroff, $SYSTEMCTL reboot
EOF
else
  cat > "$SUDO_FILE" <<EOF
$USER_NAME ALL=(root) NOPASSWD: /sbin/poweroff, /sbin/reboot, /usr/sbin/poweroff, /usr/sbin/reboot
EOF
fi
chmod 440 "$SUDO_FILE"
echo "Allowed $USER_NAME to run the power commands without a password."

# ---- sshd ----------------------------------------------------------------
if ! command -v sshd >/dev/null 2>&1; then
  if command -v apt-get >/dev/null 2>&1; then
    echo "Installing openssh-server..."
    DEBIAN_FRONTEND=noninteractive apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq openssh-server
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y -q openssh-server
  elif command -v yum >/dev/null 2>&1; then
    yum install -y -q openssh-server
  elif command -v apk >/dev/null 2>&1; then
    apk add --no-cache openssh
  elif command -v pacman >/dev/null 2>&1; then
    pacman -S --noconfirm openssh
  else
    die "Could not install openssh-server. Install it and re-run."
  fi
fi

if command -v systemctl >/dev/null 2>&1; then
  systemctl enable --now sshd >/dev/null 2>&1 ||
    systemctl enable --now ssh >/dev/null 2>&1 ||
    echo "Note: could not start sshd automatically; make sure it is running."
elif command -v rc-update >/dev/null 2>&1; then
  rc-update add sshd default >/dev/null 2>&1 || true
  service sshd restart >/dev/null 2>&1 || service sshd start >/dev/null 2>&1 || true
fi

echo ""
echo "WoLDock power control is ready."
echo "  SSH user: $USER_NAME"
echo "  Port:     22"
if [ -z "$SYSTEMCTL" ]; then
  echo ""
  echo "  Note: systemctl was not found. Set the shutdown command to /sbin/poweroff"
  echo "        and the restart command to /sbin/reboot in the WoLDock dialog."
fi
echo ""
echo "Make sure TCP 22 is reachable from the WoLDock host."
