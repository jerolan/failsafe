package ingest

import (
	"context"
	"errors"
	"testing"
	"testing/synctest"
	"time"
)

func TestExpiredLogGroupCannotEnterFullPool(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		slots := make(chan struct{}, 2)
		slots <- struct{}{}
		slots <- struct{}{}
		group := &logGroup{done: make(chan struct{})}
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		var entered bool
		group.run(ctx, slots, func() { entered = true })
		if entered || len(slots) != 2 || !errors.Is(group.err, context.DeadlineExceeded) {
			t.Fatalf("entered=%v slots=%d err=%v", entered, len(slots), group.err)
		}
		<-group.done
	})
}

func TestLogOwnerPanicReleasesSlotAndWaiters(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		slots := make(chan struct{}, 2)
		group := &logGroup{done: make(chan struct{})}
		woke := make(chan error, 1)
		go func() {
			<-group.done
			woke <- group.err
		}()
		func() {
			defer func() {
				if recover() != "interrupted" {
					t.Fatal("owner panic was lost")
				}
			}()
			group.run(context.Background(), slots, func() { panic("interrupted") })
		}()
		if err := <-woke; err == nil || len(slots) != 0 {
			t.Fatalf("waiter received %v, remaining slots in use: %d", err, len(slots))
		}
	})
}
