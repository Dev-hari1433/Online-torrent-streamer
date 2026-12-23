# One image for the whole app: the API server also hosts the web client, so a
# single (free) instance is enough and the browser never makes CORS requests.
FROM node:22-alpine AS client
WORKDIR /app/client
COPY client/package*.json ./
RUN npm ci --ignore-scripts
COPY client/ ./
ARG NEXT_PUBLIC_SUPABASE_URL=
ARG NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=
# An empty API URL means "same origin as the page".
ENV NEXT_OUTPUT=export NEXT_PUBLIC_API_URL= NEXT_PUBLIC_WS_URL= NEXT_TELEMETRY_DISABLED=1
RUN npm run build

FROM node:22-alpine AS server
WORKDIR /app/server
COPY server/package*.json ./
COPY server/stubs ./stubs
RUN npm ci --ignore-scripts
COPY server/ ./
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:22-alpine
RUN apk add --no-cache ffmpeg
WORKDIR /app/server
COPY --from=server /app/server/package.json ./
COPY --from=server /app/server/node_modules ./node_modules
COPY --from=server /app/server/stubs ./stubs
COPY --from=server /app/server/dist ./dist
COPY --from=client /app/client/out ./public
ENV NODE_ENV=production \
    STATIC_DIR=/app/server/public \
    CACHE_DIR=/tmp/lumora-cache \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    FFPROBE_PATH=/usr/bin/ffprobe
EXPOSE 10000
CMD ["node", "--max-old-space-size=256", "dist/index.js"]
