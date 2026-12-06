FROM node:22-alpine

WORKDIR /app

COPY package.json ./
COPY src ./src
COPY public ./public
COPY wiki-seed ./wiki-seed
COPY scripts ./scripts

ENV NODE_ENV=production
ENV PORT=3400
EXPOSE 3400

CMD ["node", "src/server.mjs"]
