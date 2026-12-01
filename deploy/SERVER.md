# Chạy Tripflix trên một máy server

`compose.server.yaml` chạy image production trên một máy. Postgres và Redis không mở cổng, API chỉ nghe trên `127.0.0.1`. `compose.yaml` vẫn chỉ dùng cho máy dev.

Đã làm: giai đoạn 1 đến 6, deploy web và backend từ CI (backup database trước mỗi lần deploy backend). Chưa làm: deploy `video-worker` tự động, backup định kỳ.

## Chuẩn bị máy

Máy phải là x86, vì CI chỉ build image x86.

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"   # đăng xuất rồi vào lại SSH
```

Chép code từ laptop lên máy. Cách này không để credential GitHub trên server, và `git archive` chỉ lấy file đã commit nên không chép `.env`:

```bash
git archive <nhánh> | gcloud compute ssh tripflix-staging --zone=asia-southeast1-b -- 'mkdir -p ~/tripflix-be && tar -x -C ~/tripflix-be'
```

`gcloud compute ssh` đăng nhập bằng tên người dùng trên laptop, còn nút SSH trên web dùng tên tài khoản Google. Đó là hai tài khoản khác nhau trên máy, nên chỉ thao tác bằng một tài khoản.

Tải image cần `docker login ghcr.io`, mật khẩu là classic token chỉ có quyền `read:packages`. Dán token trực tiếp vào terminal.

## Giai đoạn 1: Postgres và Redis

```bash
cd ~/tripflix-be
sh deploy/init-server-env.sh
echo "alias dc='docker compose -f ~/tripflix-be/deploy/compose.server.yaml --env-file ~/tripflix-be/deploy/.env.server --env-file ~/tripflix-be/deploy/.env.web'" >> ~/.bashrc
touch ~/tripflix-be/deploy/.env.web
source ~/.bashrc
dc up -d --wait
dc ps
```

`init-server-env.sh` sinh `deploy/.env.server`, gồm mật khẩu và khoá ký token. Không commit và không gửi file này qua chat. Mật khẩu chỉ áp dụng khi volume Postgres còn trống, nên về sau đổi trong file sẽ không đổi trong database.

Xong khi `postgres` và `redis` đều `healthy`, và cột cổng không có `0.0.0.0`.

Giới hạn bộ nhớ (đặt trong `.env.server`, rồi `dc up -d postgres redis` để tạo lại container; `deploy-api.sh` không làm):
- `REDIS_MAXMEMORY`: mặc định `0` (không giới hạn). Xem `dc exec redis redis-cli info memory` (`used_memory_human`) rồi đặt cao hơn hẳn mức đang dùng, khoảng 1/8 RAM của VM (vd `512mb` cho VM 4 GB). Chính sách là `noeviction`: đầy thì lệnh ghi báo lỗi chứ không xoá khoá chống gửi trùng.
- `PG_SHARED_BUFFERS`: mặc định `128MB`. Khoảng 1/4 RAM dành cho Postgres (vd `512MB` cho VM 4 GB).
- `stream:dead-letter` tự gọn về ~10.000 bản ghi ở lần ghi kế tiếp (`MAXLEN ~`), replayer gỡ bản đã gửi xong, nên không cần `XTRIM` tay.

## Giai đoạn 2: core-api và dữ liệu mẫu

```bash
dc --profile api up -d --wait
dc --profile seed run --rm --build seed
curl -s localhost:3000/health
curl -s 'localhost:3000/api/v1/feed?limit=3'
```

- Giai đoạn này chưa cần AWS key: link video trong seed là link CloudFront đã có sẵn.
- Seed build từ mã nguồn vì image production không có file seed, trên máy 2 vCPU mất vài phút. Chạy lại không tạo trùng.
- Tài khoản mẫu, gồm cả superadmin, dùng `SEED_PASSWORD` trong `.env.server`.

Xong khi `/health` trả 200 và đi hết các trang feed được 10 bài.

Xem từ laptop qua SSH, không cần mở cổng:

```bash
gcloud compute ssh tripflix-staging --zone=asia-southeast1-b -- -L 3000:127.0.0.1:3000
```

## Giai đoạn 3: HTTPS và website

Traefik nhận cổng 80 và 443, lấy chứng chỉ Let's Encrypt, chuyển API tới `core-api` và website tới `web`. Tên miền hiện tại là `tripflix.io.vn`, DNS quản lý ở Tenten.

DNS: `tripflix.io.vn`, `www.tripflix.io.vn` và `api.tripflix.io.vn` phải có bản ghi `A` trỏ về IP của máy.

Trên laptop, giữ IP hiện tại làm IP tĩnh, mở cổng web và chép code web lên máy:

```bash
gcloud compute addresses create tripflix-staging-ip --region=asia-southeast1 --addresses=<IP>
gcloud compute firewall-rules create tripflix-allow-web --allow=tcp:80,tcp:443 --target-tags=tripflix-web --source-ranges=0.0.0.0/0
gcloud compute instances add-tags tripflix-staging --zone=asia-southeast1-b --tags=tripflix-web
git -C <tripflix-fe> archive <nhánh> | gcloud compute ssh tripflix-staging --zone=asia-southeast1-b -- 'mkdir -p ~/tripflix-fe && tar -x -C ~/tripflix-fe'
```

Trên server, điền `API_HOST`, `WEB_HOST`, `AUTH_WEB_ORIGINS`, `AUTH_PASSWORD_RESET_URL` trong `.env.server`, rồi chạy:

```bash
dc --profile api --profile gateway build web
dc --profile api --profile gateway up -d --wait
dc --profile gateway logs traefik | tail
```

- Web build trên máy vì Next gắn địa chỉ API vào bundle lúc build. Đổi `API_HOST` thì phải build lại web.
- `AUTH_WEB_ORIGINS` phải chứa địa chỉ web, nếu không trình duyệt không gọi được API.
- Chỉ mở `/api` của API; `/health` và `/.well-known/jwks.json` chỉ dùng trong mạng nội bộ.
- App điện thoại dùng `EXPO_PUBLIC_API_URL=https://<API_HOST>`.
- Tường lửa cần một lúc mới có hiệu lực. Nếu log Traefik báo `Timeout during connect`, chờ một phút rồi chạy `docker restart tripflix-server-traefik-1`. Traefik tự gia hạn chứng chỉ, nên không xoá volume `letsencrypt`.

Xong khi website mở được với chứng chỉ hợp lệ, đăng nhập được trên trình duyệt, và app điện thoại xem được feed khi API trên laptop đã tắt.

## Giai đoạn 4: gửi email qua Amazon SES (TF05D)

`notification-service` gửi email xác thực, đặt lại mật khẩu và chào mừng. Trên server, service chạy ở profile `mail` và gửi qua SMTP của Amazon SES, từ địa chỉ `no-reply@tripflix.io.vn`. Triển khai backend TF05D cùng bản web có trang `/xac-thuc-email` khi SMTP đã sẵn sàng. Backend yêu cầu xác thực email khi tạo bản nháp, đăng bài hoặc bình luận.

Làm trên AWS Console, chọn region `ap-southeast-1` (Singapore). Dưới đây ghi `<region>` là region đã chọn.

