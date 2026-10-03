FROM mcr.microsoft.com/playwright:v1.63.0-noble
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY *.mjs ./
RUN mkdir -p /data && chown pwuser:pwuser /data
USER pwuser
ENV DATA_DIR=/data
EXPOSE 8080
CMD ["sh", "-c", "node preflight.mjs && exec node server.mjs"]
