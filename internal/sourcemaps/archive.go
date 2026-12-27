package sourcemaps

import (
	"archive/zip"
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/url"
	"slices"
	"strings"

	"github.com/jerolan/failsafe/internal/httpapi"
)

const (
	// maxFile is the limit for one script or source map.
	maxFile = 64 << 20
	// maxFiles and maxContent are the limits for all files of an upload.
	maxFiles   = 20_000
	maxContent = 1 << 30
	// maxDirectory limits the memory for the list of the files.
	maxDirectory = 8 << 20
	maxName      = 1000
)

// invalidUpload is a problem that the person who runs the build can solve.
type invalidUpload string

func (e invalidUpload) Error() string { return string(e) }

const errNotZIP = invalidUpload("it is not a complete ZIP file")

// sourceFile is a script or a source map from an upload.
type sourceFile struct {
	name    string // for example ~/static/app.js
	isMap   bool
	debugID *[16]byte
	mapName string // the source map of a script
	content []byte
}

type manifest struct {
	Release string                  `json:"release"`
	Dist    string                  `json:"dist"`
	Files   map[string]manifestFile `json:"files"`
}

type manifestFile struct {
	Type    string            `json:"type"`
	URL     string            `json:"url"`
	Headers map[string]string `json:"headers"`
}

func (f manifestFile) header(names ...string) string {
	for key, value := range f.Headers {
		if slices.Contains(names, strings.ToLower(key)) {
			return value
		}
	}
	return ""
}

// upload is the ZIP file that sentry-cli makes. Its manifest describes the
// other files.
type upload struct {
	files    map[string]*zip.File
	manifest manifest
}

func openUpload(file io.ReaderAt, size int64) (*upload, error) {
	if err := checkDirectory(file, size); err != nil {
		return nil, err
	}
	archive, err := zip.NewReader(file, size)
	if err != nil {
		return nil, errNotZIP
	}
	u := &upload{files: map[string]*zip.File{}}
	for _, f := range archive.File {
		u.files[f.Name] = f
	}
	data, err := u.read("manifest.json", maxDirectory)
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(data, &u.manifest); err != nil {
		return nil, invalidUpload("its manifest.json is not valid")
	}
	if len(u.manifest.Files) > maxFiles {
		return nil, invalidUpload(fmt.Sprintf("it has more than %d files", maxFiles))
	}
	return u, nil
}

// checkDirectory looks at the end of a ZIP file, because the ZIP package reads
// the complete list of files into memory.
func checkDirectory(file io.ReaderAt, size int64) error {
	const length = 22
	var end [length]byte
	if size < length {
		return errNotZIP
	}
	if _, err := file.ReadAt(end[:], size-length); err != nil {
		return errNotZIP
	}
	if string(end[:4]) != "PK\x05\x06" {
		return errNotZIP
	}
	records := int64(binary.LittleEndian.Uint16(end[10:]))
	directory, offset := int64(binary.LittleEndian.Uint32(end[12:])), int64(binary.LittleEndian.Uint32(end[16:]))
	if records > maxFiles+1 || directory > maxDirectory || offset == math.MaxUint32 || size-offset > maxDirectory+1<<10 {
		return invalidUpload(fmt.Sprintf("it has more than %d files", maxFiles))
	}
	return nil
}

func (u *upload) read(name string, limit int64) ([]byte, error) {
	f := u.files[name]
	if f == nil {
		return nil, invalidUpload(fmt.Sprintf("it does not contain %s", printable(name)))
	}
	reader, err := f.Open()
	if err != nil {
		return nil, errNotZIP
	}
	defer reader.Close()
	// The size in the ZIP file can be wrong. It only prevents copies of the data.
	data := bytes.NewBuffer(make([]byte, 0, min(int64(f.UncompressedSize64&math.MaxInt64), limit)+bytes.MinRead))
	if _, err := data.ReadFrom(io.LimitReader(reader, limit+1)); err != nil {
		return nil, errNotZIP
	}
	if int64(data.Len()) > limit {
		return nil, invalidUpload(fmt.Sprintf("%s is larger than %d MB", printable(name), limit>>20))
	}
	return data.Bytes(), nil
}

// each calls use for all scripts and source maps, one at a time.
func (u *upload) each(use func(sourceFile) error) error {
	paths := make([]string, 0, len(u.manifest.Files))
	for path := range u.manifest.Files {
		paths = append(paths, path)
	}
	slices.Sort(paths)
	left := int64(maxContent)
	for _, path := range paths {
		described := u.manifest.Files[path]
		f := sourceFile{name: described.URL, isMap: described.Type == "source_map"}
		if !f.isMap && described.Type != "minified_source" {
			continue
		}
		if f.name == "" {
			f.name = "~/" + strings.TrimPrefix(path, "/")
		}
		if len(f.name) > maxName || !httpapi.IsText(f.name) {
			return invalidUpload(fmt.Sprintf("the name %s is not possible", printable(f.name)))
		}
		if id, ok := parseDebugID(described.header("debug-id")); ok {
			f.debugID = &id
		}
		var err error
		if f.content, err = u.read(path, maxFile); err != nil {
			return err
		}
		if left -= int64(len(f.content)); left < 0 {
			return invalidUpload(fmt.Sprintf("its files are larger than %d MB together", maxContent>>20))
		}
		var inside *sourceFile
		if !f.isMap {
			address := described.header("sourcemap", "x-sourcemap")
			if data, ok := inlineMap(address); ok {
				// The script contains its source map.
				inside = &sourceFile{name: f.name + ".map", isMap: true, debugID: f.debugID, content: data}
				f.mapName = inside.name
			} else if name := resolveName(f.name, address); len(name) <= maxName && httpapi.IsText(name) {
				f.mapName = name
			}
		}
		if err := use(f); err != nil {
			return err
		}
		if inside != nil {
			if err := use(*inside); err != nil {
				return err
			}
		}
	}
	return nil
}

func inlineMap(address string) ([]byte, bool) {
	head, data, ok := strings.Cut(address, ",")
	if !ok || !strings.HasPrefix(head, "data:") || !strings.HasSuffix(head, ";base64") {
		return nil, false
	}
	decoded, err := base64.StdEncoding.DecodeString(data)
	return decoded, err == nil
}

// resolveName finds the name of a file from its address in another file.
func resolveName(from, address string) string {
	if address == "" || strings.HasPrefix(address, "data:") {
		return ""
	}
	// The ~ is any scheme and host.
	base, err := url.Parse(strings.Replace(from, "~/", "tilde://host/", 1))
	if err != nil {
		return ""
	}
	target, err := base.Parse(address)
	if err != nil {
		return ""
	}
	target.RawQuery, target.Fragment = "", ""
	name, err := url.PathUnescape(target.String())
	if err != nil {
		return ""
	}
	return strings.Replace(name, "tilde://host/", "~/", 1)
}

func parseDebugID(text string) (id [16]byte, ok bool) {
	text = strings.ReplaceAll(text, "-", "")
	if len(text) != 32 {
		return id, false
	}
	_, err := hex.Decode(id[:], []byte(text))
	return id, err == nil
}

// printable makes a name safe for the terminal of a build.
func printable(name string) string { return fmt.Sprintf("%.200q", name) }
