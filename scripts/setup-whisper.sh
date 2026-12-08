#!/usr/bin/env bash
# Creates the Python environment Cluely uses for local transcription.
set -euo pipefail

dir="${XDG_CONFIG_HOME:-$HOME/.config}/Cluely/whisper-venv"

if command -v uv >/dev/null 2>&1; then
  uv venv --python 3.12 "$dir"
  uv pip install --python "$dir/bin/python" faster-whisper
else
  python3 -m venv "$dir"
  "$dir/bin/pip" install --upgrade pip faster-whisper
fi

# Downloads the model on first run (about 145 MB for "base") and checks it loads.
"$dir/bin/python" -c "from faster_whisper import WhisperModel; WhisperModel('${1:-base}', device='cpu', compute_type='int8'); print('Whisper is ready in $dir')"
