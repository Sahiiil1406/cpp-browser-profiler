# Stacklab

Stacklab compiles single-file C11 and C++17 programs to WebAssembly and runs them in a browser worker. Source, input, and profiling results stay in the browser.

From this directory, run `python3 serve.py` and open `http://127.0.0.1:8000`. The first run downloads about 58 MiB of [Clang, LLD, and the WASI sysroot](https://github.com/binji/wasm-clang). No local compiler is required.

- Use **Run & profile** to compile and execute. Use **Stop** to terminate a build or program.
- Send a line or **EOF** when a running program waits for stdin. Flush program output before reading if your prompt needs to appear immediately. You can also queue lines before a run. Queued input is followed by EOF.
- Click a flame-graph frame to zoom. **Pin baseline** saves the completed profile in this browser. Subsequent runs show metric and function self-time changes in **Compare**.
- Live stdin requires a cross-origin isolated page. The local server supplies the headers. Static hosting can send the same headers or use the included service worker. Buffered input works without isolation.

The flame graph measures instrumented elapsed time, excluding time blocked on interactive stdin. Function calls and coverage count entries in the optimized translation unit. Inlined calls and functions from precompiled libraries may be absent, and instrumentation adds overhead. Browsers do not provide hardware cycle counters. Compare runs with matching inputs and browser conditions. This toolchain targets WASI, with a single source file and limited operating-system features.

The vendored Clang JavaScript adapter is based on the Apache-2.0-licensed wasm-clang project. Its local changes allow custom WASI stream callbacks and profiling imports.
