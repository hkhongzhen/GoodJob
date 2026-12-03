#!/usr/bin/env bash
# 个人日常快速增量发布脚本（~10–25 秒生效，仅更新改动的前端/后端，不重装依赖、不动 communication 和 MySQL）。
#
# 适用场景：
#   - 只改了前端页面/样式/逻辑（frontend/）      -> ./deploy/personal/quick-deploy.sh frontend
#   - 只改了后端业务代码（backend/）              -> ./deploy/personal/quick-deploy.sh backend
#   - 前后端业务代码都改了（默认）                 -> ./deploy/personal/quick-deploy.sh both
#
# 不适用场景（请改用完整打包 ./deploy/personal/pack.sh + 远端 ./install.sh）：
#   - 新增/升级了 npm 依赖（package.json / package-lock.json）
#   - 修改了数据库表结构迁移（backend/src/migrate-mysql.ts）
#   - 修改了 WhatsApp 通信服务（whatsapp-plugin/）或 Docker Compose / Nginx 配置
#
# 可选参数：
#   --skip-build          跳过本地 npm run build（已提前构建好 dist 时使用）
#   --host <ssh-alias>    指定 SSH 主机别名，默认 goodjob-vps
set -Eeuo pipefail

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
TARGET="both"
SKIP_BUILD=false
SSH_HOST="${GOODJOB_VPS_HOST:-goodjob-vps}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    frontend|backend|both)
      TARGET="$1"
      shift
      ;;
    --skip-build)
      SKIP_BUILD=true
      shift
      ;;
    --host)
      SSH_HOST="${2:?--host 需要传入 SSH 主机名}"
      shift 2
      ;;
    -h|--help)
      sed -n '2,18p' "$0"
      exit 0
      ;;
    *)
      echo "未知参数：$1（用法：$0 [frontend|backend|both] [--skip-build] [--host goodjob-vps]）" >&2
      exit 1
      ;;
  esac
done

START_TS="$(date +%s)"
log() { printf '[quick-deploy] %s\n' "$*"; }

DEPLOY_FRONTEND=false
DEPLOY_BACKEND=false
[[ "$TARGET" == "frontend" || "$TARGET" == "both" ]] && DEPLOY_FRONTEND=true
[[ "$TARGET" == "backend"  || "$TARGET" == "both" ]] && DEPLOY_BACKEND=true

cd "$REPO_ROOT"

if [[ "$SKIP_BUILD" != "true" ]]; then
  if [[ "$DEPLOY_BACKEND" == "true" ]]; then
    log "本地编译 backend..."
    npm run build --workspace backend
  fi
  if [[ "$DEPLOY_FRONTEND" == "true" ]]; then
    log "本地编译 frontend 与 whatsapp-plugin Web..."
    npm run build --workspace frontend
    (cd "$REPO_ROOT/whatsapp-plugin" && npm run build:web)
  fi
fi

# 校验产物存在
if [[ "$DEPLOY_BACKEND" == "true" ]]; then
  [[ -f "$REPO_ROOT/backend/dist/server.js" ]] || { echo "缺少 backend/dist/server.js，请先构建" >&2; exit 1; }
fi
if [[ "$DEPLOY_FRONTEND" == "true" ]]; then
  [[ -f "$REPO_ROOT/frontend/dist/index.html" ]] || { echo "缺少 frontend/dist/index.html，请先构建" >&2; exit 1; }
fi

# 组装最小增量上传包（只传改动产物，体积通常仅 1–6 MB）
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/goodjob-quick-deploy.XXXXXX")"
SSH_SOCK="$TMP_DIR/ssh.sock"
trap 'ssh -o ControlPath="$SSH_SOCK" -O exit "$SSH_HOST" >/dev/null 2>&1 || true; rm -rf "$TMP_DIR"' EXIT

STAGE="$TMP_DIR/payload"
mkdir -p "$STAGE"
if [[ "$DEPLOY_BACKEND" == "true" ]]; then
  mkdir -p "$STAGE/backend"
  rsync -a "$REPO_ROOT/backend/dist/" "$STAGE/backend/dist/"
  rsync -a "$REPO_ROOT/backend/resources/" "$STAGE/backend/resources/"
  rsync -a "$REPO_ROOT/agent-skills/" "$STAGE/agent-skills/"
  rsync -a "$REPO_ROOT/agent-knowledge/" "$STAGE/agent-knowledge/"
