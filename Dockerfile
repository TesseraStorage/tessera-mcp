# Glama (and any container host) build for the tessera-mcp stdio server.
# Answers initialize + tools/list with no secrets — every tool shells out to
# the tessera CLI, which is installed here so tool calls work too.
FROM node:26-slim

WORKDIR /app

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/* \
 && curl -fsSL https://tessera.storage/install.sh \
      | TESSERA_NO_MODIFY_PATH=1 TESSERA_INSTALL_DIR=/usr/local/bin sh

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY bin ./bin
COPY lib ./lib

CMD ["node", "bin/tessera-mcp.js"]
