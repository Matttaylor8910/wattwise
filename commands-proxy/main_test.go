package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

// A placeholder, not a real VIN.
const testVIN = "TESTVIN0000000001"

func run(t *testing.T, method, path string) (*httptest.ResponseRecorder, int) {
	t.Helper()
	var counter atomic.Int64
	reached := 0
	inner := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		reached++
		counter.Add(2) // as if two requests went to Tesla
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"response":{"result":true,"reason":""}}`))
	})
	rec := httptest.NewRecorder()
	gate(inner, &counter).ServeHTTP(rec, httptest.NewRequest(method, path, strings.NewReader("{}")))
	return rec, reached
}

func TestAllowedCommandPassesAndIsCounted(t *testing.T) {
	rec, reached := run(t, http.MethodPost, "/api/1/vehicles/"+testVIN+"/command/auto_conditioning_start")
	if reached != 1 || rec.Code != http.StatusOK {
		t.Fatalf("reached=%d code=%d", reached, rec.Code)
	}
	if got := rec.Header().Get(requestsHeader); got != "2" {
		t.Fatalf("%s = %q, want 2", requestsHeader, got)
	}
}

func TestRefusals(t *testing.T) {
	cases := []struct {
		name, method, path string
		code               int
	}{
		{"unlock", http.MethodPost, "/api/1/vehicles/" + testVIN + "/command/door_unlock", http.StatusForbidden},
		{"remote start", http.MethodPost, "/api/1/vehicles/" + testVIN + "/command/remote_start_drive", http.StatusForbidden},
		{"trunk", http.MethodPost, "/api/1/vehicles/" + testVIN + "/command/actuate_trunk", http.StatusForbidden},
		{"tonneau", http.MethodPost, "/api/1/vehicles/" + testVIN + "/command/open_tonneau", http.StatusForbidden},
		{"wake through the proxy", http.MethodPost, "/api/1/vehicles/" + testVIN + "/command/wake_up", http.StatusForbidden},
		{"forwarded data path", http.MethodGet, "/api/1/vehicles/" + testVIN + "/vehicle_data", http.StatusNotFound},
		{"vehicle list", http.MethodGet, "/api/1/vehicles", http.StatusNotFound},
		{"telemetry config", http.MethodPost, "/api/1/vehicles/fleet_telemetry_config", http.StatusNotFound},
		{"short vin", http.MethodPost, "/api/1/vehicles/123/command/honk_horn", http.StatusNotFound},
		{"extra segment", http.MethodPost, "/api/1/vehicles/" + testVIN + "/command/honk_horn/x", http.StatusNotFound},
		{"get on a command", http.MethodGet, "/api/1/vehicles/" + testVIN + "/command/honk_horn", http.StatusMethodNotAllowed},
	}
	for _, c := range cases {
		rec, reached := run(t, c.method, c.path)
		if reached != 0 || rec.Code != c.code {
			t.Errorf("%s: reached=%d code=%d, want 0 and %d", c.name, reached, rec.Code, c.code)
		}
		if got := rec.Header().Get(requestsHeader); got != "0" {
			t.Errorf("%s: %s = %q, want 0", c.name, requestsHeader, got)
		}
	}
}

func TestNeverAllowed(t *testing.T) {
	for _, name := range []string{"door_unlock", "remote_start_drive", "actuate_trunk", "open_tonneau", "close_tonneau", "stop_tonneau", "trigger_homelink", "erase_user_data", "set_valet_mode", "speed_limit_deactivate", "wake_up"} {
		if allowed[name] {
			t.Errorf("%s must not be in the allowlist", name)
		}
	}
}

func TestHealth(t *testing.T) {
	rec, reached := run(t, http.MethodGet, "/health")
	if reached != 0 || rec.Code != http.StatusOK {
		t.Fatalf("reached=%d code=%d", reached, rec.Code)
	}
}
