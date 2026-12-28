FROM --platform=$BUILDPLATFORM node:24-alpine AS web
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

FROM --platform=$BUILDPLATFORM golang:1.27-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
COPY internal ./internal
COPY web/embed.go ./web/embed.go
COPY --from=web /src/web/dist ./web/dist
ARG TARGETOS TARGETARCH
ARG VERSION=dev
ARG RAILWAY_GIT_COMMIT_SHA
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath \
    -ldflags "-s -w -X main.version=${RAILWAY_GIT_COMMIT_SHA:-$VERSION}" -o /out/failsafe ./cmd/failsafe

FROM gcr.io/distroless/static-debian13:nonroot
LABEL org.opencontainers.image.source="https://github.com/jerolan/failsafe"
LABEL org.opencontainers.image.licenses="MIT"
COPY --from=build /out/failsafe /failsafe
COPY internal/identity/common-passwords.LICENSE /licenses/common-passwords.LICENSE
COPY --from=web /src/web/node_modules/qrcode.react/LICENSE /licenses/qrcode.react.LICENSE
EXPOSE 8000
HEALTHCHECK --interval=10s --timeout=5s --start-period=60s --start-interval=1s CMD ["/failsafe", "healthcheck"]
ENTRYPOINT ["/failsafe"]
