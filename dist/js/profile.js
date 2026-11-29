function instrumentIR(ir) {
  const names = new Map();
  let id = 0;
  let entry = false;
  const lines = [];
  for (const line of ir.split('\n')) {
    if (line.startsWith('define ')) {
      const identity = line.match(/@("(?:[^"\\]|\\.)*"|[-$.\w]+)\(/)?.[1];
      if (!identity) throw new Error('Could not identify an LLVM function');
      id++;
      const name = identity.replace(/^"|"$/g, '');
      names.set(id, {symbol: name, name: simpleFunctionName(name)});
      entry = true;
    } else if (entry && /^  \S/.test(line)) {
      lines.push(`  call void @__stacklab_enter(i32 ${id})`);
      entry = false;
    }
    if (/^  ret\b/.test(line)) lines.push(`  call void @__stacklab_exit(i32 ${id})`);
    // A mandatory tail call requires the return to immediately follow it.
    lines.push(line.replace(/^(  (?:%[-$.\w]+ = )?)musttail call /, '$1tail call '));
  }
  lines.push('declare void @__stacklab_enter(i32)', 'declare void @__stacklab_exit(i32)', '');
  return {instrumented: lines.join('\n'), names};
}

function simpleFunctionName(name) {
  if (!name.startsWith('_Z') || name.startsWith('_ZN')) return name;
  const parsed = name.slice(2).match(/^(\d+)([a-zA-Z_][a-zA-Z_0-9]*)/);
  return parsed ? parsed[2].slice(0, Number(parsed[1])) : name;
}

function makeProfiler(names) {
  const node = name => ({name, calls: 0, ms: 0, children: new Map()});
  const root = node('Program');
  const stack = [];
  const unique = new Set();
  let hiddenDepth = 0;
  let nodes = 1;
  let calls = 0;
  let omittedCalls = 0;
  let started;
  let waitingSince;
  let waitMs = 0;

  const now = () => performance.now() - waitMs;
  function enter(slot) {
    calls++;
    unique.add(slot);
    if (hiddenDepth || stack.length >= 64) {
      omittedCalls++;
      hiddenDepth++;
      return;
    }
    const parent = stack.at(-1)?.frame || root;
    if (!parent.children.has(slot)) {
      if (nodes >= 8000) {
        omittedCalls++;
        hiddenDepth++;
        return;
      }
      const identity = names.get(slot) || {name: `function #${slot}`};
      parent.children.set(slot, {...node(identity.name), symbol: identity.symbol});
      nodes++;
    }
    const frame = parent.children.get(slot);
    frame.calls++;
    stack.push({slot, frame, start: now()});
  }

  function exit(slot) {
    if (hiddenDepth) {
      hiddenDepth--;
      return;
    }
    if (stack.at(-1)?.slot === slot) closeFrame(now());
  }

  function closeFrame(end) {
    const {frame, start} = stack.pop();
    const duration = end - start;
    frame.ms += duration;
    frame.maxMs = Math.max(frame.maxMs || 0, duration);
  }

  function serialize(frame) {
    return {...frame, children: [...frame.children.values()].map(serialize)};
  }
  return {
    start() { started = now(); },
    pause() { waitingSince = performance.now(); },
    resume() { waitMs += performance.now() - waitingSince; },
    enter,
    exit,
    finish() {
      const end = now();
      while (stack.length) closeFrame(end);
      root.ms = end - started;
      root.calls = 1;
      return {tree: serialize(root), calls, functions: unique.size, waitMs, omittedCalls};
    },
  };
}