fi
if [[ "$DEPLOY_FRONTEND" == "true" ]]; then
  mkdir -p "$STAGE/frontend"
  rsync -a "$REPO_ROOT/frontend/dist/" "$STAGE/frontend/dist/"
  chmod -R a+rX "$STAGE/frontend/dist"
  if [[ -f "$REPO_ROOT/whatsapp-plugin/dist/index.html" ]]; then
    mkdir -p "$STAGE/whatsapp-plugin"
    rsync -a "$REPO_ROOT/whatsapp-plugin/dist/" "$STAGE/whatsapp-plugin/dist/"
    chmod -R a+rX "$STAGE/whatsapp-plugin/dist"
  fi
fi

COMMIT="$(git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || printf 'local')"
VER="$(node -p 'require(process.argv[1]).version' "$REPO_ROOT/frontend/public/product-config.json")"
TS="$(date +%Y%m%d-%H%M%S)"
NEW_RELEASE="${VER}-${COMMIT}-q${TS}"

ARCHIVE="$TMP_DIR/quick-${TS}.tar.gz"
tar -C "$STAGE" -czf "$ARCHIVE" .
SIZE="$(du -h "$ARCHIVE" | cut -f1)"
log "增量包已生成（${SIZE}，target=${TARGET}，release=${NEW_RELEASE}），正在上传至 ${SSH_HOST}..."

REMOTE_DIR="/tmp/goodjob-quick-${TS}"
SSH_OPTS=(-o ControlMaster=auto -o "ControlPath=$SSH_SOCK" -o ControlPersist=60 -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=4)
SCP_OK=false
for attempt in 1 2 3; do
  rm -f "$SSH_SOCK"
  if scp -q "${SSH_OPTS[@]}" "$ARCHIVE" "${SSH_HOST}:/tmp/goodjob-quick-${TS}.tar.gz"; then
    SCP_OK=true
    break
  fi
  log "上传第 ${attempt} 次中断，3 秒后重试..."
  sleep 3
done
[[ "$SCP_OK" == "true" ]] || { echo "上传失败（已重试 3 次）" >&2; exit 1; }

log "在远端基于现有镜像叠加新产物并滚动重启..."
ssh "${SSH_OPTS[@]}" "$SSH_HOST" sudo -n bash -s -- "$REMOTE_DIR" "$NEW_RELEASE" "$DEPLOY_BACKEND" "$DEPLOY_FRONTEND" <<'REMOTE_EOF'
set -Eeuo pipefail
REMOTE_DIR="$1"
NEW_RELEASE="$2"
DEPLOY_BACKEND="$3"
DEPLOY_FRONTEND="$4"

APP_ROOT="/opt/goodjobcrm"
SHARED_DIR="$APP_ROOT/shared"
ENV_FILE="$SHARED_DIR/deploy.env"
STATE_DIR="$SHARED_DIR/state"
RUNTIME_LINK="$APP_ROOT/ops/runtime"
COMPOSE_FILE="$RUNTIME_LINK/compose.yml"

cleanup() {
  rm -rf "$REMOTE_DIR" "${REMOTE_DIR}.tar.gz"
}
trap cleanup EXIT

[[ -f "$ENV_FILE" ]] || { echo "缺少 $ENV_FILE，请先执行一次完整安装" >&2; exit 1; }
[[ -f "$COMPOSE_FILE" ]] || { echo "缺少 $COMPOSE_FILE，请先执行一次完整安装" >&2; exit 1; }
[[ -f "$STATE_DIR/current-release" ]] || { echo "缺少 $STATE_DIR/current-release" >&2; exit 1; }

BASE_RELEASE="$(tr -d '\r\n' < "$STATE_DIR/current-release")"
[[ -n "$BASE_RELEASE" ]] || { echo "current-release 为空" >&2; exit 1; }

mkdir -p "$REMOTE_DIR"
tar -xzf "${REMOTE_DIR}.tar.gz" -C "$REMOTE_DIR"

set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a
export GOODJOB_SHARED_DIR="$SHARED_DIR"
export GOODJOB_RELEASE_ID="$NEW_RELEASE"

BACKEND_REPO="${GOODJOB_BACKEND_IMAGE:-goodjobcrm-backend}"
COMM_REPO="${GOODJOB_COMMUNICATION_IMAGE:-goodjobcrm-communication}"
GATEWAY_REPO="${GOODJOB_GATEWAY_IMAGE:-goodjobcrm-gateway}"

