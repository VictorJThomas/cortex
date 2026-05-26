FROM node:20-slim

# git is required by simple-git for cloning
RUN apt-get update && apt-get install -y git && rm -rf /var/lib/apt/lists/*

RUN npm install -g pnpm@10.7.0

WORKDIR /app

# Copy workspace manifest files first for layer caching
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY packages/db/package.json ./packages/db/
COPY packages/queue/package.json ./packages/queue/
COPY apps/worker/package.json ./apps/worker/

RUN pnpm install --frozen-lockfile

# Copy source
COPY packages/db ./packages/db
COPY packages/queue ./packages/queue
COPY apps/worker ./apps/worker

RUN pnpm --filter @cortex/db build
RUN pnpm --filter @cortex/worker build

CMD ["pnpm", "--filter", "@cortex/worker", "start"]
