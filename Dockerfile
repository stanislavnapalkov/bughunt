FROM mcr.microsoft.com/playwright:v1.63.0-noble

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY --chown=pwuser:pwuser server ./server
COPY --chown=pwuser:pwuser dist ./dist
COPY --chown=pwuser:pwuser README.md .env.example ./

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

USER pwuser
EXPOSE 3000
CMD ["node", "server/index.mjs"]
