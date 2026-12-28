package sourcelinks

import (
	"net/url"
	"strings"
	"testing"
)

func TestLink(t *testing.T) {
	for _, tc := range []struct{ provider, revision, want string }{
		{"GitHub", "", "blob/fix/one%23two/src/a%20b%23.ts#L7"},
		{"GitLab", "", "-/blob/fix/one%23two/src/a%20b%23.ts#L7"},
		{"Bitbucket", "", "src/HEAD/src/a%20b%23.ts?at=fix%2Fone%23two#lines-7"},
		{"GitLab", "v?1", "-/blob/v%3F1/src/a%20b%23.ts#L7"},
		{"Bitbucket", "abc", "src/abc/src/a%20b%23.ts#lines-7"},
		{"Gitea", "abc", "src/commit/abc/src/a%20b%23.ts#L7"},
		{"Gitea", "", "src/branch/fix/one%23two/src/a%20b%23.ts#L7"},
	} {
		r := Rule{URL: "https://git.example/team/shop/", Provider: tc.provider, Branch: "fix/one#two", Stack: "build/", Source: "src", Revision: tc.revision}
		for _, file := range []string{`build\a b#.ts`, "webpack:///./build/a b#.ts", "app:///build/a b#.ts"} {
			if got := r.Link(file, 7); got != r.URL+tc.want {
				t.Errorf("%s %s: %q", tc.provider, file, got)
			}
		}
		for _, file := range []string{"builder/file", "build/../secret", `build\..\secret`, "build/%252e%252e/secret", "build/"} {
			if got := r.Link(file, 7); got != "" {
				t.Errorf("unexpected link %s", got)
			}
		}
	}
}

func FuzzLink(f *testing.F) {
	f.Add("app:///cart.ts", "fix/a")
	f.Add(`..\a`, "..")
	f.Fuzz(func(t *testing.T, file, branch string) {
		r := Rule{URL: "http://git.test/shop", Provider: "GitLab", Branch: branch, Source: "src"}
		if link := r.Link(file, 1); link != "" {
			u, err := url.Parse(link)
			if err != nil || u.Host != "git.test" || u.RawQuery != "" || u.Fragment != "L1" || !strings.HasPrefix(u.EscapedPath(), "/shop/-/blob/"+strings.ReplaceAll(url.PathEscape(branch), "%2F", "/")+"/src/") || strings.Contains(u.Path, "/../") {
				t.Fatal(link)
			}
		}
	})
}

func TestFramePath(t *testing.T) {
	for _, tc := range []struct{ platform, sdk, module, pkg, path, want string }{
		{"java", "", "com.shop.Cart$Item", "", "Cart.java", "com/shop/Cart.java"},
		{"java", "", "com.shop.Cart$Item", "", "Cart$Item", "com/shop/Cart"},
		{"cocoa", "", "", "Shop", "/build/Shop/App.swift", "Shop/App.swift"},
		{"other", "sentry.dart.flutter 1", "", "shop", "package:shop/cart.dart", "cart.dart"},
		{"other", "other", "", "shop", "package:shop/cart.dart", "fallback"},
	} {
		if got := FramePath(tc.platform, tc.sdk, tc.module, tc.pkg, tc.path, "fallback"); got != tc.want {
			t.Errorf("%s: got %q, want %q", tc.platform, got, tc.want)
		}
	}
}
