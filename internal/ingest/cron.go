package ingest

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/google/uuid"
	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/uptime"
)

func (s *Service) cron(w http.ResponseWriter, r *http.Request) error {
	w.Header().Set("Referrer-Policy","no-referrer")
	w.Header().Set("Cache-Control","no-store")
	query := r.URL.Query()
	key := r.PathValue("key")
	if key == "" { key = publicKey(r.Header,query) }
	r.URL.Path, r.URL.RawPath, r.URL.RawQuery, r.RequestURI = "/cron/", "", "", "/cron/"
	if r.Method != "GET" && r.Method != "POST" { return httpapi.Fail(405,"Use GET or POST") }
	p,err := s.authorize(r,key)
	if err != nil { return explain(w,err) }
	var msg uptime.CheckIn
	if strings.HasPrefix(r.Header.Get("Content-Type"),"application/json") {
		data,err := io.ReadAll(http.MaxBytesReader(w,r.Body,maxEvent))
		var large *http.MaxBytesError
		if errors.As(err,&large) { return explain(w,errTooLarge) }
		if err != nil || json.Unmarshal(data,&msg) != nil { return httpapi.Fail(400,"Invalid check-in") }
	} else {
		msg,err = queryCheckIn(query)
		if err != nil { return err }
	}
	if msg.Status == "" { return httpapi.Fail(400,"Missing status") }
	msg.Slug = r.PathValue("slug")
	if err := s.Monitors.Report(r.Context(),p.id,msg); err != nil { return err }
	w.WriteHeader(202)
	return nil
}

func queryCheckIn(query url.Values) (uptime.CheckIn,error) {
	var msg uptime.CheckIn
	var err error
	msg.Status,msg.Environment = query.Get("status"),query.Get("environment")
	if query.Has("check_in_id") {
		msg.ID,err = uuid.Parse(query.Get("check_in_id"))
		if err != nil { return msg,httpapi.Fail(400,"Invalid check-in ID") }
	}
	if query.Has("duration") {
		d,err := strconv.ParseFloat(query.Get("duration"),64)
		if err != nil { return msg,httpapi.Fail(400,"Invalid duration") }
		msg.Duration = &d
	}
	return msg,nil
}
