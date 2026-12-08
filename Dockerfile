# 집톡 MCP 서버. 의존 패키지가 없어 설치 단계가 없다.
FROM node:24-alpine
WORKDIR /app
COPY package.json server.js ./
COPY api ./api
USER node
EXPOSE 8000
CMD ["node", "server.js"]
