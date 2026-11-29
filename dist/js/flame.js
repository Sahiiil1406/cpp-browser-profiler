function selfTime(node) {
  const childrenTime = node.children.reduce((total, child) => total + child.ms, 0);
  return Math.max(0, node.ms - childrenTime);
}

function indexCallTree(root) {
  const records = new Map();
  function visit(node, parent) {
    const record = {node, parent, self: selfTime(node), calls: node === root ? 0 : node.calls};
    records.set(node, record);
    for (const child of node.children) record.calls += visit(child, record).calls;
    return record;
  }
  visit(root, null);
  return records;
}

function frameHue(node) {
  let hash = 0;
  for (const char of node.symbol || node.name) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return [12, 35, 48, 356, 327, 21][Math.abs(hash) % 6];
}

function pathTo(record) {
  const path = [];
  while (record) {
    path.unshift(record);
    record = record.parent;
  }
  return path;
}

function callDuration(ms) {
  if (ms === 0) return '0 ms';
  if (ms < .001) return (ms * 1000000).toFixed(0) + ' ns';
  if (ms < 1) return (ms * 1000).toFixed(1) + ' µs';
  return milliseconds(ms);
}

function showFrame(record) {
  const {node, self} = record;
  const title = document.createElement('strong');
  title.className = 'frame-title';
  title.textContent = node.name;
  title.title = node.symbol || node.name;
  const data = document.createElement('dl');
  data.className = 'frame-data';
  const measurement = [
    ['Inclusive', milliseconds(node.ms)],
    ['Self', milliseconds(self)],
    ['Share of run', profile.tree.ms ? (100 * node.ms / profile.tree.ms).toFixed(1) + '%' : '—'],
    ['Frame calls', record.parent ? number.format(node.calls) : '—'],
  ];
  if (record.parent && node.calls) {
    measurement.push(['Mean / call', callDuration(node.ms / node.calls)]);
    if (Number.isFinite(node.maxMs)) measurement.push(['Max / call', callDuration(node.maxMs)]);
  }
  for (const [label, value] of measurement) {
    const entry = document.createElement('div');
    const term = document.createElement('dt');
    term.textContent = label;
    const definition = document.createElement('dd');
    definition.textContent = value;
    entry.append(term, definition);
    data.append(entry);
  }
  $('selection').replaceChildren(title, data);
}

function zoomTo(node) {
  zoom = node === profile.tree ? null : node;
  renderGraph();
  const button = $('stack-path').querySelector('[aria-current="location"]');
  button?.focus({preventScroll: true});
}

function showStackPath(record) {
  const path = $('stack-path');
  path.replaceChildren();
  for (const step of pathTo(record)) {
    if (path.childElementCount) {
      const separator = document.createElement('span');
      separator.textContent = '›';
      separator.setAttribute('aria-hidden', 'true');
      path.append(separator);
    }
    const button = document.createElement('button');
    button.className = 'quiet';
    button.textContent = step.node.name;
    button.title = step.node.symbol || step.node.name;
    if (step === record) button.setAttribute('aria-current', 'location');
    button.onclick = () => zoomTo(step.node);
    path.append(button);
  }
  path.scrollLeft = path.scrollWidth;
}

function showFunctionTable(records, matches, query) {
  const view = $('function-list');
  let values;
  if (query) {
    values = [...matches].map(record => ({
      record, self: record.self, calls: record.node.calls,
      label: pathTo(record).map(item => item.node.name).join(' › '),
    }));
  } else {
    const functions = new Map();
    for (const record of records.values()) {
      if (!record.parent) continue;
      const key = record.node.symbol || record.node.name;
      const item = functions.get(key) || {record, self: 0, calls: 0, label: record.node.name};
      if (record.self > item.record.self) item.record = record;
      item.self += record.self;
      item.calls += record.node.calls;
      functions.set(key, item);
    }
    values = [...functions.values()];
  }
  values.sort((a, b) => b.self - a.self || b.calls - a.calls);
  $('functions-heading').textContent = query ? 'Matching call paths' : 'Functions by self time';
  $('result-count').textContent = number.format(values.length) + (query ? ' matches' : ' functions');
  view.replaceChildren();
  if (!values.length) {
    const message = document.createElement('p');
    message.textContent = query ? 'No frames match this search.' : 'No instrumented functions were recorded.';
    view.append(message);
    return;
  }
  const table = comparisonTable([query ? 'Call path' : 'Function', 'Self time', 'Calls'], []);
  const body = table.tBodies[0];
  for (const value of values) {
    const row = body.insertRow();
    const button = document.createElement('button');
    button.className = 'quiet';
    button.textContent = value.label;
    button.title = value.record.node.symbol || value.label;
    button.onclick = () => zoomTo(value.record.node);
    row.insertCell().append(button);
    cell(row, 'td', milliseconds(value.self));
    cell(row, 'td', number.format(value.calls));
  }
  view.append(table);
}

