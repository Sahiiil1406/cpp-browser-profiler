const indentUnit = '    ';
let commandMode = 'find';
let matchedStart = -1;

function updateEditorPosition() {
  const offset = editor.selectionDirection === 'backward' ? editor.selectionStart : editor.selectionEnd;
  const prefix = editor.value.slice(0, offset);
  const line = prefix.split('\n').length;
  $('cursor-position').textContent = 'Ln ' + line + ', Col ' + (offset - prefix.lastIndexOf('\n'));
  $('active-line').style.setProperty('--editor-line', line - 1);
  $('active-line').style.setProperty('--editor-scroll', editor.scrollTop + 'px');
}

function replaceEditorRange(start, end, text, selectionStart = start + text.length, selectionEnd = selectionStart) {
  editor.setSelectionRange(start, end);
  // Native insertion preserves the textarea's undo stack.
  if (!document.execCommand('insertText', false, text)) {
    editor.setRangeText(text, start, end, 'end');
    persistEditor();
  }
  editor.setSelectionRange(selectionStart, selectionEnd);
  updateEditorPosition();
}

function indentSelection(outdent) {
  const {selectionStart: start, selectionEnd: end, value} = editor;
  if (start === end && !outdent) {
    replaceEditorRange(start, end, indentUnit);
    return;
  }
  const startLine = value.slice(0, start).lastIndexOf('\n') + 1;
  const last = end > start && value[end - 1] === '\n' ? end - 1 : end;
  const endLine = value.indexOf('\n', last);
  const finish = endLine < 0 ? value.length : endLine;
  const lines = value.slice(startLine, finish).split('\n');
  const changed = lines.map(line => outdent ? line.replace(/^(?: {1,4}|\t)/, '') : indentUnit + line);
  const text = changed.join('\n');
  const cursor = Math.max(startLine, start + changed[0].length - lines[0].length);
  if (start === end) replaceEditorRange(startLine, finish, text, cursor);
  else replaceEditorRange(startLine, finish, text, cursor, Math.max(cursor, end + text.length - (finish - startLine)));
}

function openEditorCommand(mode) {
  commandMode = mode;
  matchedStart = -1;
  const field = $('editor-query');
  const selection = editor.value.slice(editor.selectionStart, editor.selectionEnd);
  field.value = mode === 'line' ? '' : (selection && !selection.includes('\n') ? selection : '');
  field.inputMode = mode === 'line' ? 'numeric' : 'text';
  $('editor-prompt').textContent = mode === 'line' ? 'Go to line' : 'Find in source';
  $('editor-prev').hidden = mode === 'line';
  $('editor-next').setAttribute('aria-label', mode === 'line' ? 'Go to line' : 'Next match');
  $('editor-command').hidden = false;
  $('editor-result').textContent = '';
  field.focus();
  field.select();
  if (field.value) findEditorMatch(1);
}

function centerEditorOffset(offset) {
  const line = editor.value.slice(0, offset).split('\n').length - 1;
  const height = parseFloat(getComputedStyle(editor).lineHeight);
  if (line * height < editor.scrollTop || (line + 2) * height > editor.scrollTop + editor.clientHeight) {
    editor.scrollTop = Math.max(0, (line - 3) * height);
  }
  syncScroll();
}

function goToEditorLine(line, column = 1) {
  const lines = editor.value.split('\n');
  if (!Number.isInteger(line) || line < 1 || line > lines.length) return false;
  const offset = lines.slice(0, line - 1).reduce((total, text) => total + text.length + 1, 0)
    + Math.min(lines[line - 1].length, Math.max(0, column - 1));
  editor.focus();
  editor.setSelectionRange(offset, offset);
  centerEditorOffset(offset);
  return true;
}

