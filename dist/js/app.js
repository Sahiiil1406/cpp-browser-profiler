const $ = id => document.getElementById(id);
const editor = $('source');
const output = $('output');
const language = $('language');
const optimization = $('optimization');
const input = $('input');
const readyForLiveInput = self.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined';
const number = new Intl.NumberFormat();
const milliseconds = value => value < 0.01 ? value.toFixed(3) + ' ms' : value.toFixed(2) + ' ms';
const examples = {
  cpp: String.raw`#include <cstdio>
#include <cstdint>

__attribute__((noinline))
uint32_t mix(uint32_t value) {
    value ^= value << 13;
    value ^= value >> 17;
    return value ^ (value << 5);
}

__attribute__((noinline))
uint32_t batch(uint32_t seed, int count) {
    for (int i = 0; i < count; ++i)
        seed = mix(seed + i);
    return seed;
}

int main() {
    uint32_t checksum = 42;
    for (int i = 0; i < 12; ++i)
        checksum = batch(checksum, 15000);

    std::printf("Checksum: %u\n", checksum);
    return 0;
}
`,
  c: String.raw`#include <stdint.h>
#include <stdio.h>

__attribute__((noinline))
uint32_t mix(uint32_t value) {
    value ^= value << 13;
    value ^= value >> 17;
    return value ^ (value << 5);
}

__attribute__((noinline))
uint32_t batch(uint32_t seed, int count) {
    for (int i = 0; i < count; ++i)
        seed = mix(seed + i);
    return seed;
}

int main(void) {
    uint32_t checksum = 42;
    for (int i = 0; i < 12; ++i)
        checksum = batch(checksum, 15000);
    printf("Checksum: %u\n", checksum);
    return 0;
}
`,
};

function readLocal(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}
function saveLocal(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch { return false; }
}

let worker;
let channel;
let stage = 'idle';
let timer;
let activeRun;
let profile;
let zoom;
let baseline = readLocal('stacklab.baseline.v1');
let queuedInput = '';
let outputBuffer = '';
let repaintQueued = false;
let visibleView = 'flame';
let completed = 0;
const settings = readLocal('stacklab.editor.v1');
if (settings) {
  language.value = settings.language;
  optimization.value = settings.optimization;
}
editor.value = settings?.source ?? examples.cpp;