let indexedProfile;
let indexedTree;
let tableQuery;

function renderGraph() {
  const root = zoom || profile?.tree;
  if (!root) return;

  const query = $('frame-search').value.trim().toLowerCase();
  const newProfile = indexedProfile !== profile;
  if (newProfile) {
    indexedProfile = profile;
    indexedTree = indexCallTree(profile.tree);
  }
  const records = indexedTree;
  const current = records.get(root);
  const matches = new Set([...records.values()].filter(({node}) => query &&
    (node.name.toLowerCase().includes(query) || node.symbol?.toLowerCase().includes(query))));
  const byCalls = $('weight').value === 'calls';
  const measure = byCalls ? record => record.calls : record => record.node.ms;
  const frames = document.createElement('div');
  frames.className = 'frames';
  let maxDepth = 0;
  function draw(record, depth, left, width) {
    if (width < .16) return;
    const {node} = record;
    const frame = document.createElement('button');
    frame.className = 'frame';
    frame.classList.toggle('dimmed', Boolean(query) && !matches.has(record));
    frame.style.left = left + '%';
    frame.style.width = width + '%';
    frame.style.bottom = depth * 1.75 + 'rem';
    frame.style.setProperty('--frame', frameHue(node));
    frame.textContent = node.name;
    const details = node.name + ' · ' + milliseconds(node.ms) + ' inclusive · ' + milliseconds(record.self) +
      ' self' + (record.parent ? ' · ' + number.format(node.calls) + ' calls' : '');
    frame.title = details;
    frame.setAttribute('aria-label', details);
    frame.onpointerenter = frame.onfocus = () => showFrame(record);
    frame.onpointerleave = () => {
      if (document.activeElement !== frame) showFrame(current);
    };
    frame.onblur = () => showFrame(current);
    frame.onclick = () => zoomTo(node);
    frames.append(frame);
    maxDepth = Math.max(maxDepth, depth);

    const children = node.children.map(child => records.get(child));
    const childTotal = children.reduce((sum, child) => sum + measure(child), 0);
    const scale = Math.max(measure(record), childTotal);
    let cursor = left;
    for (const child of children) {
      const portion = scale ? width * measure(child) / scale : 0;
      draw(child, depth + 1, cursor, portion);
      cursor += portion;
    }
  }
  draw(current, 0, 0, 100);
  frames.style.height = (maxDepth + 1) * 1.75 + .18 + 'rem';
  $('graph').replaceChildren(frames);
  $('graph').scrollTop = $('graph').scrollHeight;

  const labels = Array.from({length: 5}, (_, tick) => {
    const marker = document.createElement('span');
    const value = measure(current) * tick / 4;
    marker.textContent = byCalls ? number.format(Math.round(value)) : milliseconds(value);
    return marker;
  });
  $('scale').replaceChildren(...labels);
  $('scale').setAttribute('aria-label', byCalls ? 'Subtree function calls' : 'Cumulative inclusive time');
  for (const id of ['stack-explorer', 'scale', 'selection', 'functions-panel']) $(id).hidden = false;
  for (const id of ['frame-search', 'weight']) $(id).disabled = false;
  $('reset').hidden = !zoom;
  showStackPath(current);
  showFrame(current);
  if (newProfile || query !== tableQuery) {
    showFunctionTable(records, matches, query);
    tableQuery = query;
  }
}
