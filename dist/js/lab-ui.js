const breakpoints = new Set();
let labRun;
let currentDebugLine = 0;
let assemblyLoad;
let assemblyVersion = 0;
let assemblyArtifact;
let labTab = 'branches';

const labAddress = address => address == null ? 'Unavailable' : '0x' + address.toString(16).padStart(8, '0');
const labValue = value => number.format(value);

function renderGutter(count) {
  const gutter = $('lines');
  if (gutter.childElementCount !== count) {
    const fragment = document.createDocumentFragment();
    for (let line = 1; line <= count; line++) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'gutter-line';
      button.dataset.line = line;
      button.textContent = line;
      button.tabIndex = -1;
      button.setAttribute('aria-label', 'Breakpoint on line ' + line);
      fragment.append(button);
    }
    gutter.replaceChildren(fragment);
  }
  for (const button of gutter.children) {
    const line = Number(button.dataset.line);
    button.classList.toggle('debug-current', currentDebugLine === line);
    button.setAttribute('aria-pressed', String(breakpoints.has(line)));
  }
}

function toggleBreakpoint(line) {
  if (!line || stage !== 'idle') return;
  if (breakpoints.has(line)) breakpoints.delete(line);
  else breakpoints.add(line);
  renderGutter($('lines').childElementCount);
}

function syncDebuggerLine() {
  const marker = $('debug-line');
  marker.hidden = !currentDebugLine;
  if (currentDebugLine) {
    marker.style.top = 'calc(.7rem + ' + (currentDebugLine - 1) + ' * 1.3776rem - ' + editor.scrollTop + 'px)';
  }
}

function showLabTab(tab) {
  labTab = tab;
  for (const button of $('lab-tabs').querySelectorAll('button')) {
    const isActive = button.dataset.labTab === tab;
    button.setAttribute('aria-pressed', String(isActive));
    $('lab-' + button.dataset.labTab).hidden = !isActive;
  }
  if (tab === 'assembly') loadAssembly();
}

function updateLabControls() {
  const debugging = labRun?.mode === 'debug' && stage !== 'idle';
  const paused = stage === 'debug-paused';
  $('run-debug').disabled = !readyForLiveInput || stage !== 'idle';
  $('run-inspect').disabled = stage !== 'idle';
  $('lab-example').disabled = stage !== 'idle';
  $('editor-breakpoint').disabled = stage !== 'idle';
  $('example').disabled = debugging;
  editor.readOnly = debugging;
  $('debug-controls').hidden = !debugging;
  $('debug-stop').disabled = !debugging;
  $('memory-form').hidden = !paused;
  for (const button of $('debug-controls').querySelectorAll('[data-step]')) button.disabled = !paused || labRun.pending;
  if (!paused) {
    currentDebugLine = 0;
    syncDebuggerLine();
    renderGutter($('lines').childElementCount);
  }
}

function startLabSession(mode) {
  if (mode === 'profile') {
    labRun = null;
    return {};
  }
  const debug = mode === 'debug';
  labRun = {
    mode, source: editor.value, sourceName: $('filename').textContent,
    shared: debug ? new Int32Array(new SharedArrayBuffer(12)) : null,
  };
  assemblyVersion++;
  assemblyArtifact = null;
  $('assembly-status').textContent = '';
  $('assembly-code').textContent = '';
  $('assembly-source').replaceChildren();
  $('assembly-guide').replaceChildren();
  $('assembly-function').replaceChildren();
  $('assembly-function').disabled = true;
  $('download-wat').disabled = true;
  $('debug-stack').replaceChildren();
  $('memory-layout').replaceChildren();
  $('memory-hex').hidden = true;
  $('lab-branches').replaceChildren();
  $('lab-cache').replaceChildren();
  $('lab-status').textContent = debug ? 'Building a source-level -O0 debug session…' : 'Building the instrumented program…';
  showLabTab(debug ? 'memory' : 'branches');
  if (!debug) $('low-level').scrollIntoView({block: 'start'});
  return {breakpoints: [...breakpoints], debugChannel: labRun.shared?.buffer};
}

