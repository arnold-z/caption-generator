#!/bin/bash
# Starts the caption helper. Double-click it, or run ./start.command in Terminal.
# Pick a model yourself with: ./start.command --model small   (base, small, medium, large)
# Japanese the old way:         ./start.command --japanese off
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -x .venv/bin/python ]; then
  echo "First run: setting up (a few minutes)..."
  if command -v uv >/dev/null; then
    uv venv --quiet --seed --python 3.12 .venv
  else
    found=""
    for py in python3.13 python3.12 python3.11 "$HOME/miniconda3/bin/python3" /opt/homebrew/bin/python3 python3; do
      if "$py" -c 'import sys, platform; sys.exit(not ((3, 11) <= sys.version_info[:2] <= (3, 13) and platform.machine() == "arm64"))' 2>/dev/null; then
        found="$py"; break
      fi
    done
    if [ -z "$found" ]; then
      echo "This needs Python 3.11 to 3.13 for Apple silicon. Install it with: brew install python@3.12"
      exit 1
    fi
    "$found" -m venv .venv
  fi
fi
if ! cmp -s helper/requirements.txt .venv/installed.txt; then
  .venv/bin/python -m pip install --quiet --disable-pip-version-check -r helper/requirements.txt
  cp helper/requirements.txt .venv/installed.txt
fi
# A small model that tells voices apart. Captions still work without it.
voice=helper/models/voice-id.onnx
if [ ! -f "$voice" ]; then
  echo "Downloading the speaker recognition model (28 MB)..."
  if curl -fL --progress-bar -o "$voice.part" "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx" \
    && echo "53cab20ba8f2eb2f6e2d89ecc18e88ef3222169b61b4419cbc13666744a4574b  $voice.part" | shasum -a 256 -c --status; then
    mv "$voice.part" "$voice"
  else
    rm -f "$voice.part"
    echo "That didn't work, so captions won't say who is speaking. Restart the helper to try again."
  fi
fi

exec .venv/bin/python helper/server.py "$@"
