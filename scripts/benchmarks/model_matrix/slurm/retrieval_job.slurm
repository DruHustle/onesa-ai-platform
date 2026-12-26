#!/bin/bash
# The 48-question EN/DE retrieval test: serve the pinned embedding model with vLLM
# on one GPU, score 256 and 1024 dimensions against the frozen thresholds, repeat
# REPEATS times (embeddings are deterministic; repeats show timing spread and
# confirm identical rankings). Submitted by submit_matrix.sh --retrieval.
#SBATCH --job-name=onesa-retrieval
#SBATCH --nodes=1
#SBATCH --ntasks=1
#SBATCH --output=onesa-retrieval-%j.out
#SBATCH --error=onesa-retrieval-%j.out
set -euo pipefail

: "${SITE_ENV:?SITE_ENV must point at site.env}"
: "${EMBEDDING_KEY:?EMBEDDING_KEY is required}"
# shellcheck source=/dev/null
source "$SITE_ENV"
REPEATS="${REPEATS:-5}"

set +u; module load "$BENCH_CONTAINER_MODULE"; set -u
MATRIX_DIR=/work/scripts/benchmarks/model_matrix
JOB_NAME="${SLURM_JOB_ID}-retrieval-${EMBEDDING_KEY}"
JOB_DIR="$BENCH_RESULTS/jobs/$JOB_NAME"
mkdir -p "$JOB_DIR" "$BENCH_SCRATCH/cache"
umask 077

BENCH_API_KEY="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
export SINGULARITYENV_VLLM_API_KEY="$BENCH_API_KEY" APPTAINERENV_VLLM_API_KEY="$BENCH_API_KEY"
export SINGULARITYENV_BENCH_API_KEY="$BENCH_API_KEY" APPTAINERENV_BENCH_API_KEY="$BENCH_API_KEY"
export SINGULARITYENV_BENCH_SOURCE_COMMIT="${BENCH_SOURCE_COMMIT:-}"
export APPTAINERENV_BENCH_SOURCE_COMMIT="${BENCH_SOURCE_COMMIT:-}"
PORT=$((20000 + SLURM_JOB_ID % 20000))

BINDS="$BENCH_REPO:/work:ro,$BENCH_HF_HOME:/hf:ro,$BENCH_SCRATCH/cache:/cache,$BENCH_RESULTS:/results"
harness() {
  "$BENCH_CONTAINER" exec --cleanenv --bind "$BINDS" "$HARNESS_SIF" "$@"
}

echo "job ${SLURM_JOB_ID}: retrieval ${EMBEDDING_KEY} on $(hostname), GPUs ${CUDA_VISIBLE_DEVICES:-none}"
harness python "$MATRIX_DIR/matrix.py" verify-cache --hf-home /hf --embedding "$EMBEDDING_KEY" --full

SERVE_ARGS=()
while IFS= read -r -d '' arg; do SERVE_ARGS+=("$arg"); done < <(
  harness python "$MATRIX_DIR/matrix.py" embedding-serve-args "$EMBEDDING_KEY" --port "$PORT"
  printf '\0'
)
if ((${#SERVE_ARGS[@]} == 0)); then echo "no serve arguments for ${EMBEDDING_KEY}" >&2; exit 5; fi
printf 'vllm serve'; printf ' %q' "${SERVE_ARGS[@]}"; printf '\n'

"$BENCH_CONTAINER" exec --nv --cleanenv --bind "$BINDS" \
  --env "HF_HOME=/hf,HF_HUB_OFFLINE=1,TRANSFORMERS_OFFLINE=1,VLLM_NO_USAGE_STATS=1,DO_NOT_TRACK=1,XDG_CACHE_HOME=/cache,VLLM_CACHE_ROOT=/cache/vllm" \
  "$VLLM_SIF" vllm serve "${SERVE_ARGS[@]}" >"$JOB_DIR/vllm.log" 2>&1 &
SERVER_PID=$!
cleanup() { kill "$SERVER_PID" 2>/dev/null || true; wait "$SERVER_PID" 2>/dev/null || true; }
trap cleanup EXIT

deadline=$((SECONDS + BENCH_SERVER_START_TIMEOUT))
until curl -sf "http://127.0.0.1:${PORT}/health" >/dev/null; do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "vLLM exited during start-up; see $JOB_DIR/vllm.log" >&2
    tail -n 40 "$JOB_DIR/vllm.log" >&2
    exit 3
  fi
  if ((SECONDS > deadline)); then
    echo "vLLM not healthy after ${BENCH_SERVER_START_TIMEOUT}s" >&2
    exit 4
  fi
  sleep 10
done
echo "vLLM healthy after ${SECONDS}s"

harness python "$MATRIX_DIR/run_benchmark.py" retrieval \
  --embedding-backend http --base-url "http://127.0.0.1:${PORT}/v1" \
  --embedding-key "$EMBEDDING_KEY" --repeats "$REPEATS" \
  --output-dir "/results/jobs/$JOB_NAME" | tee "$JOB_DIR/harness.log"

nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv >"$JOB_DIR/gpu.csv" || true
echo "done: run files, summary.csv and logs in $JOB_DIR"
