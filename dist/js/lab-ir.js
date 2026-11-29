const labNames = /@("(?:[^"\\]|\\.)*"|[-$.\w]+)\(/;
const pointerOperand = /^(.+?\*)\s+([%@](?:"(?:[^"\\]|\\.)*"|[-$.\w]+)|getelementptr .+|bitcast .+|inttoptr .+|null)$/;

function splitIROperands(text) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let quoted = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted && char === '\\') index++;
    else if (char === '"') quoted = !quoted;
    else if (!quoted && '([{<'.includes(char)) depth++;
    else if (!quoted && ')]}>'.includes(char)) depth--;
    else if (!quoted && !depth && char === ',') {
      parts.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts;
}


function llvmSourceLocations(ir, filename) {
  const metadata = new Map();
  for (const line of ir.split('\n')) {
    const entry = line.match(/^!(\d+) = (?:distinct )?!([A-Za-z]+)\((.*)\)$/);
    if (entry) metadata.set(entry[1], {kind: entry[2], fields: entry[3]});
  }
  function fileFor(id, visited = new Set()) {
    if (visited.has(id)) return null;
    visited.add(id);
    const item = metadata.get(id);
    if (!item) return null;
    if (item.kind === 'DIFile') return item.fields.match(/filename: "([^"]+)"/)?.[1];
    const parent = item.fields.match(/\bfile: !(\d+)/) || item.fields.match(/\bscope: !(\d+)/);
    return parent ? fileFor(parent[1], visited) : null;
  }
  function location(instruction) {
    const id = instruction.match(/!dbg !(\d+)/)?.[1];
    const item = metadata.get(id);
    if (item?.kind !== 'DILocation') return null;
    const scope = item.fields.match(/\bscope: !(\d+)/)?.[1];
    const file = fileFor(scope)?.split(/[\\/]/).at(-1);
    const line = Number(item.fields.match(/\bline: (\d+)/)?.[1]);
    if (file !== filename || !line) return null;
    return {line, column: Number(item.fields.match(/\bcolumn: (\d+)/)?.[1] || 1)};
  }
  location.functionFile = definition => fileFor(definition.match(/!dbg !(\d+)/)?.[1])?.split(/[\\/]/).at(-1);
  return location;
}

function instrumentLabIR(ir, filename, mode) {
  const locate = llvmSourceLocations(ir, filename);
  const sites = [];
  const functions = new Map();
  const lines = [];
  let symbol;
  let functionFile;
  let lastLine;
  let unsupported = 0;
  const declarations = mode === 'debug'
    ? ['declare void @__stacklab_point(i32)']
    : ['declare void @__stacklab_branch(i32, i32)', 'declare void @__stacklab_access(i32, i32, i32, i32)'];

  function addSite(kind, location) {
    const id = sites.length;
    sites.push({kind, function: simpleFunctionName(symbol), symbol, ...location});
    return id;
  }

  for (const line of ir.split('\n')) {
    if (line.startsWith('define ')) {
      symbol = line.match(labNames)?.[1]?.replace(/^"|"$/g, '');
      functionFile = locate.functionFile(line) === filename;
      lastLine = undefined;
    } else if (line === '}') symbol = undefined;
    if (!/^  \S/.test(line)) lastLine = undefined;
    const location = symbol && locate(line);
    if (location) {
      if (!functions.has(symbol)) functions.set(symbol, new Set());
      functions.get(symbol).add(location.line);
    }
    const instruction = line.match(/^  (?:%[^=]+ = )?([a-z][a-z0-9]*)\b(.*)$/);
    const code = instruction?.[1];
    const operands = instruction?.[2].trim();
    if (mode === 'debug' && location && location.line !== lastLine &&
        !['phi', 'landingpad', 'catchpad', 'cleanuppad'].includes(code) && code &&
        !line.includes('@llvm.dbg.') && !line.includes('musttail call')) {
      const id = addSite('line', location);
      lines.push('  call void @__stacklab_point(i32 ' + id + ')');
      lastLine = location.line;
    }
    if (mode === 'inspect' && symbol && (location || functionFile)) {
      if (code === 'br' && operands.startsWith('i1 ')) {
        const value = operands.match(/^i1 (.+?), label /)?.[1];
        if (value) {
          const id = addSite('branch', location);
          lines.push('  %stacklab.branch.' + id + ' = zext i1 ' + value + ' to i32',
            '  call void @__stacklab_branch(i32 ' + id + ', i32 %stacklab.branch.' + id + ')');
        } else unsupported++;
      }
      if (code === 'load' || code === 'store') {
        const [value, pointer] = splitIROperands(operands.replace(/^volatile /, ''));
        const parsed = pointer?.match(pointerOperand);
        const type = value.match(/^(i\d+|float|double)(?=\s|$)/)?.[1];
        const bits = Number(type?.match(/^i(\d+)$/)?.[1]);
        const pointerValue = code === 'load' ? value.endsWith('*') : /^\S+\*\s/.test(value);
        const size = bits ? Math.ceil(bits / 8) : type === 'float' ? 4 : type === 'double' ? 8 : pointerValue ? 4 : 0;
        lines.push(line);
        if (parsed && size && !parsed[1].includes('addrspace')) {
          const id = addSite(code, location);
          lines.push('  %stacklab.address.' + id + ' = ptrtoint ' + parsed[1] + ' ' + parsed[2] + ' to i32',
            '  call void @__stacklab_access(i32 ' + id + ', i32 %stacklab.address.' + id +
            ', i32 ' + size + ', i32 ' + Number(code === 'store') + ')');
        } else unsupported++;
        continue;
      }
      if (['switch', 'atomicrmw', 'cmpxchg'].includes(code) || /@llvm\.mem(?:cpy|move|set)\./.test(line)) unsupported++;
    }
    lines.push(line);
  }
  return {ir: lines.concat(declarations, '').join('\n'), sites, functions: [...functions].map(([symbol, lines]) => ({symbol, name: simpleFunctionName(symbol), lines: [...lines].sort((a, b) => a - b)})), unsupported};
}

function parseSourceAssembly(assembly, filename) {
  const functions = Object.create(null);
  const sourceFiles = new Set();
  let name;
  let current;
  for (const row of assembly.split('\n')) {
    const line = row.trim();
    const file = line.match(/^\.file\s+(\d+)\s+.*"([^"]+)"$/);
    if (file && file[2].split(/[\\/]/).at(-1) === filename) sourceFiles.add(file[1]);
    if (line.startsWith('.section')) {
      name = line.match(/^\.section\s+\.text\.([^,]+)/)?.[1];
      current = null;
      continue;
    }
    if (!name) continue;
    const location = line.match(/^\.loc\s+(\d+)\s+(\d+)\s+(\d+)/);
    if (location) {
      const fromSource = sourceFiles.has(location[1]) && Number(location[2]) > 0;
      current = fromSource ? {line: Number(location[2]), column: Number(location[3]) || 1, instructions: []} : null;
      if (current) (functions[name] ||= []).push(current);
      continue;
    }
    if (current && /^[a-z][\w.]*\b/.test(line)) current.instructions.push(line);
  }
  for (const name of Object.keys(functions)) functions[name] = functions[name].filter(group => group.instructions.length);
  return functions;
}
