# Pinned here rather than via BUILD_FROM: newer Supervisors pass their own Alpine base image,
# but this add-on needs Debian (glibc) for the Claude Code binary and uv-managed Python.
FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    UV_TOOL_DIR=/opt/uv-tools \
    UV_TOOL_BIN_DIR=/usr/local/bin \
    UV_PYTHON_INSTALL_DIR=/opt/uv-python

# Tools Claude uses on the box: git (checkpoints), curl/jq (Supervisor API), ripgrep (search).
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       ca-certificates curl git jq ripgrep procps less tini \
    && rm -rf /var/lib/apt/lists/*

# ha-mcp needs Python 3.13; uv fetches a managed interpreter so we don't depend on Debian's.
ARG HA_MCP_VERSION=9.2.0
COPY --from=ghcr.io/astral-sh/uv:latest /uv /uvx /usr/local/bin/
RUN uv tool install --python 3.13 "ha-mcp==${HA_MCP_VERSION}" \
    && command -v ha-mcp

WORKDIR /app
COPY app/package.json app/package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev
COPY app/ ./
COPY run.sh /run.sh
RUN chmod +x /run.sh

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/run.sh"]
