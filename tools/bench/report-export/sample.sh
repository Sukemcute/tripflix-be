#!/bin/sh
# TF123: chạy trên server staging trong suốt buổi đo, lấy mẫu mỗi INTERVAL giây (mặc định 5).
#   nohup sh sample.sh > /dev/null 2>&1 & echo $! > sampler.pid      dừng: kill "$(cat sampler.pid)"
# Ghi vào ~/bench/export-<giờ UTC>/:
#   jobs.csv    số job xuất theo trạng thái (synthetic), và số job đã tạo
#   docker.csv  CPU, RAM từng container (RAM của core-api cho biết worker có giữ RAM cố định không)
#   pg.csv      kết nối Postgres theo application_name (pool export có vượt concurrency + 1 không)
set -u
INTERVAL=${INTERVAL:-5}
D=$HOME/bench/export-$(date -u +%Y%m%d-%H%M%S)
mkdir -p "$D" && echo "$D" > "$HOME/bench/CURRENT"
PG="docker exec -i tripflix-server-postgres-1 psql -U postgres -d core -AtF,"
echo "ts,queued,running,succeeded,failed,created_total" > "$D/jobs.csv"
echo "ts,container,cpu,mem" > "$D/docker.csv"
echo "ts,application_name,total,active" > "$D/pg.csv"
while :; do
  t=$(date -u +%FT%TZ)
  $PG -c "select count(*) filter (where status = 'queued'), count(*) filter (where status = 'running'),
                 count(*) filter (where status = 'succeeded'), count(*) filter (where status = 'failed'), count(*)
          from analytics.report_exports where kind = 'synthetic'" 2>/dev/null | sed "s|^|$t,|" >> "$D/jobs.csv"
  docker stats --no-stream --format '{{.Name}},{{.CPUPerc}},{{.MemUsage}}' | sed "s|^|$t,|" >> "$D/docker.csv"
  $PG -c "select application_name, count(*), count(*) filter (where state = 'active')
          from pg_stat_activity where backend_type = 'client backend' group by 1" 2>/dev/null | sed "s|^|$t,|" >> "$D/pg.csv"
  sleep "$INTERVAL"
done
