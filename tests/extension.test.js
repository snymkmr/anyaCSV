const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const originalLoad = Module._load;
const vscodeMock = {
  Range: class Range {
    constructor(start, startCharacter, end, endCharacter) {
      if (typeof start === 'number') {
        this.start = { line: start, character: startCharacter };
        this.end = { line: end, character: endCharacter };
      } else {
        this.start = start;
        this.end = startCharacter;
      }
    }
  },
  Position: class Position {
    constructor(line, character) {
      this.line = line;
      this.character = character;
    }
  },
  SemanticTokensBuilder: class SemanticTokensBuilder {
    constructor() {
      this.tokens = [];
    }
    push(range, type) {
      this.tokens.push({ range, type });
    }
    build() {
      return this.tokens;
    }
  },
  workspace: {
    getConfiguration: () => ({ get: (_key, fallback) => fallback })
  }
};
let extension;
try {
  Module._load = function load(request, parent, isMain) {
    if (request === 'vscode') return vscodeMock;
    return originalLoad.call(this, request, parent, isMain);
  };
  extension = require('../extension');
} finally {
  Module._load = originalLoad;
}

const { parseDelimited, detectDelimiter, findCell, getFilteredTablePreviewRows, buildLargeCsvTablePreview, refreshTablePreview, updateDecorations, provideDynamicCsvSemanticTokens } = extension;

function createTextDocument(text, delimiterOverride) {
  const lineStarts = [0];
  const lineTexts = [];
  const lineBreak = /\r\n|\r|\n/g;
  let previousEnd = 0;
  let match;
  while ((match = lineBreak.exec(text))) {
    lineTexts.push(text.slice(previousEnd, match.index));
    previousEnd = match.index + match[0].length;
    lineStarts.push(previousEnd);
  }
  lineTexts.push(text.slice(previousEnd));
  const uri = { scheme: 'file', fsPath: '/tmp/dynamic.csv', toString: () => 'file:///tmp/dynamic.csv' };
  const requestedRanges = [];
  const document = {
    uri,
    languageId: 'dynamic csv',
    version: 1,
    lineCount: lineTexts.length,
    lineAt: line => ({ text: lineTexts[line] }),
    offsetAt: position => lineStarts[position.line] + position.character,
    positionAt: offset => {
      let line = lineStarts.length - 1;
      while (line > 0 && lineStarts[line] > offset) line -= 1;
      return { line, character: offset - lineStarts[line] };
    },
    getText: range => {
      if (!range) return text;
      requestedRanges.push(range);
      return text.slice(document.offsetAt(range.start), document.offsetAt(range.end));
    }
  };
  const context = {
    workspaceState: { get: () => delimiterOverride },
    parseCache: new Map()
  };
  return { document, context, requestedRanges };
}

function createPreviewFixture(source) {
  let text = source;
  let html = 'last-good-table';
  const messages = [];
  const uri = { fsPath: '/tmp/preview.csv', toString: () => 'file:///tmp/preview.csv' };
  const document = {
    uri,
    languageId: 'csv',
    version: 1,
    getText: () => text,
    setText: value => {
      text = value;
      document.version += 1;
    }
  };
  const webview = { postMessage: async message => messages.push(message) };
  Object.defineProperty(webview, 'html', { get: () => html, set: value => { html = value; } });
  const context = {
    previewPanels: new Map([[uri.toString(), { webview }]]),
    previewDelimiters: new Map([[uri.toString(), {
      delimiter: ',',
      autoDetected: true,
      recognized: true,
      version: 0
    }]]),
    previewDelimiterVersion: 0,
    parseCache: new Map(),
    previewModels: new Map(),
    enabledDocuments: new Set(),
    workspaceState: { get: () => undefined }
  };
  return { context, document, messages, get html() { return html; } };
}

