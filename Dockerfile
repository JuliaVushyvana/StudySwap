# Один образ StudySwap для Render: Express віддає і API, і статичний фронтенд з одного домену.
# Збирається з кореня репозиторію. Для локального запуску з окремими web/api — docker-compose.yml.

# ---------- Етап 1: залежності бекенду ----------
# Python, make і g++ потрібні для компіляції better-sqlite3
FROM node:22-bookworm-slim AS deps

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY backend/package*.json ./
RUN npm ci --omit=dev

# ---------- Етап 2: робочий образ ----------
FROM node:22-bookworm-slim

WORKDIR /app

# PORT Render задає сам; STATIC_DIR вмикає віддачу фронтенду в backend/app.js
# DB_FILE і FILES_DIR — у /app/data: на Render сюди монтується Persistent Disk (якщо є)
ENV PORT=3000 \
    STATIC_DIR=/app/public \
    DB_FILE=/app/data/studyswap.db \
    FILES_DIR=/app/data/files

COPY --from=deps /app/node_modules ./node_modules
COPY backend/ ./
COPY frontend/*.html frontend/*.js frontend/*.css ./public/
COPY frontend/lib ./public/lib
COPY frontend/img ./public/img
RUN rm -f ./public/eslint.config.js && mkdir -p /app/data

EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://localhost:' + process.env.PORT + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.js"]
