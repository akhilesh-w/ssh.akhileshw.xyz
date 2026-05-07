FROM node:22-alpine

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev

COPY . .

ENV SSH_HOST=0.0.0.0
ENV SSH_PORT=2222
EXPOSE 2222

CMD ["npm", "start"]
