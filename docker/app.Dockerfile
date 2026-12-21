# Web app + API. Small: FastAPI, uvicorn, sqlite. No conversion tools here.

FROM node:22-bookworm-slim AS web
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

FROM python:3.12-slim-bookworm
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 \
    PIANO_DATA_DIR=/data PIANO_STATIC_DIR=/srv/web PIANO_STARTER_DIR=/srv/starter
WORKDIR /srv/server
COPY server/requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY server/app ./app
COPY starter/dist /srv/starter
COPY --from=web /src/web/dist /srv/web
RUN useradd --system --uid 10001 --home /data piano && mkdir -p /data && chown piano /data
USER piano
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/api/health').status==200 else 1)"
# One process, two threads' worth of requests is plenty for a personal server.
CMD ["uvicorn", "--factory", "app.main:create_app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1", \
     "--proxy-headers", "--forwarded-allow-ips", "*", "--no-server-header"]
