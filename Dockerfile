# The app as one container image, for any host that runs containers.
# It serves over plain HTTP on port 3000: put it behind HTTPS (deploy/compose.yaml
# does that with Caddy) and set COOKIE_SECURE=1. See "Putting it on a host" in README.md.

FROM public.ecr.aws/docker/library/node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# Behind a network that inspects TLS, give its CA certificate as a build secret
# (docker build --secret id=extra_ca,src=ca.crt .). It is used for npm only and
# is not kept in the image.
RUN --mount=type=secret,id=extra_ca,required=false \
    if [ -f /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    npm ci --omit=dev && npm cache clean --force

FROM public.ecr.aws/docker/library/node:22-bookworm-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json tsconfig.json ./
COPY src ./src
COPY db ./db
COPY verticals ./verticals
COPY tenants ./tenants
COPY deploy/nightly-backup.sh deploy/restore-drill.sh ./deploy/
# Backups are written here by the backup service; the app itself writes nothing to disk.
RUN mkdir /backups && chown node:node /backups
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "--import", "tsx", "src/main.ts"]
