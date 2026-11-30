#!/bin/sh
# TF123: chạy trên VM k6 (tripflix-k6), trong thư mục tools/bench/report-export đã chép lên.
#   PASSWORD=... PROBE_PATH=/api/hotels/<slug> sh run.sh baseline|same|distinct|spam|all
# Mỗi lượt ghi out/<kịch bản>.json (summary k6) và một dòng giờ bắt đầu, kết thúc vào out/runs.csv để analyze.mjs ghép
# với số mẫu của server. Sau mỗi lượt chờ DRAIN giây cho worker xả hàng đợi rồi mới chạy lượt sau.
set -eu
cd "$(dirname "$0")"
mkdir -p out
[ -f out/runs.csv ] || echo "scenario,start,end,exit" > out/runs.csv
BASE_URL=${BASE_URL:-https://api.tripflix.io.vn}
: "${PASSWORD:?cần PASSWORD của tài khoản bench}"
: "${PROBE_PATH:?cần PROBE_PATH, ví dụ /api/hotels/<slug>}"
DRAIN=${DRAIN:-300}

run() {
  scenario=$1
  start=$(date -u +%FT%TZ)
  code=0
  k6 run --quiet -e BASE_URL="$BASE_URL" -e PASSWORD="$PASSWORD" -e PROBE_PATH="$PROBE_PATH" -e SCENARIO="$scenario" \
    --summary-export "out/$scenario.json" k6/export.js || code=$?
  echo "$scenario,$start,$(date -u +%FT%TZ),$code" >> out/runs.csv
  # 99: trượt ngưỡng (vẫn có số đo, phân tích sau). Mã khác là k6 lỗi thật: dừng.
  [ "$code" -eq 0 ] || [ "$code" -eq 99 ] || { echo "k6 lỗi (mã $code), dừng"; exit "$code"; }
  echo "$scenario xong (mã $code), chờ $DRAIN giây cho hàng đợi xả"
  sleep "$DRAIN"
}

case "${1:-}" in
  baseline | same | distinct | spam) run "$1" ;;
  all) for s in baseline same spam distinct; do run "$s"; done ;;
  *) echo "Dùng: sh run.sh baseline|same|distinct|spam|all" >&2; exit 2 ;;
esac
