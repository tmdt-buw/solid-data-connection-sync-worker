# syntax=docker/dockerfile:1
FROM node:22-alpine

WORKDIR /app

RUN apk add --no-cache python3 make g++ tzdata

COPY package.json package-lock.json* ./
RUN npm ci

COPY . .

ENV NODE_ENV=production
ENV PORT=8080
EXPOSE 8080

CMD ["npm", "start"]
