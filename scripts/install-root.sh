#!/usr/bin/bash
set -euo pipefail
umask 022
# Privileged installer.
# Usage:
#   install-root.sh <tarball> <build-id> [cdp-port]
#   install-root.sh --configure-launcher [cdp-port]
# Intended to be run via pkexec.

DEFAULT_CDP_PORT=0
ICON_SIZES=(16 24 32 48 64 128 256 512)
STAGE=""
OLD_BACKUP=""
cleanup() {
  if [ -n "$STAGE" ]; then
    rm -rf "$STAGE"
  fi
  if [ -n "$OLD_BACKUP" ] && [ -e "$OLD_BACKUP" ]; then
    if [ ! -e /opt/antigravity ]; then
      mv "$OLD_BACKUP" /opt/antigravity 2>/dev/null || true
    else
      rm -rf "$OLD_BACKUP" 2>/dev/null || true
    fi
  fi
}
trap cleanup EXIT

find_app_binary_name() {
  local dir=${1:-/opt/antigravity} candidate
  for candidate in antigravity-app antigravity; do
    if [ -x "$dir/$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

list_antigravity_pids() {
  local mode=${1:-all} proc pid cmdline first_arg first_word
  for proc in /proc/[0-9]*; do
    pid=${proc#/proc/}
    [ "$pid" = "$$" ] && continue
    [ -r "$proc/cmdline" ] || continue
    cmdline=$(tr '\0' '\n' <"$proc/cmdline" 2>/dev/null || true)
    [ -n "$cmdline" ] || continue
    first_arg=${cmdline%%$'\n'*}
    first_word=${first_arg%% *}
    if [ "$mode" = "main" ]; then
      case "$first_word" in
        /opt/antigravity/antigravity|/opt/antigravity/antigravity-app) ;;
        *) continue ;;
      esac
      case "$cmdline" in
        *"--type="*|*"--import="*) continue ;;
      esac
    else
      case "$first_word" in
        /opt/antigravity/*) ;;
        *) continue ;;
      esac
    fi
    printf '%s\n' "$pid"
  done
}

stop_running_antigravity() {
  local pids=() i
  # Signal only top-level Electron main processes first so Chromium shuts down
  # GPU/renderer/language_server cleanly without triggering GPU crash dumps.
  mapfile -t pids < <(list_antigravity_pids main)
  if [ "${#pids[@]}" -gt 0 ]; then
    kill -TERM "${pids[@]}" 2>/dev/null || true
  fi

  for ((i = 0; i < 40; i++)); do
    mapfile -t pids < <(list_antigravity_pids all)
    if [ "${#pids[@]}" -eq 0 ]; then
      return 0
    fi
    sleep 0.2
  done

  mapfile -t pids < <(list_antigravity_pids all)
  if [ "${#pids[@]}" -gt 0 ]; then
    kill -TERM "${pids[@]}" 2>/dev/null || true
    sleep 1
    mapfile -t pids < <(list_antigravity_pids all)
    if [ "${#pids[@]}" -gt 0 ]; then
      kill -KILL "${pids[@]}" 2>/dev/null || true
      sleep 0.2
    fi
  fi
}

normalize_cdp_port() {
  local raw=${1:-}
  case "$raw" in
    off|OFF|none|NONE|false|FALSE)
      printf '%s\n' "off"
      return 0
      ;;
    ""|*[!0-9]*)
      echo "Invalid CDP port: '$raw' (expected 0-65535 or off)" >&2
      return 1
      ;;
  esac
  local num=$((10#$raw))
  if [ "$num" -lt 0 ] || [ "$num" -gt 65535 ]; then
    echo "Out-of-range CDP port: '$raw' (expected 0-65535 or off)" >&2
    return 1
  fi
  printf '%s\n' "$num"
}

read_existing_cdp_port() {
  [ -f /opt/antigravity/.cdp-port ] || return 1
  local raw
  raw=$(tr -d ' \t\r\n' </opt/antigravity/.cdp-port)
  [ -n "$raw" ] || return 1
  normalize_cdp_port "$raw"
}

resolve_cdp_port() {
  local requested=${1:-}
  if [ -n "$requested" ]; then
    normalize_cdp_port "$requested"
    return $?
  fi
  local existing
  if existing=$(read_existing_cdp_port 2>/dev/null); then
    printf '%s\n' "$existing"
    return 0
  fi
  printf '%s\n' "$DEFAULT_CDP_PORT"
}

write_launcher_files() {
  local cdp_port=$1
  printf '%s\n' "$cdp_port" >/opt/antigravity/.cdp-port
  chmod 644 /opt/antigravity/.cdp-port

  mkdir -p /usr/local/bin
  # Write to a temp file and atomically rename so an existing symlink is
  # replaced rather than followed into /opt/antigravity/antigravity.
  local tmp_launcher
  tmp_launcher=$(mktemp /usr/local/bin/.antigravity.XXXXXX)
  cat >"$tmp_launcher" <<WRAP
#!/usr/bin/bash
set -euo pipefail
# Managed by agy-linux-live-update (default CDP port: ${cdp_port}).
# Port 0 tells Electron/Chromium to pick a free local port and record it in
# DevToolsActivePort. Override at runtime with ANTIGRAVITY_CDP_PORT=<0-65535|off>
# (or empty string to disable), or by passing --remote-debugging-port explicitly.

DEFAULT_CDP_PORT="${cdp_port}"
WRAP
  cat >>"$tmp_launcher" <<'WRAP'
CDP_PORT="${ANTIGRAVITY_CDP_PORT-$DEFAULT_CDP_PORT}"

APP_BIN=""
for candidate in /opt/antigravity/antigravity-app /opt/antigravity/antigravity; do
  if [ -x "$candidate" ]; then
    APP_BIN="$candidate"
    break
  fi
done
if [ -z "$APP_BIN" ]; then
  echo "error: Antigravity executable not found under /opt/antigravity" >&2
  exit 1
fi

has_cdp_arg=0
for arg in "$@"; do
  case "$arg" in
    --remote-debugging-port|--remote-debugging-port=*)
      has_cdp_arg=1
      break
      ;;
  esac
done

if [ "$has_cdp_arg" -eq 0 ]; then
  case "$CDP_PORT" in
    ""|off|OFF|false|FALSE|none|NONE) ;;
    *[!0-9]*)
      echo "warning: ignoring invalid ANTIGRAVITY_CDP_PORT=$CDP_PORT" >&2
      ;;
    *)
      if [ "$CDP_PORT" -ge 0 ] && [ "$CDP_PORT" -le 65535 ]; then
        exec "$APP_BIN" "--remote-debugging-port=$CDP_PORT" "$@"
      else
        echo "warning: ignoring out-of-range ANTIGRAVITY_CDP_PORT=$CDP_PORT" >&2
      fi
      ;;
  esac
fi

exec "$APP_BIN" "$@"
WRAP
  chmod 755 "$tmp_launcher"
  mv -f "$tmp_launcher" /usr/local/bin/antigravity

  local exec_line
  if [ "$cdp_port" = "off" ]; then
    exec_line="/usr/local/bin/antigravity %U"
  else
    exec_line="/usr/local/bin/antigravity --remote-debugging-port=${cdp_port} %U"
  fi

  mkdir -p /usr/local/share/applications
  cat >/usr/local/share/applications/antigravity.desktop <<DESK
[Desktop Entry]
Version=1.0
Type=Application
Name=Antigravity
GenericName=AI Agent Workbench
Comment=Google Antigravity
Exec=${exec_line}
Icon=antigravity
Terminal=false
StartupNotify=true
StartupWMClass=Antigravity
Categories=Development;IDE;
Keywords=antigravity;google;ai;agent;gemini;
MimeType=x-scheme-handler/antigravity;
DESK
  chmod 644 /usr/local/share/applications/antigravity.desktop
}

refresh_desktop_caches() {
  local with_icons=${1:-1}
  # Refresh desktop / icon caches (best-effort; GNOME, KDE, XFCE).
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database /usr/local/share/applications >/dev/null 2>&1 || true
  fi
  if [ "$with_icons" -eq 1 ] && command -v gtk-update-icon-cache >/dev/null 2>&1; then
    gtk-update-icon-cache -f -t /usr/local/share/icons/hicolor >/dev/null 2>&1 || true
  fi
  if command -v xdg-desktop-menu >/dev/null 2>&1; then
    xdg-desktop-menu forceupdate >/dev/null 2>&1 || true
  fi
  if command -v kbuildsycoca6 >/dev/null 2>&1; then
    kbuildsycoca6 --noincremental >/dev/null 2>&1 || true
  elif command -v kbuildsycoca5 >/dev/null 2>&1; then
    kbuildsycoca5 --noincremental >/dev/null 2>&1 || true
  fi
}

if [ "${1:-}" = "--configure-launcher" ]; then
  if ! find_app_binary_name /opt/antigravity >/dev/null 2>&1; then
    echo "Antigravity is not installed under /opt/antigravity" >&2
    exit 1
  fi
  CDP_PORT=$(resolve_cdp_port "${2:-}")
  write_launcher_files "$CDP_PORT"
  refresh_desktop_caches 0
  echo "Configured launcher CDP port -> $CDP_PORT"
  exit 0
fi

TARBALL=${1:?tarball required}
BUILD_ID=${2:?build-id required}
# Resolve CDP port before replacing /opt/antigravity so an existing .cdp-port
# is preserved across updates when no explicit port argument is given.
CDP_PORT=$(resolve_cdp_port "${3:-}")
mkdir -p /opt
STAGE=$(mktemp -d /opt/.antigravity-stage.XXXXXX)

tar -xzf "$TARBALL" -C "$STAGE"
SRC=$(find "$STAGE" -mindepth 1 -maxdepth 1 -type d | head -n1)
if [ -z "$SRC" ]; then
  echo "Could not find extracted directory inside tarball: $TARBALL" >&2
  exit 1
fi
if ! APP_BIN_NAME=$(find_app_binary_name "$SRC"); then
  echo "Could not find Antigravity executable (antigravity-app or antigravity) under $SRC" >&2
  exit 1
fi

# Stop running Antigravity only after staging succeeds, then atomically swap on
# the same filesystem (/opt) so /opt/antigravity is never left half-installed.
stop_running_antigravity

OLD_BACKUP="/opt/.antigravity-old.$$"
rm -rf "$OLD_BACKUP"
if [ -e /opt/antigravity ]; then
  mv /opt/antigravity "$OLD_BACKUP"
fi
mv "$SRC" /opt/antigravity
rm -rf "$OLD_BACKUP"
OLD_BACKUP=""
chmod 755 /opt/antigravity "/opt/antigravity/$APP_BIN_NAME"

if [ -f /opt/antigravity/chrome-sandbox ]; then
  chown root:root /opt/antigravity/chrome-sandbox
  chmod 4755 /opt/antigravity/chrome-sandbox
fi

printf '%s\n' "$BUILD_ID" >/opt/antigravity/.build-id
write_launcher_files "$CDP_PORT"

extract_icon_from_asar() {
  local asar=$1 out=$2
  [ -f "$asar" ] || return 1
  command -v python3 >/dev/null 2>&1 || return 1
  python3 - "$asar" "$out" <<'PY'
import json, os, struct, sys

asar_path, out_path = sys.argv[1], sys.argv[2]
with open(asar_path, "rb") as f:
    prefix = f.read(16)
    if len(prefix) < 16:
        sys.exit(1)
    _, header_pickle_size, _, json_size = struct.unpack_from("<4I", prefix, 0)
    header = json.loads(f.read(json_size).decode("utf-8"))
    data_base = 8 + header_pickle_size

    candidates = [
        ("icon.png",),
        ("resources", "icon.png"),
        ("assets", "icon.png"),
    ]
    meta = None
    rel_parts = None
    for parts in candidates:
        node = header
        for part in parts:
            node = node.get("files", {}).get(part) if isinstance(node, dict) else None
            if node is None:
                break
        if isinstance(node, dict) and "size" in node:
            meta = node
            rel_parts = parts
            break

    if meta is None:
        sys.exit(1)

    if meta.get("unpacked"):
        unpacked = os.path.join(asar_path + ".unpacked", *rel_parts)
        if not os.path.isfile(unpacked):
            sys.exit(1)
        with open(unpacked, "rb") as uf:
            data = uf.read()
    else:
        f.seek(data_base + int(meta["offset"]))
        data = f.read(int(meta["size"]))

if not data.startswith(b"\x89PNG\r\n\x1a\n"):
    sys.exit(1)

with open(out_path, "wb") as out:
    out.write(data)
PY
}

resize_icons_with_pil() {
  local src=$1 icon_root=$2
  shift 2
  python3 - "$src" "$icon_root" "$@" <<'PY'
import os, shutil, sys
from PIL import Image

src, icon_root = sys.argv[1], sys.argv[2]
sizes = [int(s) for s in sys.argv[3:]]
resample = getattr(getattr(Image, "Resampling", Image), "LANCZOS")

with Image.open(src) as img:
    orig_size = img.size
    rgba = img.convert("RGBA")
    for size in sizes:
        dest_dir = os.path.join(icon_root, f"{size}x{size}", "apps")
        os.makedirs(dest_dir, exist_ok=True)
        dest = os.path.join(dest_dir, "antigravity.png")
        if orig_size == (size, size):
            shutil.copyfile(src, dest)
        else:
            rgba.resize((size, size), resample).save(dest, format="PNG")
        os.chmod(dest, 0o644)
PY
}

ICON_SRC=""
for candidate in \
  /opt/antigravity/antigravity.png \
  /opt/antigravity/resources/app/resources/linux/antigravity.png \
  /opt/antigravity/resources/app/resources/linux/code.png; do
  if [ -f "$candidate" ]; then
    ICON_SRC=$candidate
    break
  fi
done

if [ -z "$ICON_SRC" ]; then
  if extract_icon_from_asar /opt/antigravity/resources/app.asar "$STAGE/icon.png"; then
    ICON_SRC="$STAGE/icon.png"
  fi
fi

if [ -n "$ICON_SRC" ]; then
  RESIZE_MODE="copy"
  if command -v magick >/dev/null 2>&1; then
    RESIZE_MODE="magick"
  elif command -v convert >/dev/null 2>&1; then
    RESIZE_MODE="convert"
  elif command -v python3 >/dev/null 2>&1 && python3 -c 'import PIL.Image' >/dev/null 2>&1; then
    RESIZE_MODE="pil"
  fi

  if [ "$RESIZE_MODE" = "pil" ]; then
    resize_icons_with_pil "$ICON_SRC" /usr/local/share/icons/hicolor "${ICON_SIZES[@]}"
  else
    for size in "${ICON_SIZES[@]}"; do
      dest_dir=/usr/local/share/icons/hicolor/${size}x${size}/apps
      mkdir -p "$dest_dir"
      dest="$dest_dir/antigravity.png"
      case "$RESIZE_MODE" in
        magick|convert)
          # Always resize to the target slot size (never drop a 512px file into 256x256).
          "$RESIZE_MODE" "$ICON_SRC" -resize "${size}x${size}" "$dest"
          ;;
        *)
          # Fallback without ImageMagick or Pillow: copy the source so an icon exists.
          cp -f "$ICON_SRC" "$dest"
          ;;
      esac
      chmod 644 "$dest"
    done
  fi
else
  echo "warning: no icon source found under /opt/antigravity (or resources/app.asar); skipping icon install" >&2
fi

refresh_desktop_caches 1

echo "Installed build $BUILD_ID -> /opt/antigravity (CDP port: $CDP_PORT)"