1. **Xác thực tên miền.** SES → Configuration → Identities → Create identity → Domain `tripflix.io.vn`, bật Easy DKIM (RSA 2048). Thêm ba bản ghi CNAME do SES cung cấp vào DNS của tên miền.

   | Loại  | Tên                                | Giá trị                     |
   | ----- | ---------------------------------- | --------------------------- |
   | CNAME | `<mã 1>._domainkey.tripflix.io.vn` | `<mã 1>.dkim.amazonses.com` |
   | CNAME | `<mã 2>._domainkey.tripflix.io.vn` | `<mã 2>.dkim.amazonses.com` |
   | CNAME | `<mã 3>._domainkey.tripflix.io.vn` | `<mã 3>.dkim.amazonses.com` |

2. **MAIL FROM riêng.** Trong identity vừa tạo, chọn Custom MAIL FROM domain và nhập `mail.tripflix.io.vn`. Thêm hai bản ghi sau vào DNS.

   | Loại | Tên                   | Giá trị                                   |
   | ---- | --------------------- | ----------------------------------------- |
   | MX   | `mail.tripflix.io.vn` | `10 feedback-smtp.<region>.amazonses.com` |
   | TXT  | `mail.tripflix.io.vn` | `v=spf1 include:amazonses.com ~all`       |

3. **DMARC.** Thêm bản ghi TXT `_dmarc.tripflix.io.vn` với giá trị `v=DMARC1; p=none; rua=mailto:<email nhận báo cáo>`.
4. Chờ identity chuyển sang `Verified` (thường vài phút tới vài giờ). Kiểm DNS: `nslookup -type=CNAME <mã 1>._domainkey.tripflix.io.vn`.
5. **Ra khỏi sandbox.** Mặc định SES chỉ gửi tới địa chỉ đã xác thực trong SES. Account dashboard → Request production access: Mail type `Transactional`, Website `https://tripflix.io.vn`, mô tả: email xác thực tài khoản, đặt lại mật khẩu, xác nhận đặt chỗ; người nhận là người tự đăng ký; email bị trả lại (bounce) và khiếu nại được theo dõi trên SES. AWS thường trả lời trong 24 giờ. Trong lúc chờ, thêm email của mình vào Identities (Email address) để thử.
6. **Tạo SMTP credentials.** SES → SMTP settings → Create SMTP credentials. AWS tạo một IAM user và cho tên đăng nhập, mật khẩu SMTP (chỉ hiện một lần). Không dùng access key S3 hiện có.
7. Trên server, thêm các biến sau vào `.env.server`. URL-encode thành phần tên đăng nhập và mật khẩu SMTP nếu có ký tự đặc biệt.

   ```bash
   SMTP_URL=smtps://<SMTP user>:<mật khẩu đã encode>@email-smtp.<region>.amazonaws.com:465
   MAIL_FROM=Tripflix <no-reply@tripflix.io.vn>
   WEB_APP_URL=https://tripflix.io.vn
   AUTH_EMAIL_VERIFY_URL=https://tripflix.io.vn/xac-thuc-email
   AUTH_PASSWORD_RESET_URL=https://tripflix.io.vn/dat-lai-mat-khau
   ```

8. Bật thêm profile `mail`:

   ```bash
   dc --profile api --profile gateway --profile mail up -d --wait
   dc --profile mail logs -f notification-service
   ```

- GCP chặn cổng 25 ra ngoài, nên dùng cổng 465 (TLS) như trên.
- Thiếu `SMTP_URL` mà vẫn bật profile `mail` thì `notification-service` dừng ngay lúc khởi động, log ghi `SMTP_URL: bắt buộc ở production`.
- `AUTH_REGISTER_MAX_PER_IP_HOUR` (mặc định 5) giới hạn số lần yêu cầu gửi mã đăng ký mỗi IP mỗi giờ.

Kiểm tra bằng cách yêu cầu mã đăng ký, nhập mã nhận qua email, xác nhận tài khoản được tạo, sau đó kiểm luồng quên mật khẩu.

### Push mobile qua Expo

`notification-service` gửi push qua Expo Push API khi `PUSH_ENABLED=true`. Mặc định tắt. Chỉ bật sau khi app đã gửi Expo push token lên. Server không giữ khoá FCM hay APNs: khoá FCM v1 (Android) và khoá APNs (iOS) tải lên Expo bằng `eas credentials`.

```bash
cd ~/tripflix-be
grep -q '^PUSH_ENABLED=' deploy/.env.server || echo 'PUSH_ENABLED=false' >> deploy/.env.server
sed -i 's/^PUSH_ENABLED=.*/PUSH_ENABLED=true/' deploy/.env.server
dc --profile mail up -d --wait notification-service
dc --profile mail exec -T notification-service node -e "console.log(process.env.PUSH_ENABLED)"   # phải in true
```

- `EXPO_ACCESS_TOKEN` chỉ cần khi bật "Enhanced Push Security" trên Expo. Dán vào `.env.server`, không gửi qua chat.
- Tắt: đặt lại `PUSH_ENABLED=false` rồi chạy lại lệnh `up` ở trên.

## Giai đoạn 5: AI (TF14 tóm tắt, TF32 kiểm duyệt, TF31 trợ lý Tripi)

Ba service cùng image `ghcr.io/sukemcute/tripflix-ai/ai-service` (public) và cùng `AI_TAG`, đều trong profile `ai`: `ai-summary-worker` tóm tắt bình luận, `ai-label-worker` gắn nhãn bình luận, `ai-service` nhận `POST /moderate` từ core-api và `POST /chat` từ app.

### Config AI (`.env.ai`)

Key LLM, model, giá, cờ bật tắt của AI nằm trong `deploy/.env.ai`, tách khỏi `.env.server`. Ba service AI cùng đọc file này (`env_file`). Mẫu và ý nghĩa từng biến: `deploy/.env.ai.example`. Biến mới của tripflix-ai thêm thẳng vào `.env.ai`, không cần sửa compose.

Vẫn nằm trong `.env.server` vì deploy quản: `AI_TAG`, `AI_WORKER_CPUS`, `AI_FORWARDED_ALLOW_IPS`, `AI_SERVICE_CLIENT_SECRET`, `MODERATION_SERVICE_CLIENT_SECRET`, `AI_SERVICE_URL`. Địa chỉ nội bộ, CORS, `FORWARDED_ALLOW_IPS`, `SERVICE_CLIENT_*`, `CLASSIFIER_THREADS` đặt trong `environment` của compose và ghi đè `.env.ai`.

Bảo (chủ tripflix-ai) sửa file này qua `ai-config.sh`: SSH key của Bảo chỉ chạy được script đó, không có shell, không có quyền Docker, không đọc được `.env.server`.

```bash
# Trên máy Bảo (tunnel IAP, xem dưới)
ssh tripflix-ai get > ai.env            # tải bản đang chạy (có key, giữ file ở máy riêng)
# sửa ai.env
ssh tripflix-ai set < ai.env            # kiểm, backup, ghi, tạo lại 3 service AI; service không chạy ổn thì tự trả bản cũ
ssh tripflix-ai status
ssh tripflix-ai logs ai-summary-worker 300
```

