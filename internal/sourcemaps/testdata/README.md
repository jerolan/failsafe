# Source map fixtures

`src/` is a small application, and the other files are its production builds from
esbuild 0.28, terser 5.51, webpack 5.114, and rolldown 1.6. The builds contain
`src/main.js`, which imports `src/cart.js`.

- `stacks.json` has the stack traces of Chromium for each case and build: the
  function name, the line, and the column.
- `reference.json` has the original places that GlitchTip 7.0.0 finds for these
  frames: the function, the file, the line, the column, and the code.