# communication 始终沿用现镜像标签（零拷贝、不重启）
docker tag "${COMM_REPO}:${BASE_RELEASE}" "${COMM_REPO}:${NEW_RELEASE}"

SERVICES=()
if [[ "$DEPLOY_BACKEND" == "true" ]]; then
  cat > "$REMOTE_DIR/Dockerfile.backend.quick" <<DOCKER
FROM ${BACKEND_REPO}:${BASE_RELEASE}
USER root
RUN rm -rf /app/backend/dist /app/backend/resources /app/agent-skills /app/agent-knowledge
COPY --chown=node:node backend/dist /app/backend/dist
COPY --chown=node:node backend/resources /app/backend/resources
COPY --chown=node:node agent-skills /app/agent-skills
COPY --chown=node:node agent-knowledge /app/agent-knowledge
USER node
DOCKER
  docker build -q -f "$REMOTE_DIR/Dockerfile.backend.quick" -t "${BACKEND_REPO}:${NEW_RELEASE}" "$REMOTE_DIR" >/dev/null
  SERVICES+=("backend")
else
  docker tag "${BACKEND_REPO}:${BASE_RELEASE}" "${BACKEND_REPO}:${NEW_RELEASE}"
fi

if [[ "$DEPLOY_FRONTEND" == "true" ]]; then
  cat > "$REMOTE_DIR/Dockerfile.gateway.quick" <<DOCKER
FROM ${GATEWAY_REPO}:${BASE_RELEASE}
RUN rm -rf /usr/share/nginx/html/assets
COPY frontend/dist /usr/share/nginx/html
DOCKER
  if [[ -f "$REMOTE_DIR/whatsapp-plugin/dist/index.html" ]]; then
    cat >> "$REMOTE_DIR/Dockerfile.gateway.quick" <<DOCKER
RUN rm -rf /usr/share/nginx/html/whatsapp-plugin
COPY whatsapp-plugin/dist /usr/share/nginx/html/whatsapp-plugin
DOCKER
  fi
  docker build -q -f "$REMOTE_DIR/Dockerfile.gateway.quick" -t "${GATEWAY_REPO}:${NEW_RELEASE}" "$REMOTE_DIR" >/dev/null
  SERVICES+=("gateway")
else
  docker tag "${GATEWAY_REPO}:${BASE_RELEASE}" "${GATEWAY_REPO}:${NEW_RELEASE}"
fi

# 只重建改动的服务，不动 mysql 与 communication
docker compose --project-name goodjobcrm --env-file "$ENV_FILE" -f "$COMPOSE_FILE" \
  up -d --no-build --no-deps "${SERVICES[@]}"

# 等待健康检查通过
HTTP_PORT="${GOODJOB_HTTP_PORT:-4188}"
OK=false
for _ in $(seq 1 30); do
  if curl --fail --silent --max-time 3 "http://127.0.0.1:${HTTP_PORT}/api/health" >/dev/null 2>&1; then
    OK=true
    break
  fi
  sleep 2
done
if [[ "$OK" != "true" ]]; then
  docker compose --project-name goodjobcrm --env-file "$ENV_FILE" -f "$COMPOSE_FILE" logs --tail 60 "${SERVICES[@]}" >&2 || true
  echo "健康检查失败（60 秒超时）" >&2
  exit 1
fi

# 更新发布状态（保持 rollback.sh 可用）
printf '%s\n' "$BASE_RELEASE" > "$STATE_DIR/previous-release"
printf '%s\n' "$NEW_RELEASE" > "$STATE_DIR/current-release"
chmod 0600 "$STATE_DIR/previous-release" "$STATE_DIR/current-release"

# 清理更早的 quick 镜像，只保留 current、previous 和最近的非 quick 正式版
for repo in "$BACKEND_REPO" "$COMM_REPO" "$GATEWAY_REPO"; do
  while IFS= read -r ref; do
    [[ -n "$ref" ]] || continue
    tag="${ref##*:}"
    if [[ "$tag" != "$NEW_RELEASE" && "$tag" != "$BASE_RELEASE" && "$tag" == *-q* ]]; then
      docker image rm "$ref" >/dev/null 2>&1 || true
    fi
  done < <(docker image ls "$repo" --format '{{.Repository}}:{{.Tag}}')
done

docker ps --filter name=goodjobcrm --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}'
REMOTE_EOF

ELAPSED="$(( $(date +%s) - START_TS ))"
log "快速发布完成！新版本：${NEW_RELEASE}，总耗时 ${ELAPSED} 秒。"
