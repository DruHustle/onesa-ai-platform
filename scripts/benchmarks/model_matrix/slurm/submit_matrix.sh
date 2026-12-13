#!/bin/bash
# Submit one SLURM job per model x quantisation variant (and optionally the
# retrieval job) from an MN5 ACC login node. Prints every sbatch line; --dry-run
# prints without submitting.
#
#   submit_matrix.sh --site site.env [--only MODEL_KEY] [--variant KEY]
#                    [--seeds 101,202] [--retrieval] [--no-models] [--debug] [--dry-run]
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SITE="" ONLY="" ONLY_VARIANT="" SEEDS="" RETRIEVAL=0 MODELS=1 DEBUG=0 DRY=0
while (($#)); do
  case "$1" in
    --site) SITE="$(cd "$(dirname "$2")" && pwd)/$(basename "$2")"; shift 2 ;;
    --only) ONLY="$2"; shift 2 ;;
    --variant) ONLY_VARIANT="$2"; shift 2 ;;
    --seeds) SEEDS="$2"; shift 2 ;;
    --retrieval) RETRIEVAL=1; shift ;;
    --no-models) MODELS=0; shift ;;
    --debug) DEBUG=1; shift ;;
    --dry-run) DRY=1; shift ;;
    *) echo "unknown argument: $1" >&2; exit 64 ;;
  esac
done
[[ -n "$SITE" && -f "$SITE" ]] || { echo "--site site.env is required" >&2; exit 64; }
# shellcheck source=/dev/null
source "$SITE"
QOS="$BENCH_QOS"
if ((DEBUG)); then QOS=acc_debug; fi

COMMON=(--account "$BENCH_ACCOUNT" --qos "$QOS" --chdir "$BENCH_RESULTS/logs")
if [[ -n "${BENCH_PARTITION:-}" ]]; then COMMON+=(--partition "$BENCH_PARTITION"); fi
if ((DRY == 0)); then mkdir -p "$BENCH_RESULTS/logs"; fi

limit() {  # The debug queue allows at most two hours.
  if ((DEBUG)) && [[ "$1" > "02:00:00" ]]; then echo "02:00:00"; else echo "$1"; fi
}

submit() {
  printf 'sbatch'; printf ' %q' "$@"; printf '\n'
  if ((DRY == 0)); then sbatch "$@"; fi
}

# sbatch --export splits on commas, so seeds travel colon-separated.
SEEDS_EXPORT="${SEEDS//,/:}"
if ((MODELS)); then
  # matrix.py is standard-library Python 3.9+, so the login node's python3 is enough.
  "${BENCH_PYTHON:-python3}" "$BENCH_REPO/scripts/benchmarks/model_matrix/matrix.py" jobs |
    while read -r model variant gpus time_limit; do
      [[ -z "$ONLY" || "$model" == "$ONLY" ]] || continue
      [[ -z "$ONLY_VARIANT" || "$variant" == "$ONLY_VARIANT" ]] || continue
      submit "${COMMON[@]}" --job-name "onesa-${model}-${variant}" \
        --gres "gpu:${gpus}" --cpus-per-task "$((gpus * BENCH_CPUS_PER_GPU))" \
        --time "$(limit "$time_limit")" \
        --export "ALL,SITE_ENV=${SITE},MODEL_KEY=${model},VARIANT=${variant},SEEDS=${SEEDS_EXPORT}" \
        "$HERE/model_job.slurm"
    done
fi

if ((RETRIEVAL)); then
  submit "${COMMON[@]}" --job-name onesa-retrieval \
    --gres gpu:1 --cpus-per-task "$BENCH_CPUS_PER_GPU" --time "$(limit 00:45:00)" \
    --export "ALL,SITE_ENV=${SITE},EMBEDDING_KEY=qwen3-embedding-0.6b,REPEATS=5" \
    "$HERE/retrieval_job.slurm"
fi