test('supports exact matching across global and column filters', () => {
  const model = {
    columnCount: 2,
    dataRows: [
      { row: { cells: [{ value: 'Maple Street' }, { value: 'Toronto' }] } },
      { row: { cells: [{ value: 'Maple' }, { value: 'Toronto' }] } }
    ]
  };

  assert.equal(getFilteredTablePreviewRows(model, { globalTerm: 'Maple' }).length, 2);
  assert.equal(getFilteredTablePreviewRows(model, { globalTerm: 'Maple', exactMatch: true }).length, 1);
  assert.equal(getFilteredTablePreviewRows(model, {
    columnTerms: [{ index: 1, term: 'toronto' }],
    exactMatch: true
  }).length, 2);
  assert.equal(getFilteredTablePreviewRows(model, {
    columnTerms: [{ index: 0, term: 'Maple' }],
    exactMatch: true
  }).length, 1);
});

test('parses escaped quotes and multiline quoted fields', () => {
  const parsed = parseDelimited(
    'name,comment\r\n"Ada","said ""hello"""\r\n"Lin","first\nsecond"',
    ',',
    '"'
  );

  assert.deepEqual(parsed.rows.map(row => row.cells.map(cell => cell.value)), [
    ['name', 'comment'],
    ['Ada', 'said "hello"'],
    ['Lin', 'first\nsecond']
  ]);
  assert.deepEqual(parsed.errors, []);
});

test('parses quoted pipe-delimited records with 89 columns', () => {
  const fields = Array.from({ length: 89 }, (_, index) => `"field-${index}${index === 5 ? '|inside' : ''}"`);
  const parsed = parseDelimited(`${fields.join('|')}\n${fields.join('|')}`, '|', '"');

  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.rows[0].cells.length, 89);
  assert.equal(parsed.rows[0].cells[5].value, 'field-5|inside');
  assert.equal(parsed.rows[1].cells[88].value, 'field-88');
  assert.deepEqual(parsed.errors, []);
});

test('merges runs of whitespace separators', () => {
  const parsed = parseDelimited('name   age\nAva\t\t32', 'whitespace', '"');

  assert.deepEqual(parsed.rows.map(row => row.cells.map(cell => cell.value)), [
    ['name', 'age'],
    ['Ava', '32']
  ]);
});

test('reports an unclosed quoted field', () => {
  const parsed = parseDelimited('name,note\nAda,"unfinished', ',', '"');

  assert.equal(parsed.errors.length, 1);
  assert.match(parsed.errors[0].message, /Unclosed quoted field/);
});

test('detects a delimiter while ignoring separators inside quoted fields', () => {
  const text = 'name,note\nAda,"comma, inside"\nLin,"another, comma"';

  assert.equal(detectDelimiter(text, '"', 20, 2, []), ',');
});

test('detects pipe in quoted 89-column records', () => {
  const fields = Array.from({ length: 89 }, (_, index) => `"field-${index}${index === 5 ? '|inside' : ''}"`);
  const text = `${fields.join('|')}\n${fields.join('|')}`;

  assert.equal(detectDelimiter(text, '"', 20, 2, []), '|');
});

test('does not assign separator offsets to either adjacent cell', () => {
  const text = 'left::right';
  const parsed = parseDelimited(text, '::', '"');
  const document = { offsetAt: position => position.character };

  assert.equal(findCell(document, parsed, { line: 0, character: 0 }).columnIndex, 0);
  assert.equal(findCell(document, parsed, { line: 0, character: 4 }), undefined);
  assert.equal(findCell(document, parsed, { line: 0, character: 5 }), undefined);
  assert.equal(findCell(document, parsed, { line: 0, character: 6 }).columnIndex, 1);
});

test('lints streamed CSV records and tracks physical lines across quoted newlines', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'anyacsv-large-lint-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'records.csv');
  await fs.writeFile(filePath, 'name,value\r\nAlice,1\r\n"Bob\nB",2\r\nBad,3,extra\r\n');
  const uri = { fsPath: filePath, toString: () => `file://${filePath}` };
  const context = { workspaceState: { get: () => undefined }, enabledDocuments: new Set() };
  const progress = [];

  const model = await buildLargeCsvTablePreview(uri, context, 'csv', (read, total) => progress.push({ read, total }));

  assert.equal(model.sourceTotalRowCount, 3);
  assert.equal(model.lintIssueCount, 1);
  assert.deepEqual(model.lintIssues[0], {
    severity: 'Warning',
    line: 5,
    column: 1,
    message: 'Expected 2 columns but found 3.'
  });
  assert.ok(progress.length > 0);
  assert.ok(progress.every(({ read, total }, index) => read <= total && (index === 0 || read >= progress[index - 1].read)));
  assert.equal(progress.at(-1).read, progress.at(-1).total);
});

