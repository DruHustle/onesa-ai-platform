#!/bin/bash
# Local end-to-end smoke test of the harness before any cluster time is used:
# native Ollama on loopback, the installed Qwen3 4B Q4_K_M build, one seed of the
# frozen Industrial suite, the lexical retrieval baseline, CSV summary and verify.
# It checks the pipeline, not model quality. Output: local-tools/benchmarks/ (ignored).
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel)"
PY="$ROOT/.venv/bin/python"
MODEL="${OLLAMA_MODEL:-qwen3:4b-instruct-2507-q4_K_M}"
BASE="${OLLAMA_BASE_URL:-http://127.0.0.1:11434/v1}"
OUT="${1:-$ROOT/local-tools/benchmarks/smoke-$(date -u +%Y%m%dT%H%M%SZ)}"
RUNNER="$ROOT/scripts/benchmarks/model_matrix/run_benchmark.py"

[[ -x "$PY" ]] || { echo "Run 'make install' first" >&2; exit 1; }
curl -sf "${BASE%/v1}/api/version" >/dev/null || {
  echo "Ollama is not answering at ${BASE%/v1}; start it with 'ollama serve'" >&2
  exit 1
}
curl -sf "${BASE%/v1}/api/tags" | grep -q "\"$MODEL\"" || {
  echo "$MODEL is not installed; this smoke test does not download models" >&2
  exit 1
}

"$PY" "$ROOT/scripts/benchmarks/model_matrix/matrix.py" validate
"$PY" "$RUNNER" industrial --backend ollama --base-url "$BASE" --model-name "$MODEL" \
  --hf-repo Qwen/Qwen3-4B-Instruct-2507 --revision cdbee75f17c01a7cc42f958dc650907174af0554 \
  --variant q4_k_m --quantization Q4_K_M --seed-count 1 --output-dir "$OUT"
"$PY" "$RUNNER" retrieval --embedding-backend lexical --output-dir "$OUT"
"$PY" "$RUNNER" verify --output-dir "$OUT" --expect-industrial 1 --expect-retrieval 1
echo "Smoke test passed; files in $OUT"
