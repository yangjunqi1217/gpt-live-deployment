# GPT‑Live 自建部署包

**[下载部署包 v0.1.1（ZIP）](https://github.com/yangjunqi1217/gpt-live-deployment/releases/download/v0.1.1/gpt-live-deployment-v0.1.1.zip)** · [查看全部发布版本](https://github.com/yangjunqi1217/gpt-live-deployment/releases)

在自己的 Linux 服务器部署 `codex-proxy-rs`，用自己的 ChatGPT 账号完成 Codex OAuth，再从网关创建 Client Key。客户端用自己的 Base URL 和 Client Key 发起 GPT‑Live 语音会话。网关负责鉴权和 WebRTC 建连，语音由客户端与上游通过 WebRTC 收发。

```text
客户端 ── HTTPS + Client Key ──> Nginx ──> codex-proxy-rs ── Codex OAuth ──> Codex Live
   └───────────────────────────── WebRTC 音频 ────────────────────────────────┘
```

这个包固定使用已实测的 `codex-proxy-rs 3.54.5`。语音请求走各自的 Codex OAuth 账号，能否建连取决于该账号的套餐、语音权限、用量和网络。此版本的语音调度会跳过已识别为 Free 的账号。本包里的 Client Key 指网关自己的调用凭据，由部署者在后台生成。 [上游版本](https://github.com/zyycn/codex-proxy-rs/releases/tag/v3.54.5) · [Codex Live 接口说明](https://github.com/zyycn/codex-proxy-rs/blob/v3.54.5/docs/api.md#codex-live-语音通话)

可以从仓库的 Releases 下载 `gpt-live-deployment-v0.1.1.zip`，也可以直接克隆仓库后按以下步骤操作。部署包的版本独立于网关的版本。

## 1. 启动网关

准备一台可正常访问上游服务的 Linux amd64 或 arm64 服务器。安装 Docker Engine、Docker Compose v2、curl 和 OpenSSL，确保当前用户能运行 `docker info`，并给网关的本机端口 `8080` 和数据库的本机端口 `5432`、`6379` 留出空间。可用内存建议从 2 GB 起步。

把 ZIP 上传到服务器并解压。在 `gpt-live-deployment` 目录运行下面两条命令。

```bash
bash install-gateway.sh
curl -fsS -o /dev/null -w 'HTTP %{http_code}\n' http://127.0.0.1:8080/healthz
```

脚本用包内的 `3.54.5` 配置启动网关、PostgreSQL 和 Redis，默认从 GHCR 和 Docker Hub 拉镜像。如果服务器已经预载 `upstream/compose.yaml` 指定的所有镜像，可运行 `CPR_USE_LOCAL_IMAGES=1 bash install-gateway.sh`。健康检查预期返回 `HTTP 204`。保存安装器输出的 `admin@cpr.local` 管理密码。工作目录里的 `codex-proxy-rs/.runtime/` 和 `codex-proxy-rs/deploy/config.yaml` 保存部署状态及凭据，分享时使用原始 ZIP。

## 2. 在管理后台授权并创建 Key

在自己的电脑运行以下命令，把 `YOUR_SSH_USER` 和 `YOUR_SERVER` 换成服务器的 SSH 用户和地址。保持终端连接，浏览器打开 `http://127.0.0.1:18081`。

```bash
ssh -NT -o ExitOnForwardFailure=yes \
  -L 127.0.0.1:18081:127.0.0.1:8080 YOUR_SSH_USER@YOUR_SERVER
```

1. 登录管理后台，进「账号管理」添加 OpenAI 账号，选择浏览器 OAuth 授权。
2. 打开后台生成的授权链接，用自己的 ChatGPT 账号登录。若浏览器最终跳到 `http://127.0.0.1:1455/auth/callback?...` 且页面无法打开，复制地址栏里的完整回调地址，粘回后台的「回调地址或授权码」，完成导入。回调地址含短期授权码，仅在自己的后台填写。
3. 在「API密钥」创建 Client Key，保存完整值。有其他上游账号时，可以创建专用账号组，并让此 Key 只访问该组。

现有部署的服务器通过已有的 Resin 出站代理接入上游。如果自己的服务器可以直连，上一步就足够。如果公司已有经授权的出站代理，可在后台创建并为账号选择该代理，再完成授权。代理地址须从网关容器可达，容器里的 `127.0.0.1` 指容器自身。上游因地区或账号权限拒绝时，核对服务支持的部署地区和账号资格。 [账号和出口代理说明](https://github.com/zyycn/codex-proxy-rs/blob/v3.54.5/docs/api.md#5-账号)

## 3. 验收一次真实语音

在客户端电脑解压同一个 ZIP，进入 `gpt-live-deployment/voice-test`，用 Node.js 22 或更新版本运行。把后台生成的 **Client Key** 保存到当前目录的 `client-key` 文件，只写一行。

```bash
chmod 600 client-key
npm ci
node call.mjs --check
node call.mjs
```

`--check` 检查 `GET /v1/models`，预期无 Key 返回 `401`、有 Key 返回 `200`。语音验收会通过 `POST /v1/live` 建连，播放合成测试语音「七乘八等于多少」，把上游声音写到当前脚本目录的 `reply.wav`，并打印状态和可用的转写。听到「五十六」或同义答复，即完成一次真实语音问答。

要接入自己的客户端，可参照 `voice-test/call.mjs`。用 Bearer Client Key 调用 `POST /v1/live`，发送 WebRTC SDP offer，再用返回的 SDP answer 建立媒体连接。验收使用 WebRTC DataChannel。原部署的独立 WebSocket sideband 握手未通过。

要试自己的录音，可以用 FFmpeg 转成单声道 48 kHz PCM，再传入文件路径。

```bash
ffmpeg -i question.wav -ar 48000 -ac 1 -f s16le question.pcm
node call.mjs question.pcm
```

### 直接输入文本，接收 GPT‑Live 语音

已部署网关的客户端继续使用原来的 Base URL 和 Client Key。运行 `npm ci` 后，在 `voice-test` 目录执行以下命令。把示例地址换成自己的网关地址，Key 沿用本目录的 `client-key` 文件，也可通过 `LIVE_KEY_FILE` 指定文件路径。

```bash
export LIVE_BASE_URL=https://live.example.com/v1
node call.mjs --text '请算出九乘八，只用中文说出答案。'
```

脚本通过 `POST /v1/live` 建立 `client` 委托会话，再通过 WebRTC 数据通道发送 `session.context.append`，其中 `channel` 为 `speakable`，内容为 `input_text`。GPT‑Live 的语音保存在 `text-reply.wav`，可用 `LIVE_REPLY_FILE` 指定路径。`outputText` 是有转写事件时附带的语音转写。公网 HTTPS 已配置且客户端出口在白名单内时，可直接调用。 [Codex 事件协议](https://github.com/openai/codex/blob/main/codex-rs/codex-api/src/endpoint/realtime_websocket/protocol.rs)

## 4. 需要免 SSH 时启用 HTTPS

做完上面的本机验收后，可以在服务器配置 Nginx。以下命令适用于 Debian/Ubuntu 的 `sites-available` 和 `sites-enabled` 布局。准备 Nginx 和 Certbot。可选择自己的域名（A 记录指向服务器），也可以直接使用自己的固定公网 IPv4。用裸 IP 时需要支持 IP 签发的 Certbot 5.4 或更新版本。 [Certbot IP 证书说明](https://letsencrypt.org/2026/03/11/shorter-certs-certbot/)

在云防火墙和系统防火墙允许 TCP `80` 供 ACME 校验和续期。TCP `443` 按当前方案只对各客户端实际的公网出口 IP 放行，每个地址用 `/32`。如果 Nginx 已经为同一域名或 IP 服务，先把这些规则合并到相应的 `server` 块。

在服务器的部署包目录运行，按实际情况设置 `LIVE_HOST`。示例只需选域名、IP 两种证书命令中的一种。

```bash
LIVE_HOST=live.example.com
sudo install -d -m 0755 /var/www/gpt-live-acme
sed "s/LIVE_HOST/$LIVE_HOST/g" nginx/http.conf.template \
  | sudo tee /etc/nginx/sites-available/gpt-live-acme >/dev/null
sudo ln -sfn /etc/nginx/sites-available/gpt-live-acme /etc/nginx/sites-enabled/gpt-live-acme
sudo nginx -t && sudo systemctl reload nginx
```

### 用域名签发证书

```bash
sudo certbot certonly --webroot -w /var/www/gpt-live-acme --cert-name gpt-live -d "$LIVE_HOST"
```

### 用公网 IPv4 签发证书

将 `LIVE_HOST` 设为本机的真实公网 IPv4，再执行前面的 HTTP 模板配置和下面的证书命令。

```bash
sudo certbot certonly --webroot -w /var/www/gpt-live-acme --cert-name gpt-live \
  --preferred-profile shortlived --ip-address "$LIVE_HOST"
```

### 启用 HTTPS 和续期

证书签出后启用 HTTPS 模板，让续期成功时重载 Nginx。确认 Certbot 安装方式已启用自动续期，并运行演练。IP 证书约六天过期，续期演练要在交付前通过。

```bash
sed "s/LIVE_HOST/$LIVE_HOST/g" nginx/https.conf.template \
  | sudo tee /etc/nginx/sites-available/gpt-live-https >/dev/null
sudo ln -sfn /etc/nginx/sites-available/gpt-live-https /etc/nginx/sites-enabled/gpt-live-https
sudo nginx -t && sudo systemctl reload nginx

sudo install -d -m 0755 /etc/letsencrypt/renewal-hooks/deploy
printf '%s\n' '#!/bin/sh' 'nginx -t && systemctl reload nginx' \
  | sudo tee /etc/letsencrypt/renewal-hooks/deploy/reload-gpt-live-nginx >/dev/null
sudo chmod 0755 /etc/letsencrypt/renewal-hooks/deploy/reload-gpt-live-nginx
sudo certbot renew --cert-name gpt-live --dry-run
```

在放行的客户端网络，用自己的 HTTPS 地址重跑两项验收。之后客户端直接用同一 Base URL 和 Key。管理端继续通过 SSH 隧道打开。

```bash
export LIVE_BASE_URL=https://live.example.com/v1
node call.mjs --check
node call.mjs
```

## 常见故障

| 现象 | 先检查 |
| --- | --- |
| 拉镜像失败 | 检查 Docker daemon 到 GHCR、Docker Hub 的连接。如果镜像已预载，可以使用本地镜像模式。 |
| 公网 HTTPS 超时 | 云端和系统的 TCP `443` 规则、设备实际公网出口 IP、Nginx 是否监听。换网络时，出口 IP 可能改变。 |
| 带 Key 返回 `401` | 当前文件里的 Key 是否由这个 Base URL 对应的网关签发，管理端是否显示启用。 |
| 模型列表正常，语音仍无法建连 | 检查 OAuth 账号的套餐、状态、语音资格和网关出站网络。模型列表验证的是路由和鉴权。 |
| 语音已建连，收不到声音 | 检查运行脚本的客户端是否能建立 WebRTC 媒体连接，以及录音是否为单声道 48 kHz PCM。HTTPS 能通和媒体可达是两项检查。 |
| 网关异常 | 在安装目录运行 `docker compose -f deploy/compose.yaml ps` 或 `docker compose -f deploy/compose.yaml logs --tail=100 codex-proxy-rs`。 |

## 上游来源

安装脚本基于 `zyycn/codex-proxy-rs` 的 `v3.54.5` 安装器改写。Compose 文件和配置模板来自同一版本。这些上游材料依据 Apache License 2.0 分发。 [上游安装器](https://github.com/zyycn/codex-proxy-rs/blob/v3.54.5/deploy/install.sh) · [许可证](upstream/LICENSE)
