/* global API */
importScripts('../vendor/wasm-clang.js', './profile.js');

const toolchain = 'https://binji.github.io/wasm-clang/';
const send = (type, data = {}) => postMessage({type, ...data});
const encoder = new TextEncoder();
let api;
let outputSize = 0;
let outputTruncated = false;

function output(text) {
  if (outputSize >= 200_000) {
    if (!outputTruncated) send('output', {text: '\n[Output limit reached]\n'});
    outputTruncated = true;
    return;
  }
  const chunk = text.slice(0, 200_000 - outputSize);
  outputSize += chunk.length;
  send('output', {text: chunk});
}

async function readBuffer(name) {
  const response = await fetch(toolchain + name);
  if (!response.ok) throw new Error(`Toolchain download failed for ${name} (${response.status})`);
  return response.arrayBuffer();
}

function getToolchain() {
  if (!api) {
    api = new API({
      readBuffer,
      compileStreaming: async name => WebAssembly.compile(await readBuffer(name)),
      hostWrite: output,
    });
    api.hostLog = () => {};
    api.hostLogAsync = (_, promise) => promise;
  }
  return api;
}

async function build({source, language, optimization, preserveFrames}) {
  const compiler = getToolchain();
  await compiler.ready;
  const isC = language === 'c';
  const input = isC ? 'main.c' : 'main.cpp';
  const object = 'main.o';
  const irFile = 'main.ll';
  const binary = 'main.wasm';
  const clang = await compiler.getModule(compiler.clangFilename);
  compiler.memfs.addFile(input, encoder.encode(source));
  output('Compiling ' + input + '…\n');
  await compiler.run(clang, 'clang', '-cc1', '-triple', 'wasm32-unknown-wasi',
    '-emit-llvm', ...compiler.clangCommonArgs.filter(arg => arg !== '-fcolor-diagnostics'),
    isC ? '-std=c11' : '-std=c++17', `-O${optimization}`,
    ...(preserveFrames ? ['-fno-inline'] : []), '-o', irFile, '-x',
    isC ? 'c' : 'c++', input);
  const ir = new TextDecoder().decode(compiler.memfs.getFileContents(irFile));
  const {instrumented, names} = instrumentIR(ir);
  compiler.memfs.addFile(irFile, encoder.encode(instrumented));
  await compiler.run(clang, 'clang', '-cc1', '-triple', 'wasm32-unknown-wasi',
    '-emit-obj', '-O0', '-o', object, '-x', 'ir', irFile);

  const lld = await compiler.getModule(compiler.lldFilename);
  const lib = 'lib/wasm32-wasi';
  await compiler.run(lld, 'wasm-ld', '--no-threads', '--allow-undefined',
    '-z', 'stack-size=1048576', `-L${lib}`, `${lib}/crt1.o`, object,
    '-lc', ...(isC ? [] : ['-lc++', '-lc++abi']), '-o', binary);
  return {binary: compiler.memfs.getFileContents(binary).slice(), names};
}

function createIO(buffer, input, profiler) {
  const header = buffer && new Int32Array(buffer, 0, 2);
  const channel = buffer && new Uint8Array(buffer, 8);
  const stdout = new TextDecoder();
  const stderr = new TextDecoder();
  let remaining = encoder.encode(input);
  let eof = !buffer;

  function receive() {
    if (remaining.length || eof) return;
    profiler.pause();
    send('waiting');
    Atomics.wait(header, 0, 0);
    const state = Atomics.load(header, 0);
    remaining = channel.slice(0, Atomics.load(header, 1));
    eof = state === 2;
    Atomics.store(header, 0, 0);
    profiler.resume();
    send('running');
  }

  return {
    read(fd, address, count, result) {
      this.hostMem_.check();
      receive();
      let size = 0;
      for (let i = 0; i < count && remaining.length; i++) {
        const target = this.hostMem_.read32(address + i * 8);
        const length = this.hostMem_.read32(address + i * 8 + 4);
        const chunk = remaining.subarray(0, length);
        this.hostMem_.write(target, chunk);
        size += chunk.length;
        remaining = remaining.subarray(chunk.length);
      }
      this.hostMem_.write32(result, size);
      return 0;
    },
    write(fd, address, count, result) {
      this.hostMem_.check();
      const decoder = fd === 2 ? stderr : stdout;
      let size = 0;
      for (let i = 0; i < count; i++) {
        const start = this.hostMem_.read32(address + i * 8);
        const length = this.hostMem_.read32(address + i * 8 + 4);
        output(decoder.decode(this.hostMem_.u8.subarray(start, start + length), {stream: true}));
        size += length;
      }
      this.hostMem_.write32(result, size);
      return 0;
    },
    flush() { output(stdout.decode() + stderr.decode()); },
  };
}

onmessage = async ({data}) => {
  outputSize = 0;
  outputTruncated = false;
  try {
    const buildStart = performance.now();
    const {binary, names} = await build(data);
    const module = await WebAssembly.compile(binary);
    const buildMs = performance.now() - buildStart;
    const allowedHooks = ['__stacklab_enter', '__stacklab_exit'];
    const missing = WebAssembly.Module.imports(module)
      .filter(entry => entry.module === 'env' && !allowedHooks.includes(entry.name));
    if (missing.length) throw new Error(`Unresolved native symbols: ${missing.map(entry => entry.name).join(', ')}`);

    const profiler = makeProfiler(names);
    const io = createIO(data.channel, data.input, profiler);
    const fs = api.memfs;

    // The WASI filesystem captures these callbacks when its module is instantiated.
    fs.io = io;
    fs.extraImports = {
      __stacklab_enter: profiler.enter,
      __stacklab_exit: profiler.exit,
    };
    let exitCode = 0;
    let error = null;
    try {
      const app = new API.App(module, fs, data.language === 'c' ? 'main.c' : 'main.cpp');
      await app.ready;
      send('running');
      profiler.start();
      try {
        app.exports._start();
      } catch (exception) {
        if (typeof exception.code === 'number') exitCode = exception.code;
        else error = exception.message;
      }
      const profile = profiler.finish();
      io.flush();
      send('complete', {...profile, buildMs, bytes: binary.byteLength, exitCode, error});
    } finally {
      fs.io = null;
      fs.extraImports = null;
    }
  } catch (error) {
    send('failed', {message: error.message});
  }
};