function renderCode() {
  const text = editor.value;
  const lineCount = text.split('\n').length;
  $('lines').textContent = Array.from({length: lineCount}, (_, index) => index + 1).join('\n');
  const tokens = /(^[ \t]*#[^\n]*|\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\b(?:auto|bool|break|case|char|const|continue|double|else|float|for|if|int|long|namespace|return|short|signed|static|struct|template|typedef|uint32_t|unsigned|using|void|while)\b|\b(?:0x[\da-fA-F]+|\d+(?:\.\d+)?)\b)/gm;
  const fragment = document.createDocumentFragment();
  let index = 0;
  for (const match of text.matchAll(tokens)) {
    fragment.append(text.slice(index, match.index));
    const token = match[0];
    const span = document.createElement('span');
    span.className = 'tok-' + (token.trimStart().startsWith('#') ? 'pre' : token.startsWith('/') ? 'comment' :
      /^["']/.test(token) ? 'str' : /^\d/.test(token) ? 'number' : 'key');
    span.textContent = token;
    fragment.append(span);
    index = match.index + token.length;
  }
  fragment.append(text.slice(index) + '\n');
  $('highlight').replaceChildren(fragment);
  $('filename').textContent = language.value === 'c' ? 'main.c' : 'main.cpp';
  syncScroll();
}

function syncScroll() {
  $('highlight').scrollTop = editor.scrollTop;
  $('highlight').scrollLeft = editor.scrollLeft;
  $('lines').scrollTop = editor.scrollTop;
}
function persistEditor() {
  renderCode();
  saveLocal('stacklab.editor.v1', {source: editor.value, language: language.value, optimization: optimization.value});
}

function append(text) {
  outputBuffer += text.replace(/\x1b\[[0-9;]*m/g, '');
  if (repaintQueued) return;
  repaintQueued = true;
  requestAnimationFrame(() => {
    output.textContent = (output.textContent + outputBuffer).slice(-220_000);
    outputBuffer = '';
    repaintQueued = false;
    output.scrollTop = output.scrollHeight;
  });
}
function clearOutput() {
  outputBuffer = '';
  output.textContent = '';
}
function status(message, tone = '') {
  const dot = document.createElement('i');
  dot.className = tone;
  $('status').replaceChildren(dot, document.createTextNode(' ' + message));
}
function setStage(next) {
  stage = next;
  clearTimeout(timer);
  const busy = next !== 'idle';
  $('run').innerHTML = busy ? '<span aria-hidden="true">■</span> Stop' : '<span aria-hidden="true">▷</span> Run &amp; profile <kbd>Ctrl ↵</kbd>';
  $('eof').disabled = next !== 'waiting';
  $('send').disabled = next === 'running' || next === 'building';
  if (next === 'building' || next === 'running') {
    timer = setTimeout(() => stop(next === 'building' ? 'Compilation timed out' : 'Execution timed out'),
      next === 'building' ? 120000 : 15000);
  }
}

function stop(reason = 'Stopped') {
  worker?.terminate();
  worker = null;
  channel = null;
  activeRun = null;
  setStage('idle');
  status(reason, 'error');
  append('\n[' + reason + ']\n');
}
function receive({data}) {
  if (data.type === 'output') append(data.text);
  if (data.type === 'running') {
    setStage('running');
    status('Running WebAssembly', 'busy');
  }
  if (data.type === 'waiting') {
    setStage('waiting');
    status('Waiting for stdin', 'busy');
  }
  if (data.type === 'failed') {
    append('\n' + data.message + '\n');
    setStage('idle');
    status('Build failed', 'error');
  }
  if (data.type === 'complete') {
    completed++;
    profile = {...data, ...activeRun, completed, timestamp: Date.now()};
    zoom = null;
    setStage('idle');
    const outcome = data.error ? 'Runtime error' : 'Exited with code ' + data.exitCode;
    status(outcome, data.error || data.exitCode ? 'error' : '');
    append('\n[' + outcome + (data.error ? ' · ' + data.error : '') + ']\n');
    renderProfile();
  }
}
function run() {
  if (stage !== 'idle') return stop();
  if (!editor.value.trim()) {
    status('Enter source code', 'error');
    editor.focus();
    return;
  }
  if (!worker) {
    worker = new Worker('./js/engine.js');
    worker.onmessage = receive;
    worker.onerror = event => stop(event.message || 'Compiler worker failed');
  }
  const stdin = queuedInput + (input.value ? input.value + '\n' : '');
  channel = readyForLiveInput && !stdin ? new SharedArrayBuffer(8 + 65536) : null;
  clearOutput();
  queuedInput = '';
  input.value = '';
  activeRun = {language: language.value, optimization: optimization.value, input: stdin, liveInput: Boolean(channel)};
  setStage('building');
  status('Building with Clang', 'busy');
  append('Preparing toolchain…\n');
  worker.postMessage({source: editor.value, language: language.value, optimization: optimization.value, input: stdin, channel});
}

function sendInput(eof = false) {
  const value = input.value;
  if (stage === 'idle' && !eof && value) {
    queuedInput += value + '\n';
    append('> ' + value + '\n');
    status('Input queued for the next run');
    input.value = '';
    return;
  }
  if (stage !== 'waiting' || (!eof && !value)) return;
  const header = new Int32Array(channel, 0, 2);
  const bytes = new Uint8Array(channel, 8);
  const encoded = new TextEncoder().encode(eof ? '' : value + '\n');
  if (encoded.length > bytes.length) {
    status('Input exceeds 64 KB', 'error');
    return;
  }
  bytes.set(encoded);
  if (!eof) {
    append('> ' + value + '\n');
    activeRun.input += value + '\n';
  }
  input.value = '';
  setStage('running');
  status('Running WebAssembly', 'busy');
  Atomics.store(header, 1, encoded.length);
  Atomics.store(header, 0, eof ? 2 : 1);
  Atomics.notify(header, 0);
}

const color = name => {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  const hue = [258, 277, 218, 326, 185, 247][Math.abs(hash) % 6];
  return 'hsl(' + hue + ' 76% 79%)';
};
function renderGraph() {
  const root = zoom || profile?.tree;
  if (!root) return;
  const frames = document.createElement('div');
  frames.className = 'frames';
  let maxDepth = 0;
  function draw(node, depth, left, width) {
    if (width < 0.18) return;
    const frame = document.createElement('button');
    frame.className = 'frame';
    frame.style.cssText = 'left:' + left + '%;width:' + width + '%;bottom:' + depth * 29 + 'px;--frame:' + color(node.name);
    frame.textContent = node.name;
    const details = node.name + ' · ' + milliseconds(node.ms) + ' inclusive · ' + number.format(node.calls) + ' calls';
    frame.title = details;
    frame.setAttribute('aria-label', details);
    frame.onclick = () => {
      zoom = node === profile.tree ? null : node;
      renderGraph();
      $('graph').querySelector('button')?.focus({preventScroll: true});
    };
    frames.append(frame);
    maxDepth = Math.max(maxDepth, depth);
    const childTotal = node.children.reduce((sum, child) => sum + child.ms, 0);
    const scale = Math.max(node.ms, childTotal);
    let cursor = left;
    for (const child of node.children) {
      const portion = scale ? width * child.ms / scale : width / node.children.length;
      draw(child, depth + 1, cursor, portion);
      cursor += portion;
    }
  }
  draw(root, 0, 0, 100);
  frames.style.height = ((maxDepth + 1) * 29) + 'px';
  $('graph').replaceChildren(frames);
  $('graph').scrollTop = $('graph').scrollHeight;
  $('selection').textContent = zoom
    ? zoom.name + ' · ' + milliseconds(zoom.ms) + ' inclusive · ' + number.format(zoom.calls) + ' calls'
    : 'Frame width represents inclusive time. Click a frame to zoom.';
  $('reset').hidden = !zoom || visibleView !== 'flame';
}

const rows = [
  {id: 'time', title: 'Execution time', get: p => p.tree.ms, format: milliseconds, help: 'Milliseconds'},
  {id: 'calls', title: 'Function calls', get: p => p.calls, format: v => number.format(v), help: 'Instrumented entries'},
  {id: 'functions', title: 'Functions hit', get: p => p.functions, format: v => number.format(v), help: 'Unique functions'},
];
function percent(before, after) {
  if (before === after) return '0%';
  if (!before) return 'New';
  const delta = 100 * (after - before) / before;
  return (delta > 0 ? '+' : '') + delta.toFixed(1) + '%';
}
function summarize(root) {
  const stats = new Map();
  function visit(node) {
    if (node !== root) {
      const key = node.symbol || node.name;
      const item = stats.get(key) || {name: node.name, self: 0};
      item.self += Math.max(0, node.ms - node.children.reduce((sum, child) => sum + child.ms, 0));
      stats.set(key, item);
    }
    node.children.forEach(visit);
  }
  visit(root);
  return stats;
}
function cell(row, name, content) {
  const column = document.createElement(name);
  column.textContent = content;
  row.append(column);
}
function comparisonTable(headers, values) {
  const table = document.createElement('table');
  const head = table.createTHead().insertRow();
  headers.forEach(value => cell(head, 'th', value));
  const body = table.createTBody();
  values.forEach(values => {
    const row = body.insertRow();
    values.forEach(value => cell(row, 'td', value));
  });
  return table;
}
function renderComparison() {
  const view = $('comparison');
  view.replaceChildren();
  const description = document.createElement('p');
  view.append(description);
  if (!baseline || !profile) {
    description.textContent = !baseline ? 'Pin a completed run to create a baseline.' : 'Run your code to compare it with the pinned baseline.';
    return;
  }
  description.textContent = 'Pinned ' + new Date(baseline.timestamp).toLocaleString() + ' · -O' + baseline.optimization;
  const differences = [
    baseline.language !== profile.language && 'language',
    baseline.optimization !== profile.optimization && 'optimization',
    baseline.input !== profile.input && 'stdin',
  ].filter(Boolean);
  if (differences.length) description.append(' · Changed ' + differences.join(', '));
  view.append(comparisonTable(['Metric', 'Baseline', 'Current', 'Change'], rows.map(row => [
    row.title, row.format(row.get(baseline)), row.format(row.get(profile)), percent(row.get(baseline), row.get(profile)),
  ])));
  const before = summarize(baseline.tree);
  const after = summarize(profile.tree);
  const changes = [...new Set([...before.keys(), ...after.keys()])].map(symbol => {
    const previous = before.get(symbol);
    const current = after.get(symbol);
    return {name: (current || previous).name, before: previous?.self || 0, after: current?.self || 0};
  }).sort((a, b) => Math.abs(b.after - b.before) - Math.abs(a.after - a.before));
  if (changes.length) {
    const heading = document.createElement('h3');
    heading.textContent = 'Largest self-time changes';
    view.append(heading, comparisonTable(['Function', 'Baseline', 'Current', 'Change'], changes.slice(0, 12).map(item => [
      item.name, milliseconds(item.before), milliseconds(item.after), percent(item.before, item.after),
    ])));
  }
  const remove = document.createElement('button');
  remove.textContent = 'Remove baseline';
  remove.onclick = () => {
    baseline = null;
    saveLocal('stacklab.baseline.v1', null);
    renderProfile();
  };
  view.append(remove);
}
function renderProfile() {
  $('pin').disabled = !profile || Boolean(profile.error) || profile.exitCode !== 0;
  $('pin').textContent = baseline ? '◇  Replace baseline' : '◇  Pin baseline';
  for (const row of rows) {
    if (!profile) continue;
    const value = row.get(profile);
    const metricDelta = $(row.id + '-delta');
    $(row.id).textContent = row.format(value);
    metricDelta.textContent = baseline ? percent(row.get(baseline), value) + ' vs baseline' : row.help;
    metricDelta.className = baseline && row.id === 'time' ?
      (value < row.get(baseline) ? 'improved' : value > row.get(baseline) ? 'regressed' : '') : '';
  }
  if (profile) $('profile-meta').textContent = 'Run ' + profile.completed + ' · -O' + profile.optimization +
    ' · ' + (profile.bytes / 1024).toFixed(1) + ' KB Wasm · ' + milliseconds(profile.buildMs) + ' build';
  renderGraph();
  renderComparison();
}
function showView(view) {
  visibleView = view;
  $('flame-view').hidden = view !== 'flame';
  $('comparison').hidden = view !== 'compare';
  $('flame-tab').setAttribute('aria-pressed', String(view === 'flame'));
  $('compare-tab').setAttribute('aria-pressed', String(view === 'compare'));
  $('reset').hidden = !zoom || view !== 'flame';
}

editor.addEventListener('input', persistEditor);
editor.addEventListener('scroll', syncScroll);
editor.addEventListener('keydown', event => {
  if (event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
    event.preventDefault();
    editor.setRangeText('    ', editor.selectionStart, editor.selectionEnd, 'end');
    persistEditor();
  }
  if (event.key === 'Escape') editor.blur();
});
language.onchange = optimization.onchange = persistEditor;
$('example').onclick = () => { editor.value = examples[language.value]; persistEditor(); };
$('run').onclick = run;
$('clear').onclick = clearOutput;
$('stdin').onsubmit = event => { event.preventDefault(); sendInput(); };
$('eof').onclick = () => sendInput(true);
$('reset').onclick = () => { zoom = null; renderGraph(); };
$('flame-tab').onclick = () => showView('flame');
$('compare-tab').onclick = () => showView('compare');
$('pin').onclick = () => {
  baseline = profile;
  const persisted = saveLocal('stacklab.baseline.v1', baseline);
  status(persisted ? 'Baseline pinned' : 'Baseline pinned for this session');
  renderProfile();
  showView('compare');
};
document.addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    event.preventDefault();
    run();
  }
});

if (!readyForLiveInput) {
  input.placeholder = 'Queue input before running…';
  if ('serviceWorker' in navigator && self.isSecureContext) {
    navigator.serviceWorker.register('./isolation.js').then(() => {
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (stage === 'idle' && !sessionStorage.getItem('stacklab.isolation-reloaded')) {
          sessionStorage.setItem('stacklab.isolation-reloaded', '1');
          location.reload();
        }
      });
    }).catch(() => {});
  }
}
renderCode();
renderProfile();
