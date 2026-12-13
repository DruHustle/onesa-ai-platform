#!/bin/bash
# Build the two images on any machine with Docker (Apple Silicon builds amd64 under
# emulation), save them as docker-archive tarballs and package the exact source tree.
# Upload the output folder to the cluster and convert there (README, step 3).
# Needs Docker 28 or later (`docker save --platform`).
#
#   scripts/benchmarks/model_matrix/containers/build_images.sh [OUTPUT_DIR]
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel)"
COMMIT="$(git -C "$ROOT" rev-parse HEAD)"
OUT="${1:-$ROOT/local-tools/benchmarks/images-$COMMIT}"
if [[ -n "$(git -C "$ROOT" status --porcelain --untracked-files=no)" ]]; then
  echo "Commit or set aside tracked changes first; the images record one exact commit." >&2
  exit 1
fi
VLLM_IMAGE="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["serving"]["image"])' \
  "$ROOT/scripts/benchmarks/model_matrix/models.json")"
mkdir -p "$OUT"

# With the containerd image store the pinned tag names a multi-platform index of which
# only the amd64 image is pulled; saving without --platform fails on the missing ones.
docker pull --platform linux/amd64 "$VLLM_IMAGE"
docker tag "$VLLM_IMAGE" onesa-bench/vllm-openai:v0.27.0
docker save --platform linux/amd64 -o "$OUT/vllm-openai-v0.27.0.tar" onesa-bench/vllm-openai:v0.27.0

# The harness is the backend runtime image (same locked dependencies as the API);
# jobs bind the source tree read-only and run the benchmark scripts from it.
docker build --platform linux/amd64 --build-arg "SOURCE_COMMIT=$COMMIT" \
  -t "onesa-bench/harness:$COMMIT" "$ROOT/onesa-ai-platform-backend"
docker save --platform linux/amd64 -o "$OUT/onesa-bench-harness.tar" "onesa-bench/harness:$COMMIT"

git -C "$ROOT" archive --format=tar.gz --prefix=onesa-ai-platform/ \
  -o "$OUT/onesa-ai-platform-$COMMIT.tar.gz" "$COMMIT"
(cd "$OUT" && shasum -a 256 ./*.tar ./*.tar.gz >SHA256SUMS)
echo "$COMMIT" >"$OUT/SOURCE_COMMIT"
echo "Wrote $OUT (vLLM image $VLLM_IMAGE, source $COMMIT)."
