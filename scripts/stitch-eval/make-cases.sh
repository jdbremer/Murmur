#!/bin/sh
# Render scripts/stitch-eval/cases.json to mono 16 kHz PCM16 WAVs with macOS `say`.
# Each "|" in a passage becomes a pause long enough for the incremental
# transcriber to cut there. Usage: make-cases.sh OUTPUT_DIR [VOICE] [PAUSE_MS]
set -eu
out=${1:?output directory}
voice=${2:-Samantha}
pause=${3:-900}
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$out"
node -e '
  const cases = require(process.argv[1])
  for (const c of cases) console.log(c.name + "\t" + c.text)
' "$here/cases.json" | while IFS="$(printf '\t')" read -r name text; do
  marked=$(printf '%s' "$text" | sed "s/ *| */ [[slnc $pause]] /g")
  say -v "$voice" -o "$out/$name.aiff" "$marked"
  afconvert -f WAVE -d LEI16@16000 -c 1 "$out/$name.aiff" "$out/$name.wav"
  rm "$out/$name.aiff"
  echo "$out/$name.wav"
done
