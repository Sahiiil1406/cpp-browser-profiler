const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {test} = require('node:test');

function exportsFrom(files, names) {
  const scripts = files.map(file => readFileSync(path.join(__dirname, '../dist/js', file), 'utf8'));
  return vm.runInNewContext(scripts.join('\n') + '\n({' + names.join(',') + '})');
}

const {makeTrace, readDebugMemory, memoryLayout, instrumentLabIR} = exportsFrom(
  ['lab-runtime.js', 'profile.js', 'lab-ir.js'],
  ['makeTrace', 'readDebugMemory', 'memoryLayout', 'instrumentLabIR']
);

test('branch predictor is trained independently for each site', () => {
  const trace = makeTrace([{kind: 'branch'}, {kind: 'branch'}]);
  [1, 1, 1, 0, 0].forEach(value => trace.branch(0, value));
  trace.branch(1, 0);
  const result = trace.result();
  assert.equal(result.branches, 6);
  assert.equal(result.mispredictions, 3);
  assert.equal(result.sites[0].taken, 3);
  assert.equal(result.sites[1].mispredictions, 0);
});

test('cache allocates on writes and counts each line of a crossing access', () => {
  const trace = makeTrace([{}]);
  trace.access(0, 63, 4, true);
  trace.access(0, 63, 4, false);
  const result = trace.result();
  assert.equal(result.accesses, 2);
  assert.equal(result.misses, 2);
  assert.equal(result.hits, 2);
});

test('a ninth line mapping to one set evicts the least recently used line', () => {
  const trace = makeTrace([{}]);
  for (let index = 0; index < 8; index++) trace.access(0, index * 4096, 1, false);
  trace.access(0, 0, 1, false);
  trace.access(0, 8 * 4096, 1, false);
  trace.access(0, 4096, 1, false);
  assert.equal(trace.result().hits, 1);
  assert.equal(trace.result().misses, 10);
});

test('trace only marks partial once an additional event was skipped', () => {
  const progress = [];
  const trace = makeTrace([{}], (...args) => progress.push(args), 2);
  trace.branch(0, 1);
  trace.access(0, 0, 1, false);
  assert.equal(trace.result().partial, false);
  trace.access(0, 1, 1, false);
  trace.access(0, 2, 1, false);
  assert.equal(trace.result().events, 2);
  assert.equal(trace.result().partial, true);
  assert.deepEqual(progress, [[2, true]]);
});

test('memory reads are bounded and missing linker addresses remain unknown', () => {
  const memory = new WebAssembly.Memory({initial: 1});
  assert.equal(readDebugMemory(memory, 65535, 1).bytes[0], 0);
  assert.ok(readDebugMemory(memory, 65535, 2).error);
  assert.ok(readDebugMemory(memory, 0, 257).error);
  assert.ok(readDebugMemory(memory, -1, 1).error);
  memory.grow(1);
  const layout = memoryLayout({memory}, 1);
  assert.equal(layout.pages - layout.initialPages, 1);
  assert.equal(layout.heapStart, null);
  assert.equal(layout.stackLow, null);
});

test('instruments scalar memory and conditional branches with compiler source locations', () => {
  const input = [
    'define void @example(i32* %addr, i1 %cond) !dbg !1 {',
    'entry:',
    '  %x = load i32, i32* %addr, align 4, !dbg !2',
    '  store volatile i32 %x, i32* %addr, align 4, !dbg !2',
    '  br i1 %cond, label %one, label %two, !dbg !2',
    'one:',
    '  ret void, !dbg !3',
    'two:',
    '  ret void, !dbg !3',
    '}',
    '!0 = !DIFile(filename: "main.c", directory: "/")',
    '!1 = distinct !DISubprogram(name: "example", file: !0)',
    '!2 = !DILocation(line: 2, column: 4, scope: !1)',
    '!3 = !DILocation(line: 3, scope: !1)',
  ].join('\n');
  const inspect = instrumentLabIR(input, 'main.c', 'inspect');
  assert.deepEqual(Array.from(inspect.sites, site => [site.kind, site.line]), [['load', 2], ['store', 2], ['branch', 2]]);
  assert.match(inspect.ir, /ptrtoint i32\* %addr to i32/);
  const debug = instrumentLabIR(input, 'main.c', 'debug');
  assert.deepEqual(Array.from(debug.sites, site => site.line), [2, 3, 3]);
});
