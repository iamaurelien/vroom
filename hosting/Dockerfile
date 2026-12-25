# Hosted version: the Vroom image plus Python, so one container can run every customer's
# dashboard and ingestor as separate users. Build from the repository root.
ARG VROOM_IMAGE=ghcr.io/iamaurelien/vroom:latest
FROM ${VROOM_IMAGE}
USER root
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 python3-venv \
  && rm -rf /var/lib/apt/lists/*
COPY telemetry/ingestor/requirements.txt telemetry/ingestor/ingestor.py /app/ingestor/
# Customers look places up in the file instead of each loading it in memory.
RUN python3 -c "import sqlite3; c = sqlite3.connect('/app/gazetteer/cities500.sqlite'); c.execute('CREATE INDEX p_lat ON p (lat, lon)'); c.commit()"
RUN python3 -m venv /opt/venv \
  && /opt/venv/bin/pip install --no-cache-dir -r /app/ingestor/requirements.txt \
  && chmod -R a+rX /app /opt/venv
ENV PATH=/opt/venv/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
CMD ["node", "dist/server/cloud/main.js"]
