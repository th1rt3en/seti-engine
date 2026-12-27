# The AI lobby service (stateless; docs/deploy-ai.md). Build from the repository root, after `python -m seti_ai.lobby_export` has filled services/ai/serve_models:
#   docker build -f services/ai/Dockerfile -t seti-ai .
FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
COPY services/engine/pyproject.toml services/engine/README.md* ./engine/
COPY services/engine/src ./engine/src
COPY services/ai/pyproject.toml services/ai/requirements.txt ./ai/
COPY services/ai/src ./ai/src
# The versions of uv.lock, checked by their hashes (tools/deploy/export_requirements.py), and the CPU build of the same torch
RUN pip install --no-cache-dir --require-hashes -r ai/requirements.txt \
 && pip install --no-cache-dir --no-deps "torch==2.14.1+cpu" --index-url https://download.pytorch.org/whl/cpu \
 && pip install --no-cache-dir --no-deps ./engine ./ai \
 && useradd --system --no-create-home app
COPY services/ai/serve_models /models
USER app
ENV PORT=8080 SETI_MODELS=/models
# One process: the network is loaded once and the search uses the cores of the instance.
CMD ["sh", "-c", "uvicorn seti_ai.lobby_server:app --host 0.0.0.0 --port ${PORT}"]
