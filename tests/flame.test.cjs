const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {test} = require('node:test');

const flame = fs.readFileSync(path.join(__dirname, '../dist/js/flame.js'), 'utf8');
const {indexCallTree, layoutFlameGraph, chooseFrameMetric} = vm.runInNewContext(
  flame + '\n({indexCallTree, layoutFlameGraph, chooseFrameMetric})'
);

const frame = (name, calls, ms, children = []) => ({name, calls, ms, children});

test('frames use stable, contiguous cumulative weights and reserve parent self time', () => {
  const work = frame('work', 2, 3);
  const branch = frame('alpha', 1, 5, [work]);
  const leaf = frame('zeta', 3, 4);
  const root = frame('Program', 1, 10, [leaf, branch]);
  const records = indexCallTree(root);
  const matches = new Set([records.get(branch), records.get(work)]);
  const layout = layoutFlameGraph(records.get(root), 'time', matches);

  assert.equal(layout.total, 10);
  assert.equal(layout.matchedWeight, 5, 'nested matches are counted only once');
  assert.equal(layout.maxDepth, 2);
  assert.deepEqual(Array.from(layout.frames, ({record, start, width}) => [record.node.name, start, width]), [
    ['Program', 0, 1], ['alpha', 0, .5], ['work', 0, .3], ['zeta', .5, .4],
  ]);
});

test('recorded call counts retain frames below the timer resolution', () => {
  const leaf = frame('leaf', 7, 0);
  const root = frame('Program', 1, .1, [frame('main', 1, 0, [leaf])]);
  const records = indexCallTree(root);
  const program = records.get(root);
  assert.equal(chooseFrameMetric(program, 'auto', 600), 'calls');
  const layout = layoutFlameGraph(program, 'calls', new Set([records.get(leaf)]));
  assert.equal(layout.total, 8);
  assert.equal(layout.matchedWeight, 7);
  assert.equal(layout.frames.at(-1).width, 7 / 8);
});

test('tiny positive frames remain present and can be zoomed to full width', () => {
  const narrow = frame('tiny', 1, .001);
  const root = frame('Program', 1, 100, [narrow]);
  const records = indexCallTree(root);
  const tiny = records.get(narrow);
  const all = layoutFlameGraph(records.get(root), 'time', new Set());
  assert.equal(all.frames.length, 2);
  assert.ok(all.frames.at(-1).width < .0016);
  assert.equal(layoutFlameGraph(tiny, 'time', new Set()).frames[0].width, 1);
});

test('Auto preserves a short helper even when main has measured time', () => {
  const mix = frame('mix', 6, .01);
  const main = frame('main', 1, 1, [mix]);
  const root = frame('Program', 1, 2, [main]);
  const record = indexCallTree(root).get(root);
  assert.equal(chooseFrameMetric(record, 'auto', 600), 'calls');
  assert.equal(chooseFrameMetric(record, 'time', 600), 'time');
  const graph = layoutFlameGraph(record, 'calls', new Set());
  assert.equal(graph.frames.find(({record}) => record.node === mix).width, 6 / 7);
});
