# Shared runtime image for Patchright headful automation with iGPU VA-API and optional noVNC.
# Intentionally excludes app-specific tools (e.g. pandoc).
FROM mcr.microsoft.com/playwright:v1.61.1-noble
WORKDIR /app

ARG PATCHRIGHT_VERSION=1.61.1

ENV NODE_ENV=production
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ENV PLAYWRIGHT_HEADFUL=1
ENV APP_ENTRY=dist/index.js
ENV XVFB_SCREEN=1920x1080x24
ENV WINDOW_MANAGER_ENABLED=1
ENV LANG=fr_FR.UTF-8
ENV REMOTE_UI_ENABLED=0
ENV REMOTE_UI_PORT=6080
ENV REMOTE_UI_VNC_PORT=5900

EXPOSE 6080

# Install real Google Chrome matching the Patchright release
RUN npx --yes patchright@${PATCHRIGHT_VERSION} install chrome --with-deps

# Xvfb + openbox WM + locales/fonts + noVNC/x11vnc remote UI (optional) + AMD/Intel GPU Mesa/EGL/Vulkan/VA-API drivers (no pandoc)
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
    xvfb \
    openbox \
    locales \
    fontconfig \
    fonts-noto-color-emoji \
    fonts-noto-core \
    fonts-liberation \
    fonts-dejavu-core \
    x11vnc \
    novnc \
    websockify \
    vainfo \
    libegl1 \
    libgl1-mesa-dri \
    libgbm1 \
    libgles2 \
    libvulkan1 \
    mesa-vulkan-drivers \
    mesa-utils \
    libva-drm2 \
    libva2 \
    mesa-va-drivers \
    intel-media-va-driver \
    && sed -i '/fr_FR.UTF-8/s/^# //g; /en_US.UTF-8/s/^# //g' /etc/locale.gen \
    && locale-gen \
    && fc-cache -f \
    && rm -rf /var/lib/apt/lists/*

COPY entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