`set` từ chối cả file, không đổi gì, khi: có ký tự CR, dòng không phải `TÊN=giá trị` (tên viết hoa), tên trùng, tên như `PATH`, `LD_*`, `PYTHON*`, biến do compose đặt (`REDIS_URL`…), thiếu hoặc rỗng `LLM_PROVIDER`, `CHAT_CONTROLLER_PRICE_*`. Đổi xong, script đợi 20 giây và kiểm 3 container vẫn chạy, không khởi động lại; không đạt thì trả bản cũ. Log từng lần `set` ở `~/deploy-logs/*-ai-config.log`, nhật ký ai đổi biến nào ở `~/deploy-logs/ai-config.log`, bản cũ ở `~/backups/env-ai/` (giữ 20 bản). Script dùng chung khoá với `deploy-api.sh` nên không chạy chồng với deploy.

Test script trên máy dev (docker giả, không cần server): `docker run --rm -v "$PWD/deploy:/w:ro" debian:bookworm-slim sh /w/ai-config.test.sh`.

#### Tạo `.env.ai` lần đầu

Server mới: `init-server-env.sh` tạo sẵn. Server đã chạy AI với biến trong `.env.server`: chuyển một lần, giữ đúng giá trị đang chạy. Làm trước khi chép `compose.server.yaml` mới (compose mới bắt buộc có `.env.ai`):

```bash
cd ~/tripflix-be/deploy
cp -p .env.server ~/backups/env.server-$(date -u +%Y%m%d-%H%M%S)-before-env-ai
umask 077
# Lưu env đang chạy của từng service để so sau khi chuyển (có key: để trong ~/backups, quyền 600).
for s in ai-service ai-summary-worker ai-label-worker; do
  docker exec tripflix-server-$s-1 printenv | grep -v '^HOSTNAME=' | sort > ~/backups/env-$s-before-env-ai
done
# Lấy biến AI đang chạy trong container (đã gồm mặc định của compose cũ), không in giá trị.
{ docker exec tripflix-server-ai-service-1 printenv; docker exec tripflix-server-ai-summary-worker-1 printenv; } \
  | grep -E '^(OPENAI_API_KEY|DEEPSEEK_API_KEY|DEEPSEEK_BASE_URL|LLM_PROVIDER|LLM_MODEL|SUMMARY_LLM_KILL|CLASSIFIER_ENABLED|IS_VISOBERT_ENABLED|LOG_LEVEL|OPENAI_REASONING_EFFORT|CHAT_[A-Z0-9_]+)=' \
  | sort -u -t= -k1,1 > .env.ai
names() { sed -n 's/^\([A-Z0-9_]*\)=.*/\1/p' "$1"; }
names .env.ai | tr '\n' ' '; echo   # so với deploy/.env.ai.example: thiếu biến nào thì thêm theo mẫu
```

Chép `compose.server.yaml` mới, chạy lại AI rồi so biến trong container với trước khi chuyển. Lệnh chỉ in tên biến bị mất hoặc đổi giá trị, không in dòng nào là đạt. Worker có thêm biến AI khác (dùng chung file), app bỏ qua biến không dùng (`extra="ignore"`).

```bash
dc --profile ai up -d --no-deps --force-recreate --wait ai-service ai-summary-worker ai-label-worker
for s in ai-service ai-summary-worker ai-label-worker; do
  docker exec tripflix-server-$s-1 printenv | grep -v '^HOSTNAME=' | sort \
    | comm -23 ~/backups/env-$s-before-env-ai - | cut -d= -f1 | sed "s/^/$s: /"
done
```

Chạy ổn rồi mới xoá biến AI khỏi `.env.server` (giữ các biến deploy quản ở trên), để chỉ còn một nơi sửa.

#### Cài cho Bảo

```bash
sudo install -m 755 -o root -g root ~/tripflix-be/deploy/ai-config.sh /opt/tripflix/ai-config.sh
sudo adduser --disabled-password --gecos '' bao
printf '%s\n' 'bao ALL=(<user>) NOPASSWD: /opt/tripflix/ai-config.sh' | sudo tee /etc/sudoers.d/tripflix-ai-config >/dev/null
sudo chmod 440 /etc/sudoers.d/tripflix-ai-config
sudo visudo -cf /etc/sudoers.d/tripflix-ai-config
sudo install -d -m 700 -o bao -g bao /home/bao/.ssh
# Key chỉ chạy được script này: không shell, không chuyển cổng. Chỉ thêm ở đây, không thêm vào metadata của project hay VM.
echo 'restrict,command="/opt/tripflix/ai-config.sh" <public key của Bảo>' | sudo tee /home/bao/.ssh/authorized_keys >/dev/null
sudo chown bao:bao /home/bao/.ssh/authorized_keys && sudo chmod 600 /home/bao/.ssh/authorized_keys
sudo sshd -T -C user=bao,host=x,addr=127.0.0.1 | grep -i forcecommand   # phải in "forcecommand none"
```

Mạng công ty chặn SSH thẳng, nên Bảo đi qua tunnel IAP: cấp `roles/compute.viewer` trên VM và `roles/iap.tunnelResourceAccessor` có điều kiện `destination.ip == "<IP nội bộ của VM>" && destination.port == 22` cho tài khoản Google của Bảo. Trên máy Bảo, `~/.ssh/config`:

```
Host tripflix-ai
  HostName tripflix-staging
  User bao
  ProxyCommand gcloud compute start-iap-tunnel %h 22 --listen-on-stdin --project=tripflix-staging --zone=asia-southeast1-b
```

Không dùng `gcloud compute ssh`: lệnh đó tự thêm key vào metadata của project, key đó vào được mọi VM. Thu hồi: xoá dòng trong `/home/bao/.ssh/authorized_keys` và gỡ hai quyền IAM.

### Tóm tắt bình luận

Worker nghe bình luận, gọi DeepSeek, ghi tóm tắt về core-api. core-api cần từ `sha-307edcd` trở lên để ẩn `safety.pendingWarnings` với người không phải staff.

1. Tạo service client, ghi secret thẳng vào `.env.server`, không in ra màn hình. Secret chỉ tạo được một lần; client `ai-service` đã có thì lệnh báo lỗi, khi đó hỏi người đang giữ secret.

```bash
cd ~/tripflix-be
dc --profile api run --rm --no-deps -T core-api node dist/cli/service-client.js create ai-service core-api \
  | sed -n 's/^SERVICE_CLIENT_SECRET=/AI_SERVICE_CLIENT_SECRET=/p' >> deploy/.env.server
grep -c '^AI_SERVICE_CLIENT_SECRET=.' deploy/.env.server   # 1 là đạt
```

2. Trong `.env.ai` cần `DEEPSEEK_API_KEY` (không gửi qua chat), trong `.env.server` cần `AI_TAG=sha-<7 ký tự>`. Ghim `AI_TAG` thì thêm tag đó vào `GHCR_KEEP_TAGS` của repo `tripflix-ai`.
3. Chạy và xem log:

```bash
dc --profile ai up -d ai-summary-worker
dc --profile ai logs -f ai-summary-worker
```

