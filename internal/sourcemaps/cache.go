package sourcemaps

import (
	"container/list"
	"context"
	"sync"
	"time"
)

// maxCache is the limit for the content of the parsed files in memory. One
// larger file can still be there alone.
const maxCache = 64 << 20

// parsed is a file that is ready for lookups. A file with an ID never changes,
// so a replica needs no message from the others.
type parsed struct {
	id      int64
	size    int64
	usedOn  string
	problem string
	mapping *sourceMap
	code    functions
}

// cache keeps the files that events used last.
type cache struct {
	mu     sync.Mutex
	limit  int64
	size   int64
	files  map[int64]*list.Element
	recent *list.List
}

func newCache(limit int64) *cache {
	return &cache{limit: limit, files: map[int64]*list.Element{}, recent: list.New()}
}

func (c *cache) get(id int64) *parsed {
	c.mu.Lock()
	defer c.mu.Unlock()
	at := c.files[id]
	if at == nil {
		return nil
	}
	c.recent.MoveToFront(at)
	return at.Value.(*parsed)
}

// drop makes space for a new file.
func (c *cache) drop(space int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for c.recent.Len() > 0 && c.size+space > c.limit {
		c.remove(c.recent.Back())
	}
}

func (c *cache) remove(at *list.Element) {
	file := c.recent.Remove(at).(*parsed)
	delete(c.files, file.id)
	c.size -= file.size
}

func (c *cache) put(file *parsed) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if at := c.files[file.id]; at != nil {
		c.remove(at)
	}
	c.files[file.id] = c.recent.PushFront(file)
	c.size += file.size
}

func today() string { return time.Now().UTC().Format(time.DateOnly) }

// file returns a parsed file. One request reads files at a time, because a
// large file needs much memory, and many events can need the same one.
func (s *Service) file(ctx context.Context, id int64, isMap bool) (*parsed, error) {
	if file := s.cache.get(id); file != nil && file.usedOn == today() {
		return file, nil
	}
	select {
	case s.loading <- struct{}{}:
		defer func() { <-s.loading }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	file := s.cache.get(id)
	if file != nil && file.usedOn == today() {
		return file, nil
	}
	// The day shows which files events still need.
	if _, err := s.db.Exec(ctx, "update source_files set used_on = $2 where id = $1 and used_on < $2", id, today()); err != nil {
		return nil, err
	}
	if file != nil {
		again := *file
		again.usedOn = today()
		s.cache.put(&again)
		return &again, nil
	}
	file = &parsed{id: id, usedOn: today()}
	if err := s.db.QueryRow(ctx, "select size from source_files where id = $1", id).Scan(&file.size); err != nil {
		return nil, err
	}
	s.cache.drop(file.size)
	var data []byte
	if err := s.db.QueryRow(ctx, "select data from source_files where id = $1", id).Scan(&data); err != nil {
		return nil, err
	}
	content, err := s.decoder.DecodeAll(data, make([]byte, 0, file.size))
	if err != nil {
		return nil, err
	}
	if !isMap {
		file.code = scanFunctions(string(content))
		file.size = file.code.size()
	} else if file.mapping, err = parseMap(content); err != nil {
		file.problem = err.Error()
	}
	s.cache.put(file)
	return file, nil
}
