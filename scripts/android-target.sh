#!/usr/bin/env bash
set -euo pipefail

ADB="${ADB:-$HOME/Library/Android/sdk/platform-tools/adb}"
TARGET_DEVICE="${TARGET_DEVICE:-mi-a3}"

case "$TARGET_DEVICE" in
  mi-a3)
    SERIAL="${MI_A3_SERIAL:-08782d7d0baf}"
    EXPECTED_MODEL="Mi A3"
    ;;
  s23-ultra)
    SERIAL="${S23_SERIAL:?S23_SERIAL must be explicitly provided for s23-ultra}"
    EXPECTED_MODEL_PREFIX="SM-S918"
    ;;
  s22-ultra)
    SERIAL="${S22_ULTRA_SERIAL:?S22_ULTRA_SERIAL must be explicitly provided for s22-ultra}"
    EXPECTED_MODEL_PREFIX="SM-S908"
    ;;
  *)
    echo "Unknown TARGET_DEVICE=$TARGET_DEVICE" >&2
    exit 2
    ;;
esac

MODEL="$({ "$ADB" -s "$SERIAL" shell getprop ro.product.model 2>/dev/null || true; } | tr -d '\r')"
if [[ -z "$MODEL" ]]; then
  echo "Device $SERIAL is unavailable" >&2
  exit 3
fi
if [[ "$MODEL" == SM-S908* && "$TARGET_DEVICE" != "s22-ultra" ]]; then
  echo "Refusing Samsung SM-S908 device" >&2
  exit 4
fi
if [[ "$TARGET_DEVICE" == "mi-a3" && "$MODEL" != "$EXPECTED_MODEL" ]]; then
  echo "Serial $SERIAL resolved to $MODEL, expected $EXPECTED_MODEL" >&2
  exit 5
fi
if [[ "$TARGET_DEVICE" == "s23-ultra" && "$MODEL" != "$EXPECTED_MODEL_PREFIX"* ]]; then
  echo "Serial $SERIAL resolved to $MODEL, expected $EXPECTED_MODEL_PREFIX*" >&2
  exit 6
fi
if [[ "$TARGET_DEVICE" == "s22-ultra" && "$MODEL" != "$EXPECTED_MODEL_PREFIX"* ]]; then
  echo "Serial $SERIAL resolved to $MODEL, expected $EXPECTED_MODEL_PREFIX*" >&2
  exit 7
fi

exec "$ADB" -s "$SERIAL" "$@"