function finishLabSession(message) {
  if (labRun && stage !== 'idle') $('lab-status').textContent = message;
}

function sourceLink(label, location, source = labRun?.source) {
  if (!location?.line) return label;
  const link = document.createElement('button');
  link.type = 'button';
  link.className = 'quiet';
  link.textContent = label;
  link.onclick = () => {
    if (source !== editor.value) {
      $('lab-status').textContent = 'Source changed since this build. Rerun to use these locations.';
      return;
    }
    goToEditorLine(location.line, location.column);
    $('source').scrollIntoView({block: 'nearest'});
  };
  return link;
}

function labTable(headers, rows) {
  const table = document.createElement('table');
  const head = table.createTHead().insertRow();
  for (const heading of headers) {
    const cell = document.createElement('th');
    cell.scope = 'col';
    cell.textContent = heading;
    head.append(cell);
  }
  const body = table.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    for (const value of row) tr.insertCell().append(value instanceof Node ? value : String(value));
  }
  const wrap = document.createElement('div');
  wrap.className = 'lab-tables';
  wrap.append(table);
  return wrap;
}

function labParagraph(text) {
  const p = document.createElement('p');
  p.textContent = text;
  return p;
}

function displayMemory(memory) {
  $('memory-layout').replaceChildren(
    labParagraph('Wasm linear memory: ' + labValue(memory.bytes) + ' bytes · ' + memory.pages + ' pages · grew by ' +
      (memory.pages - memory.initialPages) + ' pages. Each page is 64 KiB.'),
    labTable(['Region or symbol', 'Address'], [
      ['Static data start', labAddress(memory.dataStart)], ['Static data end', labAddress(memory.dataEnd)],
      ['Stack reservation', memory.stackLow === null ? 'Unavailable' : labAddress(memory.stackLow) + '–' + labAddress(memory.stackHigh)],
      ['Live stack pointer', labAddress(memory.stackPointer)], ['Heap base', labAddress(memory.heapStart)],
    ]),
    labParagraph('Addresses are offsets in Wasm linear memory. Wasm locals and engine-managed call frames are outside this view.')
  );
}

function displayTrace(report) {
  const {sites, branches, accesses, hits, misses, mispredictions, unsupported, recent} = report;
  const source = labRun.source;
  const label = row => row.function + (row.line ? ' · line ' + row.line : '');
  const branchRows = sites.filter(row => row.kind === 'branch').sort((a, b) => b.mispredictions - a.mispredictions);
  const cacheRows = sites.filter(row => row.kind !== 'branch').sort((a, b) => b.misses - a.misses);
  const coverage = 'User source scalar loads, stores, and conditional LLVM branches. Runtime libraries and unsupported operations are excluded.' +
    (unsupported ? ' ' + labValue(unsupported) + ' unsupported IR sites were skipped.' : '');
  $('lab-branches').replaceChildren(
    labParagraph(labValue(branches) + ' observed conditional branches · ' + labValue(mispredictions) + ' simulated mispredictions.'),
    labParagraph('Model: independent two-bit predictor per site, initially weakly fallthrough. ' + coverage),
    branchRows.length ? labTable(['Source site', 'Observed taken', 'Observed fallthrough', 'Simulated misses'],
      branchRows.map(row => [sourceLink(label(row), row, source), row.taken, row.fallthrough, row.mispredictions])) :
      labParagraph('No supported conditional branches executed. Optimization can remove branches or turn them into selects.')
  );
  $('lab-cache').replaceChildren(
    labParagraph(labValue(accesses) + ' observed accesses · ' + labValue(hits) + ' simulated line hits · ' + labValue(misses) + ' simulated line misses.'),
    labParagraph('Model: cold 32 KiB L1 data cache, 8-way, 64-byte lines, LRU, write allocation. One access can touch multiple lines. ' + coverage),
    cacheRows.length ? labTable(['Source site', 'Operation', 'Accesses', 'Model hits', 'Model misses'],
      cacheRows.map(row => [sourceLink(label(row), row, source), row.kind, row.accesses, row.hits, row.misses])) :
      labParagraph('No supported scalar loads or stores executed.'),
    labParagraph('Most recent accesses'),
    labTable(['Address', 'Operation', 'Bytes', 'Model hits', 'Model misses'],
      recent.map(row => [labAddress(row.address), row.write ? 'Write' : 'Read', row.size, row.hits, row.misses]))
  );
}

