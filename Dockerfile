# Synapse online service: docker build -t synapse . && docker run -p 8787:8787 -v synapse-data:/data synapse
FROM node:24-slim

WORKDIR /app
COPY package.json README.md LICENSE ./
COPY src ./src
COPY web ./web

ENV NODE_ENV=production \
    SYNAPSE_HOME=/data \
    BRAIN_DATA_DIR=/data \
    PORT=8787 \
    HOST=0.0.0.0

RUN mkdir -p /data && chown node:node /data
VOLUME /data
USER node
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/cli.js", "cloud"]
