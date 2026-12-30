#!/bin/bash
# Populate uv and Hugging Face's local caches before using native dialogue.
set -euo pipefail
cd "$(dirname "$0")/.."
export HF_HUB_DISABLE_TELEMETRY=1
export PADSYNC_SPEECH_MODEL=mlx-community/parakeet-tdt-0.6b-v3
# Match LocalSpeech.start. Only the voice needs the English spaCy model.
packages=(--with parakeet-mlx==0.7.0 --with mlx-whisper==0.4.3 --with mlx-audio==0.6.9 --with 'misaki[en]==0.9.4' --with torch==2.15.0)
for role in native native-tts; do
  if [[ "$role" == native-tts ]]; then
    packages+=(--with 'https://github.com/explosion/spacy-models/releases/download/en_core_web_sm-3.8.0/en_core_web_sm-3.8.0-py3-none-any.whl')
  fi
  PADSYNC_SPEECH_ROLE="$role" uv run --no-project --quiet --python 3.12 "${packages[@]}" python -I bridge/transcribe.py </dev/null
done
