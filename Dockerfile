# Use official Node.js image
FROM node:24-alpine

# Set working directory
WORKDIR /app

# Copy package.json and install dependencies
COPY package*.json tsconfigprod.json ./

# npm 11: npm 12 blocks dependency install scripts by default, and
# ffmpeg-static's script is what downloads the ffmpeg binary voice needs
RUN npm install -g npm@11

# Install git (needed by AppStore module manager)
RUN apk add --no-cache git

# Create dist (empty in the image: start.sh fills it from /app/dist-base)
RUN mkdir -p /app/dist

# Change ownership BEFORE npm install (only 3 files at this point - FAST!)
RUN chown -R node:node /app

# Switch to node user
USER node

# Install dependencies as node user (creates node_modules owned by node)
RUN npm ci

# Copy source files with correct ownership (avoids slow chown later)
COPY --chown=node:node src/ /app/src/

# Build the web panel's scripts into /app/webui-built (a failed build fails the image build)
COPY --chown=node:node scripts/buildFrontend.cjs /app/scripts/buildFrontend.cjs
RUN node /app/scripts/buildFrontend.cjs

# Select updater module at build time based on BUILD_MODE
# - undefined/empty (default): updater_local (git-based, for self-hosted)
# - managed: updater_managed (API-based, for Bot Manager)
ARG BUILD_MODE
# Persist to runtime so getDeploymentMode() sees the mode this image was built with
ENV BUILD_MODE=${BUILD_MODE}

COPY --chown=node:node updaters/ /tmp/updaters/
RUN mkdir -p /app/src/updater && \
    if [ "$BUILD_MODE" = "managed" ]; then \
      echo "Build mode: managed - using Bot Manager API updater"; \
      cp -r /tmp/updaters/updater_managed/* /app/src/updater/; \
    else \
      echo "Build mode: local - using git updater"; \
      cp -r /tmp/updaters/updater_local/* /app/src/updater/; \
    fi && \
    rm -rf /tmp/updaters

# Compile into /app/dist-base, tsc's incremental record included (a type error fails the image build).
# The compile writes to /app/dist: the record names its outputs relative to itself, and start.sh copies it back there.
RUN set -e; \
    cp /app/tsconfigprod.json /app/tsconfig.json; \
    mkdir -p /app/build; \
    cp -a /app/src/. /app/build/; \
    cd /app; \
    /app/node_modules/.bin/tsc -p /app/tsconfig.json; \
    test -s /app/dist/index.js; \
    cd /app/build; \
    find . -type f \( -name "*.js" -o -name "*.json" -o -name "*.css" -o -name "*.html" -o -name "*.jsx" \) | while read -r f; do \
      mkdir -p "/app/dist/$(dirname "$f")"; \
      cp "$f" "/app/dist/$f"; \
    done; \
    cd /app; \
    cp -a /app/dist /app/dist-base; \
    rm -rf /app/build /app/dist; \
    mkdir /app/dist

# Copy safety check + rollback scripts for crash loop prevention.
# safety-check.js require()s rollback.js from the same dir during auto-recovery,
# so both must ship in the image.
COPY --chown=node:node safety-check.js /app/safety-check.js
COPY --chown=node:node rollback.js /app/rollback.js

# The crash guard's file (update-safety.json) is in the container: a new container starts with no crash history
ENV SMDB_GUARD_DIR=/app

# Bake the seed for /app/custom (copied to /app/custom by start.sh on first boot)
COPY --chown=node:node custom-seed/ /app/custom-seed/

# Build metadata: bot manager writes .build-meta.json into the build context
# right before "docker build" runs. Contents: { commit, branch, builtAt }.
COPY --chown=node:node .build-meta.json /app/.build-meta.json

ARG BUILD_DATE=unknown
RUN set -e; \
    FINAL_DATE="$BUILD_DATE"; \
    if [ "$FINAL_DATE" = "unknown" ]; then FINAL_DATE=$(date -u +%Y-%m-%dT%H:%M:%SZ); fi; \
    export FINAL_DATE; \
    node -e "const fs=require('fs');const pkg=require('/app/package.json');const meta=JSON.parse(fs.readFileSync('/app/.build-meta.json','utf8'));const commit=meta.commit||null;const commitShort=commit?commit.slice(0,7):null;const branch=meta.branch||null;const buildDate=process.env.FINAL_DATE;const buildId=commit||buildDate;fs.writeFileSync('/app/image-version.json',JSON.stringify({version:pkg.version,commit,commitShort,branch,buildId,buildDate},null,2));"

RUN set -e; \
    mkdir -p /app/dist-base/webui/public; \
    node -e "const fs=require('fs');const v=JSON.parse(fs.readFileSync('/app/image-version.json','utf8'));fs.writeFileSync('/app/dist-base/webui/public/build-info.js','window.BOT_BUILD = '+JSON.stringify(v)+';\n');"

# Copy start script and give execution permissions
COPY --chown=node:node start.sh /app/start.sh
RUN chmod +x /app/start.sh

# Default command: run the start script
CMD ["/app/start.sh"]
