# Stacklab

Stacklab compiles single-file C11 and C++17 programs to WebAssembly and runs them in a browser worker. Source, input, and profiling results stay in the browser.

## Deploy on Vercel

1. Push this directory as the root of your GitHub repository.
2. In Vercel, choose **Add New → Project** and import the repository. Use the repository root. If Stacklab is in a monorepo, use `stacklab` as the Root Directory.
3. Click **Deploy**. The checked-in `vercel.json` selects the **Other** preset, serves `dist/`, skips installation and build, and sets the isolation headers for live stdin. No environment variables are required.

After deploying, click **Run & profile**. To test live stdin, run a program that reads from standard input, then send a line after the console shows **Waiting for stdin**.

## Project layout

```text
stacklab/
├── vercel.json           Vercel static hosting and response headers
├── serve.py              Local preview server with matching isolation headers
└── dist/                 Deployable static website
    ├── index.html
    ├── isolation.js      Service worker for hosts without isolation headers
    ├── css/styles.css
    ├── js/
    │   ├── app.js        Editor, console, flame graph, and comparisons
    │   ├── flame.js      Flame graph, function search, and frame inspector
    │   ├── theme.js      System, light, and dark appearance
    │   ├── engine.js     Compiler and WASI execution worker
    │   └── profile.js    Function instrumentation and timing
    └── vendor/           Clang adapter and license
```

## Run locally

From this directory, run `python3 serve.py` and open `http://127.0.0.1:8000`. The first run downloads about 58 MiB of [Clang, LLD, and the WASI sysroot](https://github.com/binji/wasm-clang). No local compiler is required.

- Use **Run & profile** to compile and execute. Use **Stop** to terminate a build or program.
- Send a line or **EOF** when a running program waits for stdin. Flush program output before reading if your prompt needs to appear immediately. You can also queue lines before a run. Queued input is followed by EOF.
- Hover or focus a flame-graph frame for inclusive time, self time, share of the run, and per-call timings. Click a frame to zoom and use the breadcrumb to move back up the stack. Search by function or symbol to find call paths, including narrow frames. Switch frame widths between inclusive time and subtree call count. The function table totals self time and calls across contexts. **Pin baseline** saves the completed profile in this browser. Subsequent runs show metric and function self-time changes in **Compare**.
- Live stdin requires a cross-origin isolated page. The local server supplies the headers. Static hosting can send the same headers or use the included service worker. Buffered input works without isolation.

The flame graph measures instrumented elapsed time, excluding time blocked on interactive stdin. Function calls and coverage count entries in the optimized translation unit. Inlined calls and functions from precompiled libraries may be absent, and instrumentation adds overhead. Browsers do not provide hardware cycle counters. Compare runs with matching inputs and browser conditions. This toolchain targets WASI, with a single source file and limited operating-system features.

The vendored Clang JavaScript adapter is based on the Apache-2.0-licensed wasm-clang project. Its local changes allow custom WASI stream callbacks and profiling imports.
# cpp-browser-profiler