Mặc định worker được 1 nhân và 1 luồng phân loại (`AI_WORKER_CPUS`, tối đa 1,5 GB RAM), để không giành CPU của core-api trên máy 2 vCPU. Đo bằng `docker stats` khi có nhiều bình luận trước khi tăng. Tắt gọi DeepSeek khẩn cấp: đặt `SUMMARY_LLM_KILL=true` trong `.env.ai` (`ai-config.sh set` tự chạy lại service). Lần chạy đầu worker đọc lại cả sự kiện bình luận cũ, mỗi bài có bình luận tốn khoảng một lần gọi DeepSeek.

### Gắn nhãn bình luận (TF44)

`ai-label-worker` đọc `stream:core.content` bằng group `ai-labels`, ghi `ai:labels:*` và `ai:safety:*` vào Redis (TTL 30 ngày). Không gọi core-api, không gọi LLM, không cần secret; vẫn phải có `LLM_PROVIDER` để khởi động. Cần `AI_TAG` từ `sha-e630bc9`. Staging dùng ~290 MB RAM, giới hạn 1 nhân và 1 GB.

```bash
dc --profile ai up -d ai-label-worker
dc --profile ai logs -f ai-label-worker   # cần dòng "listening on stream:core.content"
dc exec redis redis-cli XINFO GROUPS stream:core.content   # ai-labels: lag 0, pending 0 là đạt
```

Sự cố model: đặt `CLASSIFIER_ENABLED=false` trong `.env.ai` (tắt bộ phân loại ở cả hai worker) hoặc `dc stop ai-label-worker`. Lần chạy đầu worker đọc lại cả sự kiện cũ trong stream.

### Kiểm duyệt (`ai-service`)

core-api gọi `POST http://ai-service:8000/moderate` với chữ và URL ảnh của bài, bình luận; ai-service hỏi OpenAI moderation (miễn phí) rồi trả cờ vi phạm. Gateway chỉ mở `/ai/chat` (mục Trợ lý Tripi), nên `/moderate` chỉ gọi được trong mạng nội bộ. ai-service chỉ nhận service token của core-api, kiểm bằng `http://core-api:3000/.well-known/jwks.json`, issuer `tripflix-core` như core-api. Không dùng bộ phân loại, không cần `LLM_PROVIDER`; giới hạn nửa nhân, 1 GB RAM. Cần `AI_TAG` từ `sha-7a1ab56` trở lên.

1. Đặt `OPENAI_API_KEY` trong `.env.ai` (Bảo dùng `ai-config.sh set`), không gửi qua chat. Trên server, nhập thẳng mà không in ra màn hình:

```bash
cd ~/tripflix-be
grep -c '^OPENAI_API_KEY=' deploy/.env.ai   # 0 thì thêm, 1 thì sửa giá trị của dòng đó
read -rs k && printf 'OPENAI_API_KEY=%s\n' "$k" >> deploy/.env.ai && unset k
grep -c '^OPENAI_API_KEY=.' deploy/.env.ai   # 1 là đạt
```

2. Chạy, rồi gọi thử từ core-api không kèm token: `401` là ai-service chạy, core-api tới được và đã chặn người gọi lạ.

```bash
dc --profile ai up -d --wait ai-service
dc --profile api exec -T core-api node -e "fetch('http://ai-service:8000/moderate',{method:'POST'}).then(r=>console.log(r.status))"
```

Thiếu key thì `/moderate` trả `503` và core giữ bước lọc regex. Thu hồi key: để trống `OPENAI_API_KEY` trong `.env.ai` rồi chạy lại lệnh `up` (hoặc `ai-config.sh set`).

3. Cho core-api gọi ai-service. Cần client `core-api` với audience `ai-service`: core-api dùng nó lấy token gửi kèm `/moderate`. Client này khác client `ai-service` của phần tóm tắt. Tạo client, ghi secret thẳng vào `.env.server`, không in ra màn hình. Secret chỉ tạo được một lần; client `core-api` đã có thì lệnh báo lỗi, khi đó hỏi người đang giữ secret.

```bash
cd ~/tripflix-be
dc --profile api run --rm --no-deps -T core-api node dist/cli/service-client.js create core-api ai-service \
  | sed -n 's/^SERVICE_CLIENT_SECRET=/MODERATION_SERVICE_CLIENT_SECRET=/p' >> deploy/.env.server
grep -c '^MODERATION_SERVICE_CLIENT_SECRET=.' deploy/.env.server   # 1 là đạt
grep -q '^AI_SERVICE_URL=' deploy/.env.server && sed -i 's#^AI_SERVICE_URL=.*#AI_SERVICE_URL=http://ai-service:8000#' deploy/.env.server \
  || echo 'AI_SERVICE_URL=http://ai-service:8000' >> deploy/.env.server
```

4. Chạy lại core-api để nhận biến mới (`--no-deps`: không chạy lại migrate), rồi kiểm core-api đã thấy cả hai biến. Lệnh chỉ in độ dài secret, không in secret.

```bash
dc --profile api up -d --no-deps --wait core-api
dc --profile api exec -T core-api node -e "console.log(process.env.AI_SERVICE_URL, (process.env.MODERATION_SERVICE_CLIENT_SECRET||'').length)"
```

Ra `http://ai-service:8000` và một số lớn hơn 0 là đạt. Bỏ kiểm duyệt bằng AI: xoá `AI_SERVICE_URL` trong `.env.server` rồi chạy lại lệnh `up` ở trên, core quay về lọc bằng regex.

5. Bật ViSoBERT INT8 (cần `AI_TAG` từ `sha-eadf699`). Model chạy cạnh OpenAI. Khi model bận, lỗi hoặc quá 1,5 giây, ai-service chỉ dùng kết quả OpenAI và ghi log `moderation.visobert unavailable`. Nội dung chỉ ViSoBERT gắn cờ sẽ vào hàng chờ duyệt, không tự bị ẩn.

```bash
cd ~/tripflix-be
grep -q '^IS_VISOBERT_ENABLED=' deploy/.env.ai && sed -i 's/^IS_VISOBERT_ENABLED=.*/IS_VISOBERT_ENABLED=true/' deploy/.env.ai \
  || echo 'IS_VISOBERT_ENABLED=true' >> deploy/.env.ai
dc --profile ai up -d --no-deps --wait ai-service
dc --profile ai exec -T ai-service printenv IS_VISOBERT_ENABLED   # true là đạt
```

Gọi thử `/moderate` có token: trường `model` có `+visobert-vihsd@` và `scores` có `visobert/toxic` là model đang chạy. Tắt: đặt `IS_VISOBERT_ENABLED=false` rồi chạy lại lệnh `up`.

### Trợ lý Tripi (`POST /ai/chat`)

App gọi `https://<API_HOST>/ai/chat`. Gateway chỉ nhận đúng `POST` vào đường này, bỏ tiền tố `/ai` rồi chuyển tới `ai-service:8000/chat` (`traefik/server.yml`, router `ai-chat`, hạn mức `rate-limit-chat`). Web gọi khác origin nên trình duyệt gửi `OPTIONS /ai/chat` trước: router `ai-chat-preflight` chuyển preflight tới CORSMiddleware của ai-service (hạn mức `rate-limit-api`), ai-service nhận origin trong `CORS_ORIGINS` (lấy từ `AUTH_WEB_ORIGINS`). ai-service chỉ nhận token người dùng, kiểm bằng JWKS của core-api rồi hỏi `/api/auth/me` để chặn phiên đã thu hồi. Cần `AI_TAG` từ `sha-164c7db` trở lên.

