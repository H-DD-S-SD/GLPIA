# syntax=docker/dockerfile:1
FROM node:22-alpine AS builder
WORKDIR /app

# Support optionnel d'une CA interne (ex. Forgejo privé hébergeant @pablo/glpi-api)
ARG FORGEJO_CA_CERT=""
RUN if [ -n "$FORGEJO_CA_CERT" ]; then \
      printf "%s\n" "$FORGEJO_CA_CERT" > /usr/local/share/ca-certificates/forgejo.crt && \
      update-ca-certificates; \
    fi
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt

COPY package.json package-lock.json .npmrc ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    MCP_TRANSPORT=httpStream \
    MCP_HTTP_HOST=0.0.0.0 \
    MCP_HTTP_PORT=8443 \
    MCP_HTTP_ENDPOINT=/mcp \
    GLPI_DATA_DIR=/app/data

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
RUN mkdir -p /app/data && chown -R node:node /app

USER node
EXPOSE 8443
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.MCP_HTTP_PORT||8443)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/index.js"]
