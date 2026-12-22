FROM node:24-bookworm-slim
WORKDIR /app
ENV HOST=0.0.0.0 PORT=8787
COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node public ./public
RUN mkdir -p /app/data && chown -R node:node /app/data && chmod 700 /app/data
USER node
EXPOSE 8787
CMD ["node", "src/main.mjs"]
