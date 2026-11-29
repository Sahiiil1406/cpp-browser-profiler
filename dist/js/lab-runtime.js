const traceLimit = 1_000_000;
const wasmPage = 65536;
const stackReservation = 1048576;
const debugCommand = {continue: 1, into: 2, over: 3, out: 4, memory: 5};

function makeTrace(sites, notify = () => {}, limit = traceLimit) {
  const records = new Map();
  const sets = Array.from({length: 64}, () => []);
  const recent = [];
  let events = 0;
  let partial = false;
  let hits = 0;
  let misses = 0;
  let mispredictions = 0;
  let branches = 0;
  let accesses = 0;

  function record(id) {
    if (events === limit) {
      if (!partial) notify(events, true);
      partial = true;
      return null;
    }
    events++;
    if (events % 50_000 === 0) notify(events, false);
    if (!records.has(id)) records.set(id, {
      ...sites[id], predictor: 1, taken: 0, fallthrough: 0, mispredictions: 0, accesses: 0, hits: 0, misses: 0,
    });
    return records.get(id);
  }
  return {
    branch(id, outcome) {
      const row = record(id);
      if (!row) return;
      branches++;
      if (Boolean(outcome) !== (row.predictor >= 2)) {
        row.mispredictions++;
        mispredictions++;
      }
      if (outcome) {
        row.taken++;
        row.predictor = Math.min(3, row.predictor + 1);
      } else {
        row.fallthrough++;
        row.predictor = Math.max(0, row.predictor - 1);
      }
    },
    access(id, pointer, size, write) {
      const row = record(id);
      if (!row) return;
      accesses++;
      row.accesses++;
      const address = pointer >>> 0;
      const first = Math.floor(address / 64);
      const last = Math.floor((address + size - 1) / 64);
      let accessHits = 0;
      for (let line = first; line <= last; line++) {
        const set = sets[line % sets.length];
        const index = set.indexOf(line);
        if (index >= 0) {
          hits++;
          row.hits++;
          accessHits++;
          set.splice(index, 1);
        } else {
          misses++;
          row.misses++;
          if (set.length === 8) set.shift();
        }
        set.push(line);
      }
      recent[(accesses - 1) % 64] = {id, address, size, write: Boolean(write), hits: accessHits, misses: last - first + 1 - accessHits};
    },
    result() {
      const start = accesses > 64 ? accesses % 64 : 0;
      return {
        events, partial, hits, misses, mispredictions, branches, accesses,
        recent: recent.slice(start).concat(recent.slice(0, start)),
        sites: [...records].map(([id, row]) => ({id, ...row})),
      };
    },
  };
}

function memoryLayout(exports, initialPages) {
  const symbol = name => {
    const value = exports[name]?.value;
    return Number.isInteger(value) ? value >>> 0 : null;
  };
  const bytes = exports.memory.buffer.byteLength;
  const dataEnd = symbol('__data_end');
  const heapStart = symbol('__heap_base');
  // This toolchain places the 16-byte-aligned stack between data and heap.
  const stackLow = dataEnd === null ? null : Math.ceil(dataEnd / 16) * 16;
  const verifiedStack = stackLow !== null && stackLow + stackReservation === heapStart;
  return {
    bytes, initialPages, pages: bytes / wasmPage,
    dataStart: symbol('__global_base'), dataEnd,
    heapStart, stackPointer: symbol('__stack_pointer'),
    stackLow: symbol('__stack_low') ?? (verifiedStack ? stackLow : null),
    stackHigh: symbol('__stack_high') ?? (verifiedStack ? heapStart : null),
  };
}

function readDebugMemory(memory, offset, length) {
  if (!Number.isSafeInteger(offset) || !Number.isInteger(length) ||
      offset < 0 || length < 1 || length > 256 || offset > memory.buffer.byteLength - length) {
    return {error: 'Enter an address and 1–256 bytes inside the current linear memory.'};
  }
  return {offset, bytes: Array.from(new Uint8Array(memory.buffer, offset, length))};
}

function makeDebugger({sites, names, breakpoints, channel, emit, layout, memory}) {
  const shared = new Int32Array(channel);
  const stack = [];
  const lines = new Set(breakpoints);
  let mode = 'into';
  let origin;
  let last;

  function point(id) {
    const site = sites[id];
    const top = stack.at(-1);
    if (!top) return;
    top.line = site.line;
    top.column = site.column;
    const depth = stack.length;
    const key = [depth, site.function, site.line].join(':');
    const different = key !== last;
    const breakpoint = lines.has(site.line) && different;
    last = key;
    if (!breakpoint && (mode === 'continue' || !different ||
      (mode === 'over' && depth > origin) || (mode === 'out' && depth >= origin))) return;

    Atomics.store(shared, 0, 0);
    emit('debug-paused', {site, stack: stack.map(frame => ({...frame})).reverse(), memory: layout()});
    for (;;) {
      Atomics.wait(shared, 0, 0);
      const command = Atomics.exchange(shared, 0, 0);
      if (command === debugCommand.memory) {
        emit('debug-memory', readDebugMemory(memory(), Atomics.load(shared, 1) >>> 0, Atomics.load(shared, 2)));
        continue;
      }
      mode = Object.keys(debugCommand).find(key => debugCommand[key] === command) || 'continue';
      origin = depth;
      emit('running');
      return;
    }
  }
  return {
    point,
    enter(id) { stack.push({name: names.get(id)?.name || 'Function'}); },
    exit() { stack.pop(); last = null; },
  };
}
