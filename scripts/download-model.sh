#!/usr/bin/env bash
# Downloads the three Patty tier models as static assets under public/models/.
# Run once: `npm run fetch-model`. Safe to re-run — skips anything already present.

set -euo pipefail

MODEL_DIR="public/models"
mkdir -p "${MODEL_DIR}"

fetch() {
  local tier="$1"
  local file="$2"
  local url="$3"
  if [[ -f "${MODEL_DIR}/${file}" ]]; then
    echo "[${tier}] already present: ${file}"
    return 0
  fi
  echo "[${tier}] downloading ${file}…"
  curl -L --fail --progress-bar -o "${MODEL_DIR}/${file}" "${url}?download=true"
}

fetch "low" \
  "SmolLM2-360M-Instruct-Q4_K_M.gguf" \
  "https://huggingface.co/bartowski/SmolLM2-360M-Instruct-GGUF/resolve/main/SmolLM2-360M-Instruct-Q4_K_M.gguf"

fetch "medium" \
  "qwen2.5-0.5b-instruct-q4_k_m.gguf" \
  "https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/main/qwen2.5-0.5b-instruct-q4_k_m.gguf"

fetch "high" \
  "google_gemma-3-1b-it-Q4_K_M.gguf" \
  "https://huggingface.co/bartowski/google_gemma-3-1b-it-GGUF/resolve/main/google_gemma-3-1b-it-Q4_K_M.gguf"

echo "All models ready in ${MODEL_DIR}/"
