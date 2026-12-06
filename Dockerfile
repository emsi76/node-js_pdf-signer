FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev && npm cache clean --force
COPY server.js .
# signatures/ muss für den unprivilegierten Benutzer beschreibbar sein
RUN mkdir -p /app/signatures && chown -R node:node /app
USER node
EXPOSE 3000
CMD ["node", "server.js"]
