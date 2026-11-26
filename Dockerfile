FROM node:22-slim

ENV NODE_ENV=production
WORKDIR /app

# Install dependencies first so this layer is cached until package files change.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY public ./public

# Run as the unprivileged user that ships with the node image.
USER node

# Hosts set PORT. The app listens on it (default 3000).
EXPOSE 3000

# Uses the public /healthz endpoint, which also checks the database connection.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
