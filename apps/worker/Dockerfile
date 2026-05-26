FROM node:20-slim

# git is required by simple-git for cloning repos
RUN apt-get update && apt-get install -y git && rm -rf /var/lib/apt/lists/*

RUN npm install -g pnpm@10.7.0

WORKDIR /app

# Copy the whole workspace. The lockfile references every workspace package,
# so a partial copy would fail --frozen-lockfile. node_modules is excluded
# via .dockerignore.
COPY . .

RUN pnpm install --frozen-lockfile

# No build step: worker runs via tsx, which executes the TypeScript directly
# (including the @cortex/db and @cortex/queue workspace deps whose entrypoints
# are .ts files). node dist/index.js would crash on those TS imports.
CMD ["pnpm", "--filter", "@cortex/worker", "start"]