function findEditorMatch(direction) {
  const query = $('editor-query').value;
  const matches = [];
  for (let at = query ? editor.value.indexOf(query) : -1; at >= 0; at = editor.value.indexOf(query, at + query.length)) {
    matches.push(at);
  }
  if (!matches.length) {
    $('editor-result').textContent = query ? 'No matches' : '';
    matchedStart = -1;
    return;
  }
  const previous = matches.indexOf(matchedStart);
  const next = previous < 0 ? (direction > 0 ? 0 : matches.length - 1) : (previous + direction + matches.length) % matches.length;
  matchedStart = matches[next];
  editor.setSelectionRange(matchedStart, matchedStart + query.length);
  centerEditorOffset(matchedStart);
  $('editor-result').textContent = (next + 1) + ' of ' + matches.length;
}

function showEditorDiagnostic(text) {
  const diagnostic = $('editor-diagnostic');
  const location = text.match(/^main\.(?:cpp|c):(\d+):(\d+): (?:fatal )?error:/m);
  diagnostic.hidden = !location;
  if (location) {
    const line = Number(location[1]);
    diagnostic.textContent = 'Error on line ' + line;
    diagnostic.onclick = () => goToEditorLine(line, Number(location[2]));
  }
}

function setupEditor() {
  const form = $('editor-command');
  const query = $('editor-query');
  function close() {
    form.hidden = true;
    editor.focus();
  }
  $('editor-find').onclick = () => openEditorCommand('find');
  $('editor-goto').onclick = () => openEditorCommand('line');
  $('editor-prev').onclick = () => findEditorMatch(-1);
  $('editor-close').onclick = close;
  query.oninput = () => {
    matchedStart = -1;
    if (commandMode === 'find') findEditorMatch(1);
  };
  form.onsubmit = event => {
    event.preventDefault();
    if (commandMode === 'find') findEditorMatch(1);
    else if (goToEditorLine(Number(query.value))) form.hidden = true;
    else $('editor-result').textContent = 'Enter a valid line number';
  };
  form.onkeydown = event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    }
    if (commandMode === 'find' && event.key === 'Enter' && event.shiftKey) {
      event.preventDefault();
      findEditorMatch(-1);
    }
  };

  editor.addEventListener('select', updateEditorPosition);
  editor.addEventListener('keyup', updateEditorPosition);
  editor.addEventListener('pointerup', updateEditorPosition);
  editor.addEventListener('input', () => {
    showEditorDiagnostic('');
    if (!form.hidden && commandMode === 'find') {
      matchedStart = -1;
      $('editor-result').textContent = '';
    }
  });
  editor.addEventListener('keydown', event => {
    const {key} = event;
    if (event.isComposing) return;
    if (event.ctrlKey || event.metaKey) {
      if (key.toLowerCase() === 'f' || key.toLowerCase() === 'g') {
        event.preventDefault();
        openEditorCommand(key.toLowerCase() === 'f' ? 'find' : 'line');
      }
      return;
    }
    if (event.altKey) return;
    if (key === 'Escape') {
      // Escape releases focus so keyboard users can leave the editor with Tab.
      $('editor-find').focus();
      return;
    }
    if (key === 'Tab') {
      event.preventDefault();
      indentSelection(event.shiftKey);
      return;
    }
    const {value, selectionStart: start, selectionEnd: end} = editor;
    if (key === 'Enter') {
      event.preventDefault();
      const prefix = value.slice(value.slice(0, start).lastIndexOf('\n') + 1, start);
      const indent = prefix.match(/^[ \t]*/)[0];
      const opensBlock = prefix.trimEnd().endsWith('{');
      const leading = '\n' + indent + (opensBlock ? indentUnit : '');
      const closesBlock = opensBlock && value[end] === '}';
      replaceEditorRange(start, end, leading + (closesBlock ? '\n' + indent : ''), start + leading.length);
    }
    const closing = {'(': ')', '[': ']', '{': '}'}[key];
    if (closing && (start !== end || !value[end] || /[\s;,\])}]/.test(value[end]))) {
      event.preventDefault();
      replaceEditorRange(start, end, key + value.slice(start, end) + closing, start + 1, end + 1);
    }
    if (start === end && [')', ']', '}'].includes(key) && value[start] === key) {
      event.preventDefault();
      editor.setSelectionRange(start + 1, start + 1);
      updateEditorPosition();
    }
  });
}
