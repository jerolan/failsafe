interface Step {
  title: string;
  code: string;
}

export interface Platform {
  id: string;
  name: string;
  steps?: (dsn: string) => Step[];
}

/** The end-to-end tests run this code with the real SDKs. */
export const platforms: Platform[] = [
  {
    id: "javascript",
    name: "Browser JavaScript",
    steps: (dsn) => [
      { title: "Install the SDK", code: "npm install @sentry/browser" },
      {
        title: "Start it before your other code",
        code: `import * as Sentry from "@sentry/browser";

Sentry.init({
  dsn: "${dsn}",
});`,
      },
      { title: "Send a test error", code: `Sentry.captureException(new Error("Failsafe test"));` },
    ],
  },
  {
    id: "node",
    name: "Node.js",
    steps: (dsn) => [
      { title: "Install the SDK", code: "npm install @sentry/node" },
      {
        title: "Create instrument.mjs",
        code: `import * as Sentry from "@sentry/node";

Sentry.init({
  dsn: "${dsn}",
});`,
      },
      { title: "Load it before your application", code: "node --import ./instrument.mjs app.mjs" },
      { title: "Send a test error from app.mjs", code: `throw new Error("Failsafe test");` },
    ],
  },
  {
    id: "python",
    name: "Python",
    steps: (dsn) => [
      { title: "Install the SDK", code: "pip install sentry-sdk" },
      {
        title: "Start it before your other code",
        code: `import sentry_sdk

sentry_sdk.init(
    dsn="${dsn}",
)`,
      },
      { title: "Send a test error", code: `raise RuntimeError("Failsafe test")` },
    ],
  },
  {
    id: "go",
    name: "Go",
    steps: (dsn) => [
      { title: "Install the SDK", code: "go get github.com/getsentry/sentry-go" },
      {
        title: "Start it and send a test error",
        code: `package main

import (
	"errors"
	"log"
	"time"

	"github.com/getsentry/sentry-go"
)

func main() {
	err := sentry.Init(sentry.ClientOptions{
		Dsn: "${dsn}",
	})
	if err != nil {
		log.Fatal(err)
	}
	// Go programs must wait for the SDK before they stop.
	defer sentry.Flush(2 * time.Second)

	sentry.CaptureException(errors.New("Failsafe test"))
}`,
      },
    ],
  },
  { id: "", name: "Other" },
];

export const platformName = (id: string) => platforms.find((platform) => platform.id === id)?.name ?? "Other";
