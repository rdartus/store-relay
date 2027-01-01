#!/bin/sh
set -eu

APP_ENTRY="${APP_ENTRY:-dist/index.js}"
XVFB_SCREEN="${XVFB_SCREEN:-1920x1080x24}"
WINDOW_MANAGER_ENABLED="${WINDOW_MANAGER_ENABLED:-1}"
REMOTE_UI_ENABLED="${REMOTE_UI_ENABLED:-0}"
REMOTE_UI_PORT="${REMOTE_UI_PORT:-6080}"
REMOTE_UI_VNC_PORT="${REMOTE_UI_VNC_PORT:-5900}"

is_truthy() {
	case "${1:-}" in
		1|[tT][rR][uU][eE]|[yY][eE][sS]|[oO][nN]) return 0 ;;
		*) return 1 ;;
	esac
}

XVFB_PID=""
WM_PID=""
X11VNC_PID=""
WEBSOCKIFY_PID=""
NODE_PID=""
VNC_PASS_FILE=""
CLEANED_UP=0

cleanup() {
	if [ "$CLEANED_UP" -eq 1 ]; then
		return
	fi
	CLEANED_UP=1

	if [ -n "$WEBSOCKIFY_PID" ]; then
		kill "$WEBSOCKIFY_PID" >/dev/null 2>&1 || true
	fi
	if [ -n "$X11VNC_PID" ]; then
		kill "$X11VNC_PID" >/dev/null 2>&1 || true
	fi
	if [ -n "$WM_PID" ]; then
		kill "$WM_PID" >/dev/null 2>&1 || true
	fi
	if [ -n "$XVFB_PID" ]; then
		kill "$XVFB_PID" >/dev/null 2>&1 || true
	fi
	if [ -n "$VNC_PASS_FILE" ] && [ -f "$VNC_PASS_FILE" ]; then
		rm -f "$VNC_PASS_FILE" >/dev/null 2>&1 || true
	fi
}

forward_signal() {
	if [ -n "$NODE_PID" ]; then
		kill -TERM "$NODE_PID" >/dev/null 2>&1 || true
		wait "$NODE_PID" >/dev/null 2>&1 || true
	fi
	cleanup
	exit 0
}

forward_usr1() {
	if [ -n "$NODE_PID" ]; then
		kill -USR1 "$NODE_PID" >/dev/null 2>&1 || true
	fi
}

trap forward_signal INT TERM
trap forward_usr1 USR1
trap cleanup EXIT

if is_truthy "${PLAYWRIGHT_HEADFUL:-0}"; then
	if [ -n "${DISPLAY:-}" ]; then
		DISPLAY_NUMBER="$DISPLAY"
	else
		DISPLAY_INDEX=99
		while [ -e "/tmp/.X${DISPLAY_INDEX}-lock" ] || [ -e "/tmp/.X11-unix/X${DISPLAY_INDEX}" ]; do
			DISPLAY_INDEX=$((DISPLAY_INDEX + 1))
		done
		DISPLAY_NUMBER=":${DISPLAY_INDEX}"
	fi

	# Start a virtual X server and wait until the display socket is ready.
	Xvfb "$DISPLAY_NUMBER" -screen 0 "$XVFB_SCREEN" -nolisten tcp &
	XVFB_PID=$!

	DISPLAY_INDEX="${DISPLAY_NUMBER#:}"
	READY=0
	TRY=0
	while [ "$TRY" -lt 50 ]; do
		if ! kill -0 "$XVFB_PID" >/dev/null 2>&1; then
			echo "[entrypoint] Xvfb exited before becoming ready on ${DISPLAY_NUMBER}" >&2
			exit 1
		fi

		if [ -e "/tmp/.X11-unix/X${DISPLAY_INDEX}" ]; then
			READY=1
			break
		fi

		TRY=$((TRY + 1))
		sleep 0.1
	done

	if [ "$READY" -ne 1 ]; then
		echo "[entrypoint] Timed out waiting for Xvfb display ${DISPLAY_NUMBER}" >&2
		exit 1
	fi

	export DISPLAY="$DISPLAY_NUMBER"

	# Optional lightweight window manager so Chrome gets proper window bounds and decorations
	if is_truthy "$WINDOW_MANAGER_ENABLED" && command -v openbox >/dev/null 2>&1; then
		openbox >/dev/null 2>&1 &
		WM_PID=$!
	fi

	# Optional human-in-the-loop Remote UI streaming (x11vnc + noVNC/websockify)
	if is_truthy "$REMOTE_UI_ENABLED"; then
		if [ -n "${REMOTE_UI_PASSWORD:-}" ]; then
			VNC_PASS_FILE="$(mktemp)"
			chmod 600 "$VNC_PASS_FILE"
			x11vnc -storepasswd "$REMOTE_UI_PASSWORD" "$VNC_PASS_FILE" >/dev/null 2>&1
			x11vnc -display "$DISPLAY_NUMBER" -rfbport "$REMOTE_UI_VNC_PORT" \
				-listen 127.0.0.1 -forever -shared -noxdamage \
				-rfbauth "$VNC_PASS_FILE" -quiet &
		else
			x11vnc -display "$DISPLAY_NUMBER" -rfbport "$REMOTE_UI_VNC_PORT" \
				-listen 127.0.0.1 -forever -shared -noxdamage \
				-nopw -quiet &
		fi
		X11VNC_PID=$!

		websockify --web /usr/share/novnc "0.0.0.0:${REMOTE_UI_PORT}" "127.0.0.1:${REMOTE_UI_VNC_PORT}" >/dev/null 2>&1 &
		WEBSOCKIFY_PID=$!

		echo "[entrypoint] Remote UI (noVNC) ready on port ${REMOTE_UI_PORT} (/vnc.html?autoconnect=true&resize=scale)" >&2
	fi

	node "$APP_ENTRY" "$@" &
	NODE_PID=$!
	wait "$NODE_PID"
	exit $?
fi

exec node "$APP_ENTRY" "$@"
