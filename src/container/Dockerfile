FROM node:24-trixie-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl git python3 ca-certificates procps tini \
 && rm -rf /var/lib/apt/lists/*
COPY --from=docker.io/cloudflare/sandbox:1.0.3 /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["sleep", "infinity"]
