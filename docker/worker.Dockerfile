# Import worker: MusicXML/MIDI/ABC/MuseScore (music21, MuseScore 3), PDF/images (Audiveris),
# audio (Basic Pitch on ONNX, ffmpeg). Idle it is one small Python loop; tools only run per job.

FROM ubuntu:24.04
ARG TARGETARCH
ARG AUDIVERIS_VERSION=5.11.0
ENV DEBIAN_FRONTEND=noninteractive PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 \
    PIANO_DATA_DIR=/data PIANO_STARTER_DIR=/srv/starter \
    QT_QPA_PLATFORM=offscreen XDG_RUNTIME_DIR=/tmp \
    TESSDATA_PREFIX=/usr/share/tesseract-ocr/5/tessdata \
    JAVA_TOOL_OPTIONS=-Djava.awt.headless=true \
    PATH=/opt/venv/bin:$PATH

RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 python3-venv ca-certificates curl ffmpeg musescore3 \
      tesseract-ocr tesseract-ocr-eng tesseract-ocr-deu fonts-dejavu-core libgtk-3-0t64 \
    && rm -rf /var/lib/apt/lists/*

# Audiveris (AGPL-3.0) is published as an x86-64 package only. On other architectures PDF/photo import
# is unavailable (the worker reports a clear error), everything else works.
RUN if [ "$TARGETARCH" = "amd64" ] || [ -z "$TARGETARCH" -a "$(uname -m)" = "x86_64" ]; then \
      curl -fsSL -o /tmp/audiveris.deb \
        "https://github.com/Audiveris/audiveris/releases/download/${AUDIVERIS_VERSION}/Audiveris-${AUDIVERIS_VERSION}-ubuntu24.04-x86_64.deb" \
      && mkdir -p /usr/share/applications /usr/share/desktop-directories /usr/share/icons/hicolor \
      && apt-get update && apt-get install -y --no-install-recommends xdg-utils /tmp/audiveris.deb \
      && rm -rf /var/lib/apt/lists/* /tmp/audiveris.deb \
      && bin="$(find /opt -maxdepth 4 -type f -iname audiveris -perm -u+x | head -n1)" \
      && test -n "$bin" && ln -s "$bin" /usr/local/bin/audiveris; \
    else echo "Skipping Audiveris on $TARGETARCH"; fi

RUN python3 -m venv /opt/venv
WORKDIR /srv/server
COPY server/requirements.txt server/requirements-worker.txt server/requirements-transcribe.txt ./
RUN pip install --no-cache-dir -r requirements.txt -r requirements-worker.txt -r requirements-transcribe.txt \
    && pip install --no-cache-dir --no-deps basic-pitch==0.4.0 \
    && python -c "import basic_pitch, onnxruntime, pretty_midi, music21; print('python deps ok')"
COPY server/app ./app
COPY server/worker ./worker
COPY starter/dist /srv/starter

RUN useradd --system --uid 10001 --home /data piano && mkdir -p /data && chown piano /data
USER piano
CMD ["python", "-m", "worker.run"]
