# syntax=docker/dockerfile:1
FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /usr/src/app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY bookpc.js ./
COPY vendor/*.js ./vendor/
COPY views/ ./views/
COPY public/ ./public/

EXPOSE 81
CMD ["node", "bookpc.js"]
