FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

# .dockerignore keeps the host's node_modules and .data/host_rsa out of the image.
COPY . .

# The SSH host key lives on a volume so it survives redeploys and is never baked
# into the image. It is generated on first start if missing.
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]

ENV SSH_HOST=0.0.0.0
ENV SSH_PORT=2222
ENV HOST_KEY_PATH=/data/host_rsa
EXPOSE 2222

USER node

# Run node directly so SIGTERM reaches the server for a graceful shutdown.
CMD ["node", "src/server.js"]
