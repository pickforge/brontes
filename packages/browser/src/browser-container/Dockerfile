# Chromium for container-isolated browser sessions (#621). The host owns the
# display and the viewer; this image runs Chromium and its native messaging host.
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    nodejs \
    chromium \
    fonts-dejavu-core \
    fonts-liberation \
    fonts-noto-cjk \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --create-home --uid 1000 --shell /usr/sbin/nologin lab \
  && mkdir -p /data/profile \
  && chown lab:lab /data/profile

COPY --chmod=0755 pickforge-chrome /usr/local/bin/pickforge-chrome

USER lab
ENV HOME=/home/lab
ENV DISPLAY=:0
ENTRYPOINT ["/usr/local/bin/pickforge-chrome"]
