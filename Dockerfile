FROM node:20-bookworm-slim

# Install Chromium and system libraries for Puppeteer + PDF rendering
RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    ca-certificates \
    fonts-liberation \
    fonts-dejavu-core \
    fonts-noto-color-emoji \
    libnss3 \
    libatk1.0-0 \
    libatk-bridge2.0-0 \
    libcups2 \
    libdrm2 \
    libxkbcommon0 \
    libxcomposite1 \
    libxdamage1 \
    libxfixes3 \
    libxrandr2 \
    libgbm1 \
    libasound2 \
    && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    PORT=3001 \
    HOST=0.0.0.0 \
    DATA_DIR=/data \
    USE_BUNDLED_WA_SNAPSHOT=0

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY server.cjs ./

RUN mkdir -p /data
VOLUME ["/data"]

EXPOSE 3001

CMD ["node", "server.cjs"]
