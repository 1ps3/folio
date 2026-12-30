FROM node:24-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY index.html tsconfig.json vite.config.ts ./
COPY public ./public
COPY src ./src
COPY sw ./sw
RUN npm run build

FROM node:24-alpine AS runtime
LABEL org.opencontainers.image.title="folio" \
      org.opencontainers.image.description="Self-hosted editorial book library, virtual home bookshelf mirror, multi-directory EPUB discovery portal, Book Clubs hub, and Send-to-Kindle PWA" \
      org.opencontainers.image.source="https://github.com/1ps3/folio" \
      org.opencontainers.image.licenses="MIT"
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV HOST=0.0.0.0
ENV DATA_DIR=/data
ENV WATCH_DIR=/watch
ENV FOLIO_MODE=all
ENV FOLIO_CLUBS_ENABLED=true
RUN apk add --no-cache su-exec
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist ./dist
COPY server ./server
COPY src/lib/roomValidator.mjs ./src/lib/
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh && mkdir -p /data /watch /cwa-ingest
EXPOSE 3000
# /api/health needs no sign-in and works in both FOLIO_MODE=all (even with FOLIO_PASSWORD) and FOLIO_MODE=clubs.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "server/index.mjs"]