`CHAT_LLM_ENABLED=false` (mặc định): Tripi chỉ tìm bài, chỗ ở, chuyến bay bằng API của core, không gọi DeepSeek. Đặt `true` thì mỗi câu chat gọi DeepSeek một lần để hiểu câu hỏi, dùng `DEEPSEEK_API_KEY` sẵn có của phần tóm tắt.

1. Sau khi chép `compose.server.yaml` và `traefik/server.yml` mới lên máy, đổi tag rồi chạy lại AI và gateway:

```bash
cd ~/tripflix-be
sed -i 's/^AI_TAG=.*/AI_TAG=sha-164c7db/' deploy/.env.server
grep -q '^CHAT_LLM_ENABLED=' deploy/.env.ai || echo 'CHAT_LLM_ENABLED=false' >> deploy/.env.ai
dc --profile ai up -d --wait ai-service ai-summary-worker ai-label-worker
dc --profile gateway up -d --wait traefik
```

2. Gọi thử từ laptop không kèm token, không kèm body: `422` là đạt (gateway tới được ai-service; khách chat được không cần đăng nhập nên ai-service đi tiếp và chỉ báo thiếu `conversationId`, `message`). Lệnh này không gọi LLM, không tốn lượt. `404` là gateway chưa có router mới. Bản ai-service trước Tripi v3 (chưa cho khách chat) trả `401`.

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://api.tripflix.io.vn/ai/chat
```

Preflight của web: `200` và có `access-control-allow-origin: https://tripflix.io.vn` là đạt. `404` là gateway chưa có router `ai-chat-preflight`; `400` là ai-service chưa nhận `CORS_ORIGINS` (chạy lại `ai-service`).

```bash
curl -si -X OPTIONS https://api.tripflix.io.vn/ai/chat -H 'Origin: https://tripflix.io.vn' -H 'Access-Control-Request-Method: POST' -H 'Access-Control-Request-Headers: authorization,content-type' | grep -iE '^HTTP|access-control-allow-origin'
```

3. Chạy app với `EXPO_PUBLIC_AI_URL=https://api.tripflix.io.vn/ai`. Tắt trợ lý khẩn cấp: xoá router `ai-chat` trong `traefik/server.yml` rồi chạy lại gateway; chỉ tắt DeepSeek: đặt `CHAT_LLM_ENABLED=false` trong `.env.ai` rồi chạy lại `ai-service` (hoặc `ai-config.sh set`).

#### Tripi v3: hai agent và hạn mức

Mỗi lượt chat gọi 2 LLM: Controller (OpenAI, mặc định `gpt-5-nano`) chọn công cụ, Responder (DeepSeek) viết câu trả lời. Hạn mức lượt, token và chi tiêu nằm trong Redis của stack. Giá token của Controller và `CHAT_SYSTEM_DAILY_USD=3` nằm trong `.env.ai` (mặc định theo `.env.ai.example`). Không đặt giá rỗng: `ai-config.sh` từ chối.

1. Trong `.env.ai` cần `OPENAI_API_KEY`, `DEEPSEEK_API_KEY` (không gửi qua chat) và `CHAT_IDENTITY_SALT`; trong `.env.server` cần `AI_FORWARDED_ALLOW_IPS`. Hai biến sau lấy như sau:

```bash
cd ~/tripflix-be
# Salt băm IP khách: sinh một lần cho mỗi môi trường, không đổi (đổi thì hạn mức khách tính lại từ đầu).
grep -q '^CHAT_IDENTITY_SALT=.' deploy/.env.ai || { sed -i '/^CHAT_IDENTITY_SALT=$/d' deploy/.env.ai; echo "CHAT_IDENTITY_SALT=$(openssl rand -hex 32)" >> deploy/.env.ai; }
# Dải mạng compose có Traefik. ai-service chỉ tin X-Forwarded-For từ dải này.
net=$(docker inspect tripflix-server-traefik-1 -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}')
subnet=$(docker network inspect "$net" -f '{{(index .IPAM.Config 0).Subnet}}'); echo "$subnet"
grep -q '^AI_FORWARDED_ALLOW_IPS=' deploy/.env.server || echo "AI_FORWARDED_ALLOW_IPS=$subnet" >> deploy/.env.server
```

- Đặt cả dải mạng thay vì IP của Traefik, vì IP Traefik đổi mỗi lần tạo lại container, còn dải mạng giữ nguyên tới khi mạng bị xoá (`dc down`). Sau `dc down` thì lấy lại dải mạng như trên.
- Vẫn an toàn vì ai-service không mở cổng ra ngoài, và Traefik bỏ `X-Forwarded-For` do client tự gửi.
- Không đặt thì mọi khách chung IP của Traefik và chạm hạn mức khách rất nhanh.

2. Chép `compose.server.yaml` và `traefik/server.yml` mới lên máy, đổi `AI_TAG`, rồi chạy lại AI. Traefik đọc `server.yml` một lần lúc khởi động (không bật `watch`), nên sửa router hay middleware thì phải restart gateway, mất kết nối vài giây:

```bash
dc --profile ai up -d --wait ai-service
dc --profile gateway restart traefik
dc --profile ai exec -T ai-service printenv FORWARDED_ALLOW_IPS   # phải là dải mạng, không phải 127.0.0.1
```

3. Gọi thử từ app khi chưa đăng nhập: khách chat được, hạn mức tính theo IP (`chat_guest_daily_turns`, `chat_guest_turns_per_minute` trong `app/core/config.py` của tripflix-ai; compose không đặt nên lấy mặc định của image). `sha-336e170`: 5 lượt/ngày, 3 lượt/phút; từ commit `2ff99eb` (nới để test): 300 lượt/ngày, 15 lượt/phút. Hết lượt thì trả `429 GUEST_LIMIT_REACHED` và app mời đăng nhập. Log `ai-service` ghi mã người dùng hoặc IP đã băm, token, chi phí, không ghi nội dung tin nhắn.
4. Đo tải trên staging trước khi mở cho người dùng: 10 rồi 30 lượt chat cùng lúc, trong lúc gửi bình luận để core gọi `/moderate` (hai việc chung một tiến trình, nửa nhân). Đạt khi p95 của `/moderate` vẫn dưới timeout của core-api và `ai-service` không bị khởi động lại vì hết RAM. Khi đo, hạ `CHAT_SYSTEM_DAILY_USD` (ví dụ `0.5`) trong `.env.ai` rồi chạy lại `ai-service`.

### Giữ log

Log của mọi container dùng driver `json-file`, xoay theo dung lượng: 3 file × 10 MB mỗi container (`x-logging`). Quy định: log chat của ai-service giữ tối đa 14 ngày. Với lượng chat hiện tại thì 30 MB bị xoay trước 14 ngày, nên chưa cần thêm gì. Khi lượng chat tăng tới mức 30 MB giữ được lâu hơn 14 ngày, cần thêm bước xoá theo ngày.

## Giai đoạn 6: chuyển mã video (`video-worker`)

