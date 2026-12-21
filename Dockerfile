FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400

WORKDIR /app
COPY package.json ./
COPY scripts/*.mjs scripts/

ENV COPILOT_PROXY_HOST=0.0.0.0 \
    COPILOT_PROXY_PORT=18080

EXPOSE 18080

CMD ["node", "scripts/proxy.mjs"]
