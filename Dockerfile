FROM node:20
RUN apt-get update && apt-get install -y python3 python3-pip ffmpeg curl && pip3 install --break-system-packages -U yt-dlp && yt-dlp --version
WORKDIR /app
COPY backend/package*.json ./
RUN npm install
COPY backend/ ./
COPY frontend/index.html ./public/index.html
RUN mkdir -p data/files && ls -lh public/
CMD ["node", "server.js"]