Server chạy bản Go (`apps/video-worker-go`, image `video-worker-go`), không chạy bản TypeScript. Hai bản nhận cùng sự kiện và ghi cùng bố cục file trên S3, nhưng không chạy cùng lúc vì chung consumer group `video-worker`. Service trong profile `video`, giới hạn 1 nhân, 1 GB RAM.

1. Tạo IAM user riêng cho server, chỉ được đọc, ghi trong thư mục của server trên bucket:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Effect": "Allow",
         "Action": ["s3:GetObject", "s3:PutObject", "s3:AbortMultipartUpload"],
         "Resource": "arn:aws:s3:::tripflix-media-dev/staging/*"
       },
       {
         "Effect": "Allow",
         "Action": "s3:ListBucket",
         "Resource": "arn:aws:s3:::tripflix-media-dev",
         "Condition": { "StringLike": { "s3:prefix": "staging/*" } }
       }
     ]
   }
   ```

   `s3:ListBucket` giới hạn trong `staging/`, để file không có thì S3 trả 404 thay vì 403, worker báo đúng lỗi "không thấy file".

   Tạo access key cho user đó. Không gửi key qua chat.
2. Ghi key vào `.env.server` mà không để key hiện trên màn hình hay trong lịch sử lệnh:

   ```bash
   cd ~/tripflix-be/deploy
   read -rs -p 'AWS_ACCESS_KEY_ID: ' k; echo; read -rs -p 'AWS_SECRET_ACCESS_KEY: ' s; echo
   sed -i "s|^AWS_ACCESS_KEY_ID=.*|AWS_ACCESS_KEY_ID=$k|; s|^AWS_SECRET_ACCESS_KEY=.*|AWS_SECRET_ACCESS_KEY=$s|" .env.server; unset k s
   ```

   Kiểm `S3_KEY_PREFIX=staging/` khớp với thư mục trong chính sách IAM. Thêm `VIDEO_WORKER_TAG=sha-<7 ký tự>` (bản có image `video-worker-go`).
3. Chạy lại core-api để nhận key (core-api cấp link tải lên), rồi bật worker:

   ```bash
   dc --profile api up -d --no-deps --wait core-api
   dc --profile video pull video-worker && dc --profile video up -d video-worker
   dc --profile video logs --tail 20 video-worker
   ```

   Log có dòng `video-worker đã chạy, đang chờ việc từ stream:media` là đạt.
4. Đăng một video trên app. Bài hiện video sau khi xong 360p (video 60 giây khoảng 3 phút), các mức cao hơn có sau.

Tắt worker: `dc --profile video stop video-worker`. Việc đang làm dở sẽ được nhận lại khi bật lên.

## Đăng nhập Google

Backend kiểm ID token của Google theo `GOOGLE_CLIENT_IDS`. Web gắn `NEXT_PUBLIC_GOOGLE_CLIENT_ID` vào bundle lúc build. Thiếu một trong hai thì không đăng nhập bằng Google được: backend trả `503`, web không hiện nút.

1. **Google Cloud Console → APIs & Services → Credentials**, mở OAuth client loại *Web application* mà dev đang dùng (hoặc tạo client mới). Trong *Authorized JavaScript origins*, thêm `https://<WEB_HOST>` và `https://www.<WEB_HOST>`. Web dùng popup lấy ID token nên không cần redirect URI.
2. **OAuth consent screen:** chuyển *Publishing status* sang *In production*. Nếu vẫn để *Testing*, chỉ các email nằm trong *Test users* mới đăng nhập được.
3. Thêm Client ID vào `.env.server`. Client ID là giá trị công khai, không phải secret:

   ```bash
   GOOGLE_CLIENT_IDS=<client id>.apps.googleusercontent.com
   ```

   App mobile có client Android hoặc iOS riêng thì thêm vào cùng dòng, cách nhau bằng dấu phẩy.
4. Khởi động lại API: `dc --profile api --profile gateway --profile mail up -d --wait`.
5. Trên GitHub repo `tripflix-fe`, vào Settings → Secrets and variables → Actions → *Variables*, tạo biến `GOOGLE_CLIENT_ID` có cùng Client ID. Workflow `publish` truyền biến này vào lúc build web. Merge một commit bất kỳ vào `develop` để build lại web.

Kiểm tra: `curl -s -X POST https://<API_HOST>/api/auth/google -H 'content-type: application/json' -d '{"idToken":"x"}'` phải trả `401` (token sai), không phải `503`. Trang `/login` phải hiện nút Google, và đăng nhập thử bằng tài khoản Google phải vào được trang tài khoản.

## Thanh toán VNPay và cổng demo

Đặt `VNPAY_TMN_CODE`, `VNPAY_HASH_SECRET`, `VNPAY_PAYMENT_URL` và `VNPAY_API_URL` theo cấu hình merchant production do VNPay cấp. Giữ mã merchant và khoá ký trong `.env.server`. Core API production chỉ bật VNPay khi đủ cấu hình, với URL HTTPS ngoài sandbox. `VNPAY_RETURN_URL` mặc định là trang kết quả trên web. Đặt IPN của merchant về `https://<API_HOST>/api/payments/vnpay/ipn`.

Demo bằng VNPay sandbox trên server production: đặt thêm `VNPAY_ALLOW_SANDBOX=true` cùng `VNPAY_PAYMENT_URL` và `VNPAY_API_URL` trỏ về sandbox `sandbox.vnpayment.vn`, rồi tạo lại container core-api. Core-api cũng coi `vnpaytest.vn` là sandbox, chặn thêm cho chắc. `VNPAY_ALLOW_SANDBOX` chỉ nhận `true` hoặc `false`; giá trị khác thì core-api không khởi động được. Thiếu cờ này thì core-api tắt VNPay và ghi lý do trong log. Có cờ thì log có cảnh báo "VNPay đang chạy SANDBOX trên production" mỗi lần khởi động. Hai URL phải cùng là sandbox. Tắt demo bằng cách xoá cờ hoặc đặt `false`.

Cổng giả lập mặc định tắt. Máy local hoặc server demo dùng `compose.yaml` có thể bật bằng `ENABLE_MOCK_PAYMENT=true` khi `NODE_ENV` khác `production`. Core API production luôn tắt cổng giả lập và Traefik trong `compose.server.yaml` chặn tiền tố `/api/mock-gateway`.

Cập nhật `compose.server.yaml`, `traefik/server.yml` và cấu hình merchant trên server trước khi cập nhật image core-api. Khởi động lại Traefik để nạp cấu hình router mới.

## Observability: metric, trace cho trang `/analytics`

Trang `/analytics` của admin đọc metric từ Prometheus và trace từ Tempo qua core-api (`docs/observability.md`). core-api, notification-service gửi metric, trace sang `otel-collector`, Collector chuyển trace sang Tempo, Prometheus lấy metric từ Collector mỗi 15 giây.

- Ba service nằm trong `compose.server.yaml`, profile `observability`, cấu hình trong `deploy/observability/`. `deploy-api.sh` không bật profile này nên không đụng tới. Bật một lần thì chạy tiếp qua các lần deploy sau.
- Biến của core-api và notification-service đã có mặc định trong compose, `.env.server` không cần thêm gì. Trace lấy mẫu 10% (`OTEL_TRACES_SAMPLER_ARG`); metric request vẫn đo đủ.
- Không mở cổng nào ra ngoài. Giới hạn RAM: Collector 256 MB, Prometheus 512 MB, Tempo 512 MB. Prometheus giữ 7 ngày hoặc 2 GB, Tempo giữ 48 giờ.