test('reports streamed CSV quote errors with line and column', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'anyacsv-large-lint-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'invalid.csv');
  await fs.writeFile(filePath, 'A,B\nAb"c,1\n');
  const uri = { fsPath: filePath, toString: () => `file://${filePath}` };
  const context = { workspaceState: { get: () => undefined }, enabledDocuments: new Set() };

  const model = await buildLargeCsvTablePreview(uri, context, 'csv');

  assert.equal(model.lintIssueCount, 1);
  assert.deepEqual(model.lintIssues[0], {
    severity: 'Error',
    line: 2,
    column: 3,
    message: 'Quote character inside an unquoted field.'
  });
});

test('previews large files that contain blank lines', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'anyacsv-large-blank-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'blank.csv');
  await fs.writeFile(filePath, 'name,age\nann,30\n\nbob,40\n\n');
  const uri = { fsPath: filePath, toString: () => `file://${filePath}` };
  const context = { workspaceState: { get: () => undefined }, enabledDocuments: new Set() };

  const model = await buildLargeCsvTablePreview(uri, context, 'csv');

  assert.deepEqual(model.dataRows.map(({ row }) => row.cells.map(cell => cell.value)), [['ann', '30'], ['bob', '40']]);
  assert.equal(model.lintIssueCount, 0);
});

test('streams large files identically to the in-memory parser across chunk boundaries', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'anyacsv-large-chunks-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'chunks.csv');
  const text = '﻿id::note::emoji\r\n1::"multi\r\nline ""quoted"""::😀\r2::plain::é\n\n3::"a::b"::中文\r\n';
  await fs.writeFile(filePath, text);
  const uri = { fsPath: filePath, toString: () => `file://${filePath}` };
  const context = { workspaceState: { get: () => undefined }, enabledDocuments: new Set() };
  const syncFs = require('node:fs');
  const originalCreateReadStream = syncFs.createReadStream;
  syncFs.createReadStream = (file, options = {}) => originalCreateReadStream(file, { ...options, highWaterMark: 1 });
  t.after(() => { syncFs.createReadStream = originalCreateReadStream; });

  const model = await buildLargeCsvTablePreview(uri, context, 'csv', undefined, { delimiter: '::' });

  const expected = parseDelimited(text, '::', '"').rows
    .filter((row, index) => index > 0 && !row.blank)
    .map(row => row.cells.map(cell => cell.value));
  assert.deepEqual(model.headers, ['id', 'note', 'emoji']);
  assert.deepEqual(model.dataRows.map(({ row }) => row.cells.map(cell => cell.value)), expected);
  assert.equal(model.lintIssueCount, 0);
});

test('reuses the preview delimiter when early rows stop matching auto-detection', () => {
  const fixture = createPreviewFixture('name,value\nAlice,1\nBob,2\n');
  fixture.document.setText('edited header\nplain opening row\nthird,row,still delimited\n');

  assert.equal(refreshTablePreview(fixture.document, fixture.context), true, JSON.stringify(fixture.messages));
  assert.match(fixture.html, /delimiter: ,/);
  assert.equal(fixture.messages.length, 0);
});

test('re-detects automatically when the cached delimiter no longer matches', () => {
  const fixture = createPreviewFixture('name,value\nAlice,1\nBob,2\n');
  fixture.document.setText('name;value\nAda;1\n');

  assert.equal(refreshTablePreview(fixture.document, fixture.context), true);
  assert.match(fixture.html, /delimiter: ;/);
  assert.equal(fixture.messages.length, 0);
});

