# Cloudflare Containers need linux/amd64. This machine (Apple Silicon, Docker Desktop without amd64 emulation) can't
# RUN anything in an amd64 image, so the packages are installed on a native stage, from wheels for the target
# architecture, and only COPY'd into the final stage, which therefore never executes a command at build time.
#
# For Cloudflare (without --platform the image is the same but its index is labelled with this machine's platform):
#   docker build --platform linux/amd64 -t pipecat-box:amd64 .
# To run on this machine:
#   docker build --build-arg ARCH=arm64 -t pipecat-box:arm64 .
ARG ARCH=amd64

# rnnoise-go behind a C ABI (see rnnoise_go/bridge.go), cross-compiled natively for the target.
FROM --platform=$BUILDPLATFORM golang:1.26-bookworm AS rnnoise-go
ARG ARCH
ARG BUILDARCH
RUN set -eu; \
    case "$ARCH" in amd64) T=x86_64-linux-gnu ;; arm64) T=aarch64-linux-gnu ;; *) echo "unknown ARCH $ARCH"; exit 1 ;; esac; \
    if [ "$ARCH" != "$BUILDARCH" ]; then apt-get update; apt-get install -y --no-install-recommends "gcc-$(echo $T | tr _ -)" "libc6-dev-$ARCH-cross"; fi; \
    echo "$T-gcc" > /cc
WORKDIR /src
COPY rnnoise_go/go.mod rnnoise_go/go.sum ./
RUN go mod download
COPY rnnoise_go/bridge.go ./
RUN CGO_ENABLED=1 GOOS=linux GOARCH=$ARCH CC="$(cat /cc)" go build -trimpath -ldflags="-s -w" -buildmode=c-shared -o librnnoise_go.so .

FROM --platform=$BUILDPLATFORM python:3.12-slim AS deps
ARG ARCH
COPY requirements.txt .
# docopt is only published as source. It is pure Python, so a wheel built here works on any architecture.
RUN pip wheel --no-cache-dir --no-deps --wheel-dir /wheels $(grep ^docopt== requirements.txt)
# Pipecat requires numba for a resampler we don't use, so it is deleted after the install. onnxruntime stays: it runs
# Silero VAD and Smart Turn.
# pip doesn't work out compatible tags for a foreign --platform, so list them, up to the base image's glibc (2.41).
RUN set -eu; \
    case "$ARCH" in amd64) M=x86_64 ;; arm64) M=aarch64 ;; *) echo "unknown ARCH $ARCH"; exit 1 ;; esac; \
    PLATFORMS=""; \
    for v in 41 40 39 38 37 36 35 34 33 32 31 30 29 28 27 26 25 24 17; do PLATFORMS="$PLATFORMS --platform manylinux_2_${v}_$M"; done; \
    pip install --no-cache-dir --target /deps --find-links /wheels \
        $PLATFORMS --platform manylinux2014_$M \
        --implementation cp --python-version 3.12 --only-binary=:all: \
        -r requirements.txt; \
    rm -rf /deps/llvmlite* /deps/numba* /deps/bin; \
    python -c "import compileall, sys; sys.exit(not compileall.compile_dir('/deps', quiet=1))"

FROM --platform=linux/$ARCH python:3.12-slim
WORKDIR /app
ENV PYTHONUNBUFFERED=1
COPY --from=deps /deps /usr/local/lib/python3.12/site-packages
COPY server.py pipeline.py serializer.py noise_suppression.py rnnoise_native.py recording.py turns.py ./
COPY --from=rnnoise-go /src/librnnoise_go.so ./rnnoise_go/
EXPOSE 8080
CMD ["python", "server.py"]