Bật lần đầu: chép `compose.server.yaml` và thư mục `observability/` của `deploy/` lên `~/tripflix-be/deploy/`, rồi:

```bash
dc --profile observability up -d
dc --profile api up -d --no-deps core-api          # nhận biến OTEL, ANALYTICS mới
dc --profile mail up -d --no-deps notification-service
dc --profile observability ps                      # 3 service running
```

Kiểm: gọi vài request vào API, đợi khoảng 1 phút, rồi

```bash
dc exec -T prometheus wget -qO- 'http://localhost:9090/api/v1/query?query=count(tripflix_http_server_duration_seconds_count)'   # result không rỗng
dc exec -T prometheus wget -qO- 'http://tempo:3200/api/search?limit=3'   # có traceID (image Tempo không có wget)
```

Trang `/analytics` (tài khoản superadmin) phải báo nguồn `ready`, có số request và trace.

Tắt: đặt `OTEL_SDK_DISABLED=true` trong `.env.server`, tạo lại core-api và notification-service, rồi `dc --profile observability stop`. Collector dừng mà app vẫn bật thì app chỉ ghi log lỗi gửi, không ảnh hưởng request.

## Tìm kiếm: Typesense (TF13)

`typesense` chạy cùng profile `api` với core-api, không mở cổng, `mem_limit: 1g` (đo 0,5–0,7 GB ở 44k mục). core-api đợi Typesense healthy rồi mới chạy.

Bật lần đầu trên server đang chạy (làm lúc ít người dùng):

```bash
df -h / && free -h                                   # cần trống ít nhất ~2 GB đĩa (lượt dựng ghi ~0,75 GB)
grep -q '^TYPESENSE_API_KEY=.' .env.server || echo "TYPESENSE_API_KEY=$(openssl rand -hex 32)" >> .env.server
# Chép compose.server.yaml mới lên server (deploy chỉ kéo image, không chép file), rồi:
dc --profile api up -d --wait core-api               # tự bật typesense trước, core-api khởi động lại
dc --profile api logs core-api | grep "Đã dựng chỉ mục tìm khám phá"
```

- Phải đặt `TYPESENSE_API_KEY` **trước** khi chép compose mới: thiếu biến thì mọi lệnh `dc` báo lỗi, kể cả deploy tự động. core-api production cũng không khởi động nếu key trống hoặc là `dev-typesense-key`.
- Lần đầu core-api tự dựng chỉ mục khoảng 1–2 phút; trong lúc đó tìm kiếm trả rỗng. Sau đó bài mới, sửa, ẩn đồng bộ theo sự kiện; đối soát toàn bộ mỗi 24 giờ.
- Quay lui: thêm `SEARCH_BACKEND=postgres` vào `.env.server`, chạy `dc --profile api up -d --wait core-api`. Không cần migrate hay xoá gì; Typesense vẫn chạy nhưng không được dùng.

## Vận hành

```bash
dc --profile api logs -f core-api
dc --profile api --profile gateway --profile mail --profile observability pull && dc --profile api --profile gateway --profile mail --profile observability up -d --wait   # cập nhật bản mới, migrate chạy lại trước API
```

`CORE_API_TAG` (core-api và migrate), `NOTIFICATION_TAG` (notification-service) và `VIDEO_WORKER_TAG` (video-worker) trong `.env.server` chọn bản chạy. Mỗi app một biến vì CI chỉ build image của app có thay đổi, nên sha mới nhất của app này có thể không có ở app kia. Nên dùng `sha-<7 ký tự>` để biết chính xác bản đang chạy. Biến nào chưa đặt thì dùng `IMAGE_TAG` cũ, không có cả hai thì dùng `develop`.

Khi bật deploy backend tự động, mỗi lần merge vào `develop` có image mới thì CI ghi đè `CORE_API_TAG`, `NOTIFICATION_TAG`. Muốn giữ một bản cũ thì tắt `API_AUTO_DEPLOY` trước (mục Deploy backend tự động).

Đổi bản ghim thì cập nhật luôn biến repo `GHCR_KEEP_TAGS` (Settings → Secrets and variables → Actions → Variables), để workflow dọn GHCR hằng tuần không xoá bản đang chạy. Nhiều tag cách nhau bằng dấu cách.

`docker compose down -v` xoá luôn database. Chưa có backup thì không chạy lệnh này trên server.

## Deploy web tự động

Merge vào `develop` của `tripflix-fe`: CI đạt, GitHub build image web, rồi SSH vào server chạy `deploy-web.sh` với tag `sha-xxxxxxx`. Script pull image, khởi động lại riêng `web`, kiểm tra website; không đạt thì quay về bản trước và báo workflow lỗi.

Key của CI chỉ chạy được script này. User `deploy` không có quyền Docker, sudo chỉ cho phép chạy đúng script này dưới user đang chạy compose. Tag đang chạy nằm trong `deploy/.env.web`, file này không commit.

Cài trên server, sau khi chép `deploy/` mới lên máy (`<user>` là user đang chạy compose):

```bash
sudo install -m 755 -o root -g root ~/tripflix-be/deploy/deploy-web.sh /opt/tripflix/deploy.sh
echo 'deploy ALL=(<user>) NOPASSWD: /opt/tripflix/deploy.sh' | sudo tee /etc/sudoers.d/tripflix-deploy >/dev/null
sudo chmod 440 /etc/sudoers.d/tripflix-deploy
sudo visudo -cf /etc/sudoers.d/tripflix-deploy
```

Image trên GHCR là private, nên `<user>` phải `docker login ghcr.io` bằng token chỉ có quyền `read:packages`.

Quay về bản cũ: chạy workflow `deploy-web` trên GitHub với commit muốn dùng, hoặc trên server chạy `/opt/tripflix/deploy.sh sha-xxxxxxx`.

- Kiểm tra tự động chỉ phát hiện web không trả 200, không phát hiện lỗi giao diện hay nghiệp vụ.
- Phần này áp dụng cho web và Back Office (mục dưới). Backend xem mục Deploy backend tự động.

## Back Office

Back Office (`tripflix-fe/apps/admin`) chạy ở `https://<ADMIN_HOST>`, mặc định `admin.<WEB_HOST>`, hiện là `https://admin.tripflix.io.vn`. CI gắn địa chỉ API và web vào bundle lúc build; web được build với `NEXT_PUBLIC_ADMIN_URL` trỏ về địa chỉ này cho nút "Trang quản trị".

Deploy giống web: merge vào `develop` có thay đổi admin thì workflow gửi `admin sha-xxxxxxx` tới cùng script. Tag nằm trong `deploy/.env.web` (`ADMIN_IMAGE`, `ADMIN_TAG`), cạnh tag của web. Service `admin` ở profile `admin`, nên `dc --profile gateway up -d` không tự bật; script tự bật profile này.

Cài một lần, theo thứ tự:

