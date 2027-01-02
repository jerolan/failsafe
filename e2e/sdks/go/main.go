// Command app is a small application with the Sentry SDK.
package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"time"

	"github.com/getsentry/sentry-go"
)

func main() {
	name := os.Getenv("CASE")
	// Only the DSN points to Failsafe.
	err := sentry.Init(sentry.ClientOptions{
		Dsn:              os.Getenv("SENTRY_DSN"),
		Release:          "worker@0.9.0",
		Environment:      "production",
		EnableTracing:    name == "telemetry",
		TracesSampleRate: 1,
	})
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
	switch name {
	case "cron":
		id := sentry.CaptureCheckIn(&sentry.CheckIn{MonitorSlug: "stock", Status: sentry.CheckInStatusInProgress}, &sentry.MonitorConfig{
			Schedule: sentry.IntervalSchedule(3, sentry.MonitorScheduleUnitHour),
		})
		if id == nil { os.Exit(4) }
		sentry.CaptureCheckIn(&sentry.CheckIn{ID: *id, MonitorSlug: "stock", Status: sentry.CheckInStatusOK, Duration: 1500*time.Millisecond}, nil)
	case "logs":
		sentry.NewLogger(context.Background()).Info().Emit("Checkout started")
	case "rich":
		rich()
	case "message":
		sentry.CaptureMessage("Stock is low")
	case "telemetry":
		span := sentry.StartSpan(sentry.SetHubOnContext(context.Background(), sentry.CurrentHub()), "task", sentry.WithTransactionName("checkout"))
		sentry.ConfigureScope(func(scope *sentry.Scope) {
			scope.AddAttachment(&sentry.Attachment{Filename: "cart.txt", Payload: []byte("book\npen\n")})
		})
		sentry.NewLogger(span.Context()).Info().Emit("Checkout started")
		sentry.CaptureException(errors.New("checkout failed"))
		span.Finish()
	default:
		crash()
	}
	if !sentry.Flush(10 * time.Second) {
		fmt.Fprintln(os.Stderr, "the SDK could not send its data")
		os.Exit(3)
	}
}

func crash() {
	defer func() {
		if problem := recover(); problem != nil {
			sentry.CurrentHub().Recover(problem)
			sentry.Flush(10 * time.Second)
			panic(problem)
		}
	}()
	var queue map[string]int
	queue["jobs"]++
}

func rich() {
	sentry.ConfigureScope(func(scope *sentry.Scope) {
		scope.SetUser(sentry.User{ID: "42", Email: "ana@example.com"})
		scope.SetTag("payment", "card")
		scope.SetContext("order", sentry.Context{"id": 1234, "total": 19.5})
	})
	sentry.AddBreadcrumb(&sentry.Breadcrumb{Category: "cart", Message: "Added book", Level: sentry.LevelInfo})
	sentry.CaptureException(fmt.Errorf("cannot load order 1234: %w", errors.New("connection refused")))
}