test('keeps the last preview on recognition failure and lets the user re-detect', () => {
  const fixture = createPreviewFixture('name,value\nAlice,1\nBob,2\n');
  assert.equal(refreshTablePreview(fixture.document, fixture.context), true);
  const lastGoodHtml = fixture.html;
  const lastGoodModel = fixture.context.previewModels.get(fixture.document.uri.toString());
  fixture.document.setText('');

  assert.equal(refreshTablePreview(fixture.document, fixture.context), false);
  assert.equal(fixture.html, lastGoodHtml);
  assert.equal(fixture.context.previewModels.get(fixture.document.uri.toString()), lastGoodModel);
  assert.match(fixture.messages[0].message, /edited or emptied/);
  assert.match(fixture.messages[0].message, /previous table is still shown/);

  fixture.document.setText('name;value\nAda;1\n');
  assert.equal(refreshTablePreview(fixture.document, fixture.context, { redetect: true }), true, JSON.stringify(fixture.messages));
  assert.match(fixture.html, /delimiter: ;/);
  assert.match(fixture.html, /redetect: true/);
});

test('clears legacy decorations for grammar-colored language modes', () => {
  const document = {
    uri: { scheme: 'file', fsPath: '/tmp/visible.csv', toString: () => 'file:///tmp/visible.csv' },
    languageId: 'csv',
    version: 1
  };
  const context = {
    workspaceState: { get: () => undefined },
    enabledDocuments: new Set(),
    parseCache: new Map(),
    decorations: Array.from({ length: 18 }, () => ({}))
  };
  const applied = new Map();
  let decorationCalls = 0;
  const editor = {
    document,
    visibleRanges: [{ start: { line: 1, character: 0 }, end: { line: 2, character: 3 } }],
    setDecorations: (decoration, ranges) => {
      decorationCalls += 1;
      applied.set(decoration, ranges);
    }
  };

  updateDecorations(editor, context);
  updateDecorations(editor, context);

  assert.equal(applied.size, context.decorations.length);
  assert.equal(decorationCalls, context.decorations.length);
  for (const ranges of applied.values()) assert.deepEqual(ranges, []);
});

test('emits range semantic tokens per line for custom-delimited multiline fields', () => {
  const lines = Array.from({ length: 120 }, () => 'first;second;third');
  lines[60] = 'first;"multi';
  lines[61] = 'line';
  lines[62] = 'field";last';
  const fixture = createTextDocument(lines.join('\n'), ';');

  const tokens = provideDynamicCsvSemanticTokens(
    fixture.document,
    { start: { line: 61, character: 0 }, end: { line: 61, character: 4 } },
    fixture.context,
    {}
  );

  assert.equal(fixture.requestedRanges.length, 1);
  assert.equal(fixture.requestedRanges[0].start.line, 11);
  assert.equal(fixture.requestedRanges[0].end.line, 111);
  assert.deepEqual(tokens
    .filter(token => token.range.start.line >= 60 && token.range.start.line <= 62)
    .map(token => [
      token.range.start.line,
      token.range.start.character,
      token.range.end.character,
      token.type
    ]), [
    [60, 6, 12, 'anyacsvColumn2'],
    [61, 0, 4, 'anyacsvColumn2'],
    [62, 0, 6, 'anyacsvColumn2'],
    [62, 7, 11, 'anyacsvColumn3']
  ]);
});

function createLintFixture(text, { languageId = 'csv', fsPath = '/tmp/lint.csv' } = {}) {
  const lineStarts = [0];
  for (let index = 0; index < text.length; index += 1) if (text[index] === '\n') lineStarts.push(index + 1);
  const uri = { scheme: 'file', fsPath, path: fsPath, toString: () => `file://${fsPath}` };
  const document = {
    uri,
    languageId,
    version: 1,
    getText: () => text,
    positionAt: offset => {
      let line = lineStarts.length - 1;
      while (line > 0 && lineStarts[line] > offset) line -= 1;
      return { line, character: offset - lineStarts[line] };
    }
  };
  const published = new Map();
  const workspaceValues = new Map();
  const globalValues = new Map();
  const context = {
    diagnostics: { set: (key, value) => published.set(key.toString(), value), delete: key => published.delete(key.toString()), get: key => published.get(key.toString()) },
    statusBar: { hide() {}, show() {} },
    semanticTokensChangeEmitter: { fire() {} },
    decorations: [],
    parseCache: new Map(),
    pendingEdits: new Map(),
    lintCounts: new Map(),
    enabledDocuments: new Set(),
    previewDelimiterVersion: 0,
    workspaceState: { get: key => workspaceValues.get(key), update: async (key, value) => { if (value === undefined) workspaceValues.delete(key); else workspaceValues.set(key, value); } }
  };
  const host = { globalState: { update: async (key, value) => globalValues.set(key, value) } };
  return { document, context, host, published, workspaceValues, globalValues };
}

