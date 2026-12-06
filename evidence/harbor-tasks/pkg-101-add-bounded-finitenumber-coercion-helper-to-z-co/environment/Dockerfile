FROM node:22-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates jq && rm -rf /var/lib/apt/lists/*
RUN corepack enable && corepack prepare pnpm@10.12.1 --activate

WORKDIR /app
RUN git clone https://github.com/colinhacks/zod.git /app && git checkout ca3c8629c0c2715571f70b44c2433cad3db7fe4e
RUN pnpm install --frozen-lockfile --ignore-scripts && pnpm build

ENV CI=true