1. Ở Tenten, thêm bản ghi A `admin` trỏ về IP của server.
2. Trên server, trong `.env.server`, thêm origin của Back Office vào `AUTH_WEB_ORIGINS`, ví dụ `https://tripflix.io.vn,https://admin.tripflix.io.vn`. Thiếu thì API chặn đăng nhập trên Back Office (CORS, chống CSRF). Đặt `ADMIN_HOST` nếu không dùng `admin.<WEB_HOST>`.
3. Chép `deploy/` mới lên server, cài lại script (bản cũ chỉ hiểu tag của web) và áp dụng cấu hình:

   ```bash
   sudo install -m 755 -o root -g root ~/tripflix-be/deploy/deploy-web.sh /opt/tripflix/deploy.sh
   dc --profile api --profile gateway up -d core-api traefik   # core-api nhận AUTH_WEB_ORIGINS mới, Traefik nhận router admin
   ```

4. Deploy lần đầu: chạy workflow `deploy-web` trên GitHub, chọn `admin` và commit có image admin, hoặc trên server chạy `/opt/tripflix/deploy.sh admin sha-xxxxxxx`. Lần đầu không đạt thì script dừng container admin, vì không có bản trước để quay về.

Xong khi `https://admin.tripflix.io.vn/healthz` trả 200 với chứng chỉ hợp lệ và đăng nhập được bằng tài khoản moderator hay superadmin.

## Deploy backend tự động

Merge vào `develop` của `tripflix-be`: CI đạt, GitHub build image của app có thay đổi. Sau đó, với từng app trong `core-api` rồi `notification-service`, workflow SSH vào server chạy `deploy-api.sh <app> sha-xxxxxxx`. Script:

1. Ghi tag mới vào `CORE_API_TAG` hoặc `NOTIFICATION_TAG` trong `.env.server`, rồi pull image. Pull lỗi thì trả lại file, app không bị đụng tới.
2. Backup database của app (`core` hoặc `notification`) vào `~/backups/auto-<db>-<giờ>-before-<tag>.dump`, giữ 20 bản mới nhất mỗi database. Backup lỗi thì không deploy.
3. Chạy app. core-api chạy `migrate` trước; migrate lỗi thì core-api cũ vẫn chạy.
4. Kiểm tra healthcheck của container. Với core-api, kiểm thêm `https://<API_HOST>/api/v1/feed` phải trả 200.
5. Không đạt thì trả lại `.env.server` và chạy lại image cũ, không chạy lại migrate. Workflow báo lỗi kèm log của app.

Chỉ chạy khi biến repo `API_AUTO_DEPLOY=true` (Settings → Secrets and variables → Actions → Variables). Đặt `false` để tắt ngay, ví dụ trong lúc demo; image vẫn được build. App chưa chạy trên server thì script chỉ ghi tag, không tự bật.

Log từng lần deploy nằm trong `~/deploy-logs/`. Script chạy tiếp đến cuối kể cả khi GitHub huỷ lần chạy (có merge mới) hay SSH bị đứt. Lần deploy sau đợi lần trước xong rồi mới chạy.

### Cài một lần

Trên máy của bạn, tạo key riêng cho repo này (không dùng lại key của `tripflix-fe`, để thu hồi riêng được), đưa private key vào secret rồi xoá file:

```bash
ssh-keygen -t ed25519 -N '' -C ci-tripflix-be -f ./tripflix-be-deploy
gh secret set DEPLOY_SSH_KEY --repo Sukemcute/tripflix-be < ./tripflix-be-deploy
rm ./tripflix-be-deploy
cat ./tripflix-be-deploy.pub   # dòng này dán vào server ở bước dưới
```

Trên server, sau khi chép `deploy/` mới lên máy (`<user>` là user đang chạy compose):

```bash
sudo install -m 755 -o root -g root ~/tripflix-be/deploy/deploy-api.sh /opt/tripflix/deploy-api.sh
printf '%s\n' 'deploy ALL=(<user>) NOPASSWD: /opt/tripflix/deploy.sh, /opt/tripflix/deploy-api.sh' | sudo tee /etc/sudoers.d/tripflix-deploy >/dev/null
sudo chmod 440 /etc/sudoers.d/tripflix-deploy
sudo visudo -cf /etc/sudoers.d/tripflix-deploy
# Key chỉ chạy được script này: không shell, không chuyển cổng.
echo 'restrict,command="/opt/tripflix/deploy-api.sh" <dòng trong tripflix-be-deploy.pub>' | sudo tee -a /home/deploy/.ssh/authorized_keys >/dev/null
# Phải in "forcecommand none". Nếu in tên script của web thì sshd đang ép mọi key của deploy chạy script web: báo người cài.
sudo sshd -T -C user=deploy,host=x,addr=127.0.0.1 | grep -i forcecommand
```

Thử trên server với bản đang chạy (deploy lại đúng bản cũ, có backup): `/opt/tripflix/deploy-api.sh core-api sha-<bản đang chạy>`. Sau đó chạy workflow `deploy-api` trên GitHub với cùng commit. Cả hai đạt thì mới đặt `API_AUTO_DEPLOY=true`.

Quay về bản cũ: chạy workflow `deploy-api` trên GitHub, chọn app và commit muốn dùng, hoặc trên server chạy `/opt/tripflix/deploy-api.sh core-api sha-xxxxxxx`. Bản cũ không hiểu database sau migration mới thì phải khôi phục database (mục dưới).

- Kiểm tra tự động chỉ phát hiện app không trả lời, không phát hiện lỗi nghiệp vụ.
- Deploy chỉ kéo image mới. Sửa `compose.server.yaml` hay file khác trong `deploy/` vẫn phải chép lên server bằng tay.
- Bản server đang chạy thường là bản build mới nhất của app, nằm trong 5 bản workflow dọn GHCR giữ lại. Deploy lỗi rồi quay về, hay ghim tay một bản cũ, thì thêm tag đó vào `GHCR_KEEP_TAGS`.

### Khôi phục database

Thử khôi phục vào một database tạm, không đụng dữ liệu thật. Nên làm sau khi cài, và thỉnh thoảng làm lại:

```bash
f=$(ls -1t ~/backups/auto-core-*.dump | head -n 1)
dc exec -T postgres createdb -U postgres restore_test
dc exec -T postgres pg_restore -U postgres -d restore_test < "$f"
dc exec -T postgres psql -U postgres -d restore_test -tAc "select count(*) from information_schema.tables where table_schema not in ('pg_catalog','information_schema')"   # số bảng, phải lớn hơn 0
dc exec -T postgres dropdb -U postgres restore_test
```

Khôi phục thật ghi đè database `core`: mọi dữ liệu ghi sau lúc backup bị mất. Chỉ làm khi bản cũ không chạy được với database đã migrate, và báo team trước:

```bash
dc --profile api --profile ai stop core-api ai-summary-worker
dc exec -T postgres pg_restore -U postgres -d core --clean --if-exists --single-transaction < ~/backups/auto-core-<giờ>-before-<tag mới>.dump
/opt/tripflix/deploy-api.sh core-api sha-<bản cũ>   # core-api đang dừng nên chỉ ghi tag
dc --profile api --profile ai up -d --wait core-api ai-summary-worker
```
