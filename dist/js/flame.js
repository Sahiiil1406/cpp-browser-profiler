function selfTime(node) {
  const childrenTime = node.children.reduce((total, child) => total + child.ms, 0);
  return Math.max(0, node.ms - childrenTime);
}

function indexCallTree(root) {
  const records = new Map();
  function visit(node, parent) {
    const record = {node, parent, self: selfTime(node), calls: node === root ? 0 : node.calls};
    records.set(node, record);
    record.children = node.children.map(child => visit(child, record)).sort((a, b) =>
      a.node.name.localeCompare(b.node.name) || (a.node.symbol || '').localeCompare(b.node.symbol || ''));
    record.time = record.self;
    record.smallestDescendant = Infinity;
    for (const child of record.children) {
      record.calls += child.calls;
      record.time += child.time;
      record.smallestDescendant = Math.min(record.smallestDescendant, child.time, child.smallestDescendant);
    }
    return record;
  }
  visit(root, null);
  return records;
}

function chooseFrameMetric(record, preference, plotWidth) {
  if (preference !== 'auto') return preference;
  const smallestWidth = record.time ? plotWidth * record.smallestDescendant / record.time : 0;
  return record.calls && smallestWidth < 24 ? 'calls' : 'time';
}

// Partition exclusive stack weights into stable, contiguous frame intervals.
function layoutFlameGraph(root, metric, matches) {
  const total = root[metric];
  const frames = [];
  let maxDepth = 0;
  let matchedWeight = 0;

  function visit(record, depth, start, ancestorMatched = false) {
    const width = record[metric];
    if (!width) return;
    const matched = matches.has(record);
    if (matched && !ancestorMatched) matchedWeight += width;
    frames.push({record, depth, start: start / total, width: width / total, matched});
    maxDepth = Math.max(maxDepth, depth);
    let cursor = start;
    for (const child of record.children) {
      visit(child, depth + 1, cursor, ancestorMatched || matched);
      cursor += child[metric];
    }
  }

  if (total) visit(root, 0, 0);
  return {frames, maxDepth, total, matchedWeight};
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
let displayedMetric;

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
  const graph = $('graph');
  const preference = $('weight').value;
  const metric = chooseFrameMetric(current, preference, graph.clientWidth || 600);
  displayedMetric = metric;
  const {frames, maxDepth, total, matchedWeight} = layoutFlameGraph(current, metric, matches);
  const plot = document.createElement('div');
  plot.className = 'frames';
  const fragment = document.createDocumentFragment();
  for (const {record, depth, start, width, matched} of frames) {
    const {node} = record;
    const frame = document.createElement('button');
    frame.className = 'frame';
    frame.classList.toggle('dimmed', Boolean(query) && !matched);
    frame.classList.toggle('match', matched);
    frame.style.left = start * 100 + '%';
    frame.style.width = width * 100 + '%';
    frame.style.bottom = depth * 1.75 + 'rem';
    frame.style.setProperty('--frame', frameHue(node));
    const label = document.createElement('span');
    label.textContent = node.name;
    frame.append(label);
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
    fragment.append(frame);
  }
  plot.append(fragment);
  plot.style.height = (maxDepth + 1) * 1.75 + .18 + 'rem';
  graph.replaceChildren(plot);
  graph.scrollTop = graph.scrollHeight;

  const labels = Array.from({length: 5}, (_, tick) => {
    const marker = document.createElement('span');
    const value = total * tick / 4;
    marker.textContent = metric === 'calls' ? number.format(Math.round(value)) : milliseconds(value);
    return marker;
  });
  $('scale').replaceChildren(...labels);
  $('scale').setAttribute('aria-label', metric === 'calls' ? 'Recorded subtree calls' : 'Cumulative stack weight');

  const notes = [];
  if (!current.calls) notes.push('No function entries were recorded in this view.');
  if (preference === 'auto' && metric === 'calls') {
    notes.push('Auto is showing recorded calls so very short functions stay visible.');
  } else if (metric === 'time' && current.smallestDescendant === 0) {
    notes.push('Use Width · Calls to see frames with zero measured time.');
  }
  if (query && total) notes.push('Matches cover ' + (100 * matchedWeight / total).toFixed(1) +
    '% of ' + (metric === 'calls' ? 'recorded calls' : 'measured time') + ' in this view.');
  $('graph-note').textContent = notes.join(' ');
  $('graph-note').hidden = !notes.length;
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

function observeFlameGraph() {
  // Re-evaluate Auto when the available plot width changes.
  new ResizeObserver(() => {
    if (!indexedTree || $('weight').value !== 'auto') return;
    const width = $('graph').clientWidth;
    if (width && chooseFrameMetric(indexedTree.get(zoom || profile.tree), 'auto', width) !== displayedMetric) {
      renderGraph();
    }
  }).observe($('graph'));
}