function withVscode(overrides, run) {
  const saved = {};
  for (const key of Object.keys(overrides)) { saved[key] = vscodeMock[key]; vscodeMock[key] = overrides[key]; }
  const restore = () => { for (const key of Object.keys(overrides)) vscodeMock[key] = saved[key]; };
  let result;
  try { result = run(); } catch (error) { restore(); throw error; }
  if (result && typeof result.then === 'function') return result.finally(restore);
  restore();
  return result;
}

const diagnosticMocks = {
  Diagnostic: class Diagnostic { constructor(range, message, severity) { this.range = range; this.message = message; this.severity = severity; } },
  DiagnosticSeverity: { Error: 0, Warning: 1 }
};

test('caps lint diagnostics at 1,000 per file but keeps the full counts', () => {
  const rows = ['a,b,c'];
  for (let index = 0; index < 2500; index += 1) rows.push(`${index},x`);
  rows.splice(5, 0, 'bad"quote,b,c', 'x,y"z,c', 'q,w,e"');
  const { document, context, published } = createLintFixture(rows.join('\n'));
  withVscode(diagnosticMocks, () => extension.lintDocument(document, parseDelimited(document.getText(), ',', '"'), context));
  const shown = published.get(document.uri.toString());
  assert.equal(shown.length, extension.MAX_LINT_DIAGNOSTICS);
  assert.deepEqual(shown.slice(0, 3).map(item => item.severity), [0, 0, 0], 'quote errors come first');
  assert.deepEqual(context.lintCounts.get(document.uri.toString()), { errors: 3, warnings: 2500 });
});

test('lists every lint issue when there are fewer than the cap, as before', () => {
  const { document, context, published } = createLintFixture('a,b,c\n1,2\n3,4,5\n6\n');
  withVscode(diagnosticMocks, () => extension.lintDocument(document, parseDelimited(document.getText(), ',', '"'), context));
  assert.deepEqual(published.get(document.uri.toString()).map(item => item.message), ['Expected 3 columns but found 2.', 'Expected 3 columns but found 1.']);
  assert.deepEqual(context.lintCounts.get(document.uri.toString()), { errors: 0, warnings: 2 });
});

test('lists one Problems entry per row, summarizing other issues on that row', () => {
  const { document, context, published } = createLintFixture('a,b,c\n"x"y"z,1\n1,2\n');
  withVscode(diagnosticMocks, () => extension.lintDocument(document, parseDelimited(document.getText(), ',', '"'), context));
  const shown = published.get(document.uri.toString());
  assert.equal(shown.length, 2, 'row 2 has several issues but one entry');
  assert.equal(shown[0].severity, 0);
  assert.match(shown[0].message, / more issues? on this row\.$/);
  assert.equal(shown[1].message, 'Expected 3 columns but found 2.');
  assert.equal(shown[0].range.start.line, 1);
  assert.equal(shown[1].range.start.line, 2);
  assert.deepEqual(context.lintCounts.get(document.uri.toString()), { errors: 2, warnings: 2 });
});

test('remembers up to 1,000 enabled files, keeping the most recently used', async () => {
  const { context, host, globalValues } = createLintFixture('');
  for (let index = 0; index < extension.MAX_REMEMBERED_DOCUMENTS; index += 1) context.enabledDocuments.add(`file:///f${index}.txt`);
  await extension.rememberEnabledDocument('file:///f0.txt', context, host);
  await extension.rememberEnabledDocument('file:///new.txt', context, host);
  const saved = globalValues.get('enabledDocuments');
  assert.equal(saved.length, extension.MAX_REMEMBERED_DOCUMENTS);
  assert.equal(saved.includes('file:///f1.txt'), false, 'the least recently enabled file is dropped');
  assert.deepEqual(saved.slice(-2), ['file:///f0.txt', 'file:///new.txt']);
});

