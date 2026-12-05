# Imagem de produção do backend (rotas de API do Expo Router servidas pelo
# server.js/Express). Montada no GitHub Actions (.github/workflows/imagem.yml)
# e publicada no ghcr.io — o EasyPanel só baixa a imagem pronta, porque o
# Swarm dele não enxerga imagens montadas localmente na VPS (containerd).
#
# Nenhuma variável é necessária na montagem: as rotas de API leem
# process.env em tempo de execução (DATABASE_URL, CRON_SECRET, etc. vêm do
# Ambiente do EasyPanel quando o contêiner sobe). As EXPO_PUBLIC_* só
# existem no app do celular, que é montado pelo EAS, não aqui.

FROM node:22-bookworm-slim AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
# O client do Prisma é gerado (não versionado); `generate` só lê o schema.
RUN npx prisma generate \
 && npm run build:server \
 && npm prune --omit=dev

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production

COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/server.js ./

USER node
EXPOSE 3000
CMD ["node", "server.js"]
