// Command wattwise-commands signs vehicle commands with the application's
// virtual key and passes them to Tesla's Fleet API.
//
// It is a thin wrapper around Tesla's own proxy package
// (github.com/teslamotors/vehicle-command/pkg/proxy), which implements the
// Vehicle Command Protocol. Tesla's stock tesla-http-proxy binary insists on
// terminating TLS itself; on Cloud Run the platform does that, so this
// program mounts the same handler on a plain HTTP listener, as the comment in
// Tesla's main.go recommends.
//
// What the wrapper adds:
//   - A gate. Only POST /api/1/vehicles/{vin}/command/{name} is served, and
//     only for the command names in `allowed`. The stock proxy forwards every
//     other path to Tesla and will sign any command, including unlock; this
//     one refuses them even if its caller asks.
//   - A count of the requests each command made to Tesla, returned in the
//     X-Tesla-Requests header, so the caller can meter what Tesla will bill
//     (a command is one signed request, plus up to two handshakes when the
//     session with the car is new).
//
// The service is private: Cloud Run IAM admits only the Cloud Functions
// service account. The caller's Google ID token travels in
// X-Serverless-Authorization, which leaves Authorization free for the Tesla
// OAuth token the proxy needs.
//
// Nothing here logs a VIN, a token or a request body. Tesla's package logs
// nothing at its default level.
package main

import (
	"context"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/teslamotors/vehicle-command/pkg/protocol"
	"github.com/teslamotors/vehicle-command/pkg/proxy"
)

// allowed is the second copy of the allowlist in functions/src/commands/allowlist.ts
// (the Tesla endpoint names). A command must be in both to reach a car.
// Never add door_unlock, remote_start_drive, actuate_trunk or the tonneau commands.
var allowed = map[string]bool{
	"auto_conditioning_start":              true,
	"auto_conditioning_stop":               true,
	"set_temps":                            true,
	"set_preconditioning_max":              true,
	"remote_seat_heater_request":           true,
	"remote_steering_wheel_heater_request": true,
	"charge_start":                         true,
	"charge_stop":                          true,
	"set_charge_limit":                     true,
	"set_charging_amps":                    true,
	"charge_port_door_open":                true,
	"charge_port_door_close":               true,
	"door_lock":                            true,
	"flash_lights":                         true,
	"honk_horn":                            true,
	"window_control":                       true,
	"set_sentry_mode":                      true,
}

const (
	vinLength       = 17
	maxBodyBytes    = 512
	requestsHeader  = "X-Tesla-Requests"
	defaultKeyFile  = "/secrets/tesla/private-key.pem"
	defaultTimeout  = 20 * time.Second
	sessionCacheLen = 16
)

// countingTransport counts round trips. Tesla's package builds its HTTP
// clients with the default transport, so wrapping that sees every request.
type countingTransport struct {
	next  http.RoundTripper
	count atomic.Int64
}

func (t *countingTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	t.count.Add(1)
	return t.next.RoundTrip(req)
}

// countedWriter stamps the request count on the response just before the
// status line is written, which is after the proxy's last call to Tesla.
type countedWriter struct {
	http.ResponseWriter
	counter *atomic.Int64
	status  int
}

func (w *countedWriter) WriteHeader(code int) {
	if w.status == 0 {
		w.status = code
		w.Header().Set(requestsHeader, strconv.FormatInt(w.counter.Load(), 10))
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *countedWriter) Write(b []byte) (int, error) {
	if w.status == 0 {
		w.WriteHeader(http.StatusOK)
	}
	return w.ResponseWriter.Write(b)
}

func refuse(w http.ResponseWriter, code int, reason string) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set(requestsHeader, "0")
	w.WriteHeader(code)
	_, _ = w.Write([]byte(`{"response":null,"error":"` + reason + `","error_description":""}` + "\n"))
}

// commandFromPath returns the command name of /api/1/vehicles/{vin}/command/{name}.
func commandFromPath(path string) (string, bool) {
	parts := strings.Split(path, "/")
	if len(parts) != 7 || parts[0] != "" || parts[1] != "api" || parts[2] != "1" || parts[3] != "vehicles" || parts[5] != "command" {
		return "", false
	}
	if len(parts[4]) != vinLength {
		return "", false
	}
	return parts[6], true
}

// gate lets allowed commands through to inner, one at a time, and counts
// what inner sends to Tesla for each.
func gate(inner http.Handler, counter *atomic.Int64) http.Handler {
	var mu sync.Mutex
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path == "/health" && req.Method == http.MethodGet {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("OK"))
			return
		}
		command, ok := commandFromPath(req.URL.Path)
		if !ok {
			refuse(w, http.StatusNotFound, "not_found")
			return
		}
		if req.Method != http.MethodPost {
			refuse(w, http.StatusMethodNotAllowed, "method_not_allowed")
			return
		}
		if !allowed[command] {
			log.Printf("refused command=%q", command)
			refuse(w, http.StatusForbidden, "command_not_allowed")
			return
		}
		req.Body = http.MaxBytesReader(w, req.Body, maxBodyBytes)

		// One command at a time, so the count belongs to this request alone.
		mu.Lock()
		defer mu.Unlock()
		counter.Store(0)
		cw := &countedWriter{ResponseWriter: w, counter: counter}
		inner.ServeHTTP(cw, req)
		log.Printf("command=%s status=%d tesla_requests=%d", command, cw.status, counter.Load())
	})
}

func main() {
	log.SetFlags(0)

	keyFile := os.Getenv("TESLA_KEY_FILE")
	if keyFile == "" {
		keyFile = defaultKeyFile
	}
	key, err := protocol.LoadPrivateKey(keyFile)
	if err != nil {
		// The error names the file and the reason, never the key.
		log.Fatalf("cannot load the command key: %v", err)
	}

	timeout := defaultTimeout
	if v := os.Getenv("COMMAND_TIMEOUT"); v != "" {
		if timeout, err = time.ParseDuration(v); err != nil {
			log.Fatalf("invalid COMMAND_TIMEOUT: %v", err)
		}
	}

	counting := &countingTransport{next: http.DefaultTransport}
	http.DefaultTransport = counting

	p, err := proxy.New(context.Background(), key, sessionCacheLen)
	if err != nil {
		log.Fatalf("cannot start the proxy: %v", err)
	}
	p.Timeout = timeout

	port := os.Getenv("PORT")
	if port == "" {
		port = "8080"
	}
	server := &http.Server{
		Addr:              ":" + port,
		Handler:           gate(p, &counting.count),
		ReadHeaderTimeout: 10 * time.Second,
	}
	log.Printf("listening on :%s", port)
	log.Fatal(server.ListenAndServe())
}