test('Disable for Current File clears the saved state and says when a file stays delimited', async () => {
  const messages = [];
  const windowMock = { activeTextEditor: undefined, visibleTextEditors: [], showInformationMessage: message => messages.push(message) };
  await withVscode({ ...diagnosticMocks, window: windowMock, commands: { executeCommand() {} } }, async () => {
    const plain = createLintFixture('just some notes\nmore notes\n', { languageId: 'plaintext', fsPath: '/tmp/notes.log' });
    const uri = plain.document.uri.toString();
    plain.context.enabledDocuments.add(uri);
    plain.context.enabledDocuments.add('file:///other.log');
    await plain.context.workspaceState.update(`delimiter:${uri}`, ';');
    plain.published.set(uri, ['old issue']);
    await extension.disableDocument(plain.document, plain.context, plain.host);
    assert.equal(plain.context.enabledDocuments.has(uri), false);
    assert.deepEqual(plain.globalValues.get('enabledDocuments'), ['file:///other.log']);
    assert.equal(plain.workspaceValues.has(`delimiter:${uri}`), false);
    assert.equal(plain.published.has(uri), false, 'its lint issues are removed');
    assert.equal(messages.pop(), 'AnyaCSV disabled for notes.log.');

    const csv = createLintFixture('a,b\n1,2\n', { languageId: 'csv', fsPath: '/tmp/data.csv' });
    csv.context.enabledDocuments.add(csv.document.uri.toString());
    await extension.disableDocument(csv.document, csv.context, csv.host);
    assert.match(messages.pop(), /still treated as delimited because its language mode is csv/);

    const detected = createLintFixture('a;b;c\n1;2;3\n4;5;6\n', { languageId: 'plaintext', fsPath: '/tmp/export.log' });
    detected.context.enabledDocuments.add(detected.document.uri.toString());
    await extension.disableDocument(detected.document, detected.context, detected.host);
    assert.match(messages.pop(), /still treated as delimited because its content looks delimited \(anyacsv\.autoDetect\)/);
  });
});

test('re-parses only the edited rows and matches a full parse', () => {
  let text = 'id,name\n1,"multi\nline"\n2,b\n3,c\n4,d\n';
  const document = { uri: { toString: () => 'file:///tmp/edit.csv', fsPath: '/tmp/edit.csv' }, languageId: 'csv', version: 1, getText: () => text };
  const context = { parseCache: new Map(), pendingEdits: new Map(), enabledDocuments: new Set(), workspaceState: { get: () => undefined } };
  const edit = (start, length, insert) => {
    text = text.slice(0, start) + insert + text.slice(start + length);
    document.version += 1;
    extension.recordDocumentEdit(context, { document, contentChanges: [{ rangeOffset: start, rangeLength: length, text: insert }] });
  };
  const first = extension.getParsed(document, context);
  const firstRow = first.rows[0];
  const lastRow = first.rows[first.rows.length - 1];

  edit(text.indexOf('2,b') + 2, 1, 'bee');
  edit(text.indexOf('3,c'), 0, '2.5,"new\nrow"\n');
  const updated = extension.getParsed(document, context);
  const full = parseDelimited(text, ',', '"');
  assert.deepEqual(updated.rows, full.rows);
  assert.deepEqual(updated.errors, full.errors);
  assert.equal(updated.rows[0], firstRow, 'rows before the edit are reused');
  assert.equal(updated.rows[updated.rows.length - 1], lastRow, 'rows after the edit are reused with shifted offsets');
  assert.equal(updated.rows[updated.rows.length - 1].start, text.indexOf('4,d'));

  edit(text.indexOf('4,d'), 0, '"');
  edit(0, 0, 'x');
  document.version += 5; // A change that was not recorded: fall back to a full parse.
  const fallback = extension.getParsed(document, context);
  assert.deepEqual(fallback.rows, parseDelimited(text, ',', '"').rows);
  assert.notEqual(fallback.rows[0], firstRow);
});
