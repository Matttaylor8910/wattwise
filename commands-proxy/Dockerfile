# Signs vehicle commands with Tesla's own Go module. See main.go and
# docs/ARCHITECTURE.md ("Vehicle commands").
FROM golang:1.23-bookworm AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
RUN go vet ./... && go test ./...
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/wattwise-commands .

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/wattwise-commands /wattwise-commands
ENTRYPOINT ["/wattwise-commands"]
