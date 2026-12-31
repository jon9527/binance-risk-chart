FROM python:3.12-alpine

WORKDIR /app

# Zero external dependencies — pure Python 3 stdlib + static frontend
COPY server.py index.html styles.css binance.js indicators.js sim-math.js app.js /app/

RUN mkdir -p /data/cache && chmod +x /app/server.py

ENV DATA_DIR=/data
ENV PYTHONUNBUFFERED=1

EXPOSE 3100

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3100/api/health || exit 1

CMD ["python3", "/app/server.py", "--host", "0.0.0.0", "--port", "3100"]
