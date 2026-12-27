package events

import (
	"encoding/json"
	"fmt"
	"strconv"
)

// Original is the place in the source code that a frame of a generated file
// comes from. If only the problem has text, the place is not known.
type Original struct {
	File     string   `json:"file,omitempty"`
	Function string   `json:"function,omitempty"`
	Line     int64    `json:"line,omitempty"`
	Column   int64    `json:"column,omitempty"`
	InApp    bool     `json:"in_app,omitempty"`
	Before   []string `json:"before,omitempty"`
	Code     string   `json:"code,omitempty"`
	After    []string `json:"after,omitempty"`
	// Problem tells a developer why the frame has no original place.
	Problem string `json:"problem,omitempty"`
}

// Originals has the original places by stack and by the position of the frame
// in the stack. An event keeps the data of the SDK without changes, and this
// next to it.
type Originals map[string]map[int]Original

// Stacks returns the frames of all stack traces. A change of a frame changes
// the event.
func (p *Payload) Stacks() map[string][]Frame {
	all := map[string][]Frame{"": p.Stacktrace.Frames}
	for i := range p.Exceptions {
		all[exceptionKey(i)] = p.Exceptions[i].Stacktrace.Frames
	}
	for i := range p.Threads {
		all[threadKey(i)] = p.Threads[i].Stacktrace.Frames
	}
	return all
}

func exceptionKey(i int) string { return "exception " + strconv.Itoa(i) }
func threadKey(i int) string    { return "thread " + strconv.Itoa(i) }

// apply changes the frame, so issues get their title and place from the
// source code.
func (o Original) apply(f *Frame) {
	if o.File == "" {
		return
	}
	f.Path, f.Data.SourceMap = "", "resolved"
	f.Filename, f.Module, f.InApp, f.Code = o.File, "", o.InApp, o.Code
	if o.Function != "" {
		f.Function = o.Function
	}
}

// Apply puts the original places in the event.
func (p *Payload) Apply(all Originals) {
	for key, frames := range p.Stacks() {
		for i, original := range all[key] {
			original.apply(&frames[i])
		}
	}
}

// encode returns nothing if no frame has an original.
func (o Originals) encode() []byte {
	if len(o) == 0 {
		return nil
	}
	data, _ := json.Marshal(o)
	return data
}

func (o Original) show(c *Call) {
	c.Problem = o.Problem
	if o.File == "" {
		return
	}
	path := c.Path
	if path == "" {
		path = c.File
	}
	c.Generated = fmt.Sprintf("%s:%d:%d", path, c.Line, c.Column)
	if c.Function != "" {
		c.Generated += " in " + c.Function
	}
	c.File, c.Path, c.Module, c.Line, c.Column, c.InApp = o.File, "", "", o.Line, o.Column, o.InApp
	c.Before, c.Code, c.After = o.Before, o.Code, o.After
	if o.Function != "" {
		c.Function = o.Function
	}
}