function loadWabt() {
  if (!assemblyLoad) {
    assemblyLoad = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = './vendor/wabt.js';
      script.onload = () => WabtModule().then(resolve, reject);
      script.onerror = () => reject(new Error('Could not load the Wasm disassembler.'));
      document.head.append(script);
    }).catch(error => {
      assemblyLoad = null;
      throw error;
    });
  }
  return assemblyLoad;
}

function watFunctionRows(wat, functions) {
  const bySymbol = new Map();
  for (const fn of functions) bySymbol.set(fn.symbol, fn);
  const chunks = wat.split(/(?=\n  \((?:func|table|memory|global|export|start|elem|data|tag)(?=[ \n]))/);
  const result = [];
  for (const text of chunks) {
    const name = text.match(/^\n  \(func \$([^\s)]+)/)?.[1];
    if (!name) continue;
    const candidates = functions.filter(fn => name.startsWith(fn.name.replace(/[^a-z0-9_$]/gi, '_') + '_'));
    const identity = bySymbol.get(name) || (name === '__original_main' ? bySymbol.get('main') :
      (candidates.length === 1 ? candidates[0] : undefined));
    result.push({name, identity, text: text.trim()});
  }
  return result;
}

async function loadAssembly() {
  const artifact = assemblyArtifact;
  if (!artifact || artifact.wat || artifact.loading) return;
  const version = assemblyVersion;
  artifact.loading = true;
  $('assembly-status').textContent = 'Disassembling the linked Wasm module…';
  try {
    const wabt = await loadWabt();
    if (version !== assemblyVersion) return;
    const module = wabt.readWasm(artifact.binary, {readDebugNames: true});
    try {
      module.generateNames();
      module.applyNames();
      artifact.wat = module.toText({foldExprs: false, inlineExport: false});
    } finally {
      module.destroy();
    }
    artifact.rows = watFunctionRows(artifact.wat, artifact.functions);
    const select = $('assembly-function');
    const authored = document.createElement('optgroup');
    const runtime = document.createElement('optgroup');
    authored.label = 'User source';
    runtime.label = 'Generated and runtime';
    artifact.rows.forEach((row, index) => {
      const group = row.identity ? authored : runtime;
      group.append(new Option(row.name === '__original_main' ? 'main · body' : row.identity?.name || row.name, String(index)));
    });
    select.replaceChildren(authored, runtime);
    const main = artifact.rows.findIndex(row => row.name === '__original_main');
    const userFunction = artifact.rows.findIndex(row => row.identity);
    select.value = String(main >= 0 ? main : Math.max(0, userFunction));
    select.disabled = !artifact.rows.length;
    $('download-wat').disabled = false;
    $('assembly-status').textContent = 'Linked Wasm · ' + (artifact.mode === 'debug' ? 'debug' : 'inspection') +
      ' -O' + artifact.optimization + ' · matching build before tracing and debug hooks.';
    renderAssemblyFunction();
  } catch (error) {
    if (version === assemblyVersion) $('assembly-status').textContent = error.message;
  } finally {
    artifact.loading = false;
  }
}

function renderAssemblyFunction() {
  const artifact = assemblyArtifact;
  const row = artifact?.rows?.[Number($('assembly-function').value)];
  if (!row) return;
  const groups = artifact.sourceAssembly?.[row.name] || artifact.sourceAssembly?.[row.identity?.symbol];
  const showGroups = $('assembly-view').value === 'source' && groups?.length;
  $('assembly-code').textContent = showGroups ? groups.map(group =>
    ';; Source line ' + group.line + '\n' + group.instructions.join('\n')).join('\n\n') : row.text;
  const source = $('assembly-source');
  source.replaceChildren();
  if (row.identity?.lines.length) {
    source.append(showGroups ? 'Compiler assembly grouped by source line:' : 'Source lines in this function:');
    for (const line of row.identity.lines) source.append(sourceLink('Line ' + line, {line}, artifact.source));
  }
  const hints = [
    [/\bcall(?:_indirect)?\b/, 'call transfers control to another function.'],
    [/\b(?:if|br_if|br_table)\b/, 'Conditional control flow selects a path.'],
    [/\b[a-z0-9]+\.(?:load|store)\b/, 'Loads and stores access Wasm linear memory.'],
    [/\bglobal\.(?:get|set)\b/, 'Global operations read or update a module global, such as the stack pointer.'],
  ];
  $('assembly-guide').replaceChildren(...hints.filter(([pattern]) => pattern.test(row.text)).map(([, text]) => labParagraph(text)));
}

function sendDebugCommand(command, args = []) {
  if (stage !== 'debug-paused' || labRun.pending) return;
  labRun.pending = true;
  updateLabControls();
  $('memory-form').querySelector('button').disabled = true;
  args.forEach((value, index) => Atomics.store(labRun.shared, index + 1, value));
  Atomics.store(labRun.shared, 0, debugCommand[command]);
  Atomics.notify(labRun.shared, 0);
}

function displayBytes(message) {
  const view = $('memory-hex');
  view.hidden = false;
  if (message.error) {
    view.textContent = message.error;
    return;
  }
  const rows = [];
  for (let i = 0; i < message.bytes.length; i += 16) {
    const values = message.bytes.slice(i, i + 16);
    const hex = values.map(value => value.toString(16).padStart(2, '0')).join(' ');
    const ascii = values.map(value => value >= 32 && value <= 126 ? String.fromCharCode(value) : '.').join('');
    rows.push(labAddress(message.offset + i) + '  ' + hex.padEnd(47) + '  ' + ascii);
  }
  view.textContent = rows.join('\n');
}

function receiveLab(message) {
  if (!labRun || activeRun?.mode === 'profile') return;
  if (message.type === 'lab-ready' || message.type === 'lab-result') {
    displayMemory(message.memory);
    if (message.assembly && !assemblyArtifact) {
      assemblyArtifact = {...message, binary: message.assembly, source: labRun.source};
      if (labTab === 'assembly') loadAssembly();
    }
  }
  if (message.type === 'lab-ready' && labRun.mode === 'debug') {
    const available = new Set(message.lines);
    const unresolved = [...breakpoints].filter(line => !available.has(line));
    labRun.breakpointNote = unresolved.length ? ' No executable code on breakpoint lines ' + unresolved.join(', ') + '.' : '';
  }
  if (message.type === 'inspect-progress') $('lab-status').textContent = message.partial
    ? 'Trace capped at 1,000,000 events. Program still running.' : labValue(message.events) + ' events collected…';
  if (message.type === 'lab-result' && message.report) {
    displayTrace(message.report);
    $('lab-status').textContent = labValue(message.report.events) + ' observed events' +
      (message.report.partial ? ' · partial, trace limit reached.' : '.') + (message.error ? ' Runtime stopped before completion.' : '');
  }
  if (message.type === 'debug-paused') {
    labRun.pending = false;
    $('memory-form').querySelector('button').disabled = false;
    currentDebugLine = message.site.line;
    setStage('debug-paused');
    status('Paused on line ' + message.site.line, 'busy');
    $('lab-status').textContent = 'Paused in ' + message.site.function + ' at line ' + message.site.line + '.' + labRun.breakpointNote;
    $('debug-stack').replaceChildren(...message.stack.map(row => sourceLink(row.name + (row.line ? ' · line ' + row.line : ''), row)));
    displayMemory(message.memory);
    renderGutter($('lines').childElementCount);
    centerEditorOffset(editor.value.split('\n').slice(0, message.site.line - 1).reduce((sum, line) => sum + line.length + 1, 0));
  }
  if (message.type === 'debug-memory') {
    labRun.pending = false;
    $('memory-form').querySelector('button').disabled = false;
    displayBytes(message);
    updateLabControls();
  }
  if (message.type === 'running' && labRun.mode === 'debug') $('lab-status').textContent = 'Debugger running.' + (labRun.breakpointNote || '');
  if (message.type === 'waiting') $('lab-status').textContent = 'Program waiting for input in Console.';
  if (message.type === 'failed') finishLabSession('Build failed. See compiler output in Console.');
  if (message.type === 'complete' && labRun.mode === 'debug') finishLabSession(message.error ? 'Debug session trapped.' : 'Debug session ended.');
}

function teachingExample(name) {
  if (name === 'predictable' || name === 'alternating') {
    return '#include <stdio.h>\n\nvolatile unsigned result;\n\nint main(void) {\n    for (unsigned i = 0; i < 128; ++i) {\n        volatile unsigned condition = ' + (name === 'predictable' ? 'i < 112' : 'i & 1') +
      ';\n        if (condition)\n            result += i;\n        else\n            result -= i;\n    }\n    printf("%u\\n", result);\n    return 0;\n}\n';
  }
  const address = name === 'sequential' ? 'i' : '((i % 16) * 1024 + i / 16)';
  return '#include <stdio.h>\n\nvolatile unsigned data[16384];\n\nint main(void) {\n    unsigned total = 0;\n    for (unsigned i = 0; i < 16384; ++i)\n        total += data[' + address + '];\n    printf("%u\\n", total);\n    return 0;\n}\n';
}

function setupLab() {
  $('debug-unavailable').hidden = readyForLiveInput;
  $('run-inspect').onclick = () => run('inspect');
  $('run-debug').onclick = () => run('debug');
  $('debug-stop').onclick = () => stop();
  $('debug-inspect-memory').onclick = () => {
    showLabTab('memory');
    $('low-level').scrollIntoView({block: 'start'});
  };
  $('lines').onclick = event => toggleBreakpoint(Number(event.target.dataset.line));
  $('editor-breakpoint').onclick = () => {
    const line = editor.value.slice(0, editor.selectionStart).split('\n').length;
    toggleBreakpoint(line);
    $('lab-status').textContent = 'Breakpoint ' + (breakpoints.has(line) ? 'set' : 'cleared') + ' on line ' + line + '.';
  };
  $('lab-tabs').onclick = event => {
    if (event.target.dataset.labTab) showLabTab(event.target.dataset.labTab);
  };
  $('debug-controls').onclick = event => {
    if (event.target.dataset.step) sendDebugCommand(event.target.dataset.step);
  };
  $('memory-form').onsubmit = event => {
    event.preventDefault();
    const raw = $('memory-start').value.trim();
    const offset = /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(raw) ? Number(raw) : NaN;
    const length = Number($('memory-length').value);
    if (!Number.isInteger(offset) || offset < 0 || offset > 0xffffffff) {
      displayBytes({error: 'Enter a decimal or hexadecimal Wasm address.'});
      return;
    }
    sendDebugCommand('memory', [offset, length]);
  };
  $('assembly-function').onchange = $('assembly-view').onchange = renderAssemblyFunction;
  $('download-wat').onclick = () => {
    const href = URL.createObjectURL(new Blob([assemblyArtifact.wat], {type: 'text/plain'}));
    const link = document.createElement('a');
    link.href = href;
    link.download = 'stacklab.wat';
    link.click();
    setTimeout(() => URL.revokeObjectURL(href), 1000);
  };
  $('lab-example').onchange = event => {
    if (!event.target.value) return;
    editor.value = teachingExample(event.target.value);
    optimization.value = '0';
    breakpoints.clear();
    event.target.value = '';
    persistEditor();
    $('lab-status').textContent = 'Example loaded at -O0. Run & inspect to see its branch and memory behavior.';
  };
  const marker = document.createElement('div');
  marker.id = 'debug-line';
  marker.hidden = true;
  marker.setAttribute('aria-hidden', 'true');
  $('active-line').after(marker);
  updateLabControls();
}
