target "runtime" {
  context = "packages/patchright-kit/runtime"
  dockerfile = "Dockerfile"
  annotations = ["org.opencontainers.image.description=Shared Patchright Google Chrome + Xvfb + optional noVNC + Intel iGPU VA-API runtime"]
  tags = ["ghcr.io/rdartus/patchright-gpu-runtime:latest"]
  platforms = ["linux/amd64"]
  output = ["type=registry"]
}

target "runtime-local" {
  inherits = ["runtime"]
  tags = ["patchright-gpu-runtime:local"]
  output = ["type=docker"]
}

target "default" {
  context = "."
  dockerfile = "Dockerfile"
  annotations = ["org.opencontainers.image.description=Resilient store automation with Patchright, iGPU, and Agent-Ready observability"]
  args = {
    RUNTIME_IMAGE = "ghcr.io/rdartus/patchright-gpu-runtime:latest"
  }
  tags = ["ghcr.io/rdartus/store-relay:latest"]
  platforms = ["linux/amd64"]
  output = ["type=registry"]
}

target "local" {
  inherits = ["default"]
  args = {
    RUNTIME_IMAGE = "patchright-gpu-runtime:local"
  }
  tags = ["store-relay:local"]
  output = ["type=docker"]
}
