'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const CODE_PATH = path.join(__dirname, 'Code.gs');
const CODE_SOURCE = fs.readFileSync(CODE_PATH, 'utf8');

function createHarness(options) {
  const opts = options || {};
  const propsStore = Object.assign({}, opts.initialProps || {});
  const driveFiles = Object.assign({}, opts.driveFiles || {});
  const fetchCalls = [];
  let nowMs = opts.nowMs || 1700000000000;
  let jobCounter = 0;

  const CardService = {
    TextButtonStyle: { TEXT: 'TEXT', FILLED: 'FILLED' },
    SelectionInputType: { CHECK_BOX: 'CHECK_BOX' },
    newSelectionInput() {
      const s = { type: 'SelectionInput', inputType: null, title: '', fieldName: '', action: null, items: [] };
      return {
        setType(t) { s.inputType = t; return this; },
        setTitle(t) { s.title = t; return this; },
        setFieldName(f) { s.fieldName = f; return this; },
        setOnChangeAction(a) { s.action = a; return this; },
        addItem(text, value, selected) { s.items.push({ text, value, selected: !!selected }); return this; },
        get type() { return s.type; },
        get inputType() { return s.inputType; },
        get title() { return s.title; },
        get fieldName() { return s.fieldName; },
        get action() { return s.action; },
        get items() { return s.items; },
      };
    },
    newCardBuilder() {
      const card = { header: null, sections: [], fixedFooter: null };
      return {
        setHeader(h) { card.header = h; return this; },
        addSection(s) { card.sections.push(s); return this; },
        setFixedFooter(f) { card.fixedFooter = f; return this; },
        build() { return card; },
      };
    },
    newCardHeader() {
      const h = { title: '', subtitle: '' };
      return {
        setTitle(t) { h.title = t; return this; },
        setSubtitle(s) { h.subtitle = s; return this; },
        _get() { return h; },
        get title() { return h.title; },
        get subtitle() { return h.subtitle; },
      };
    },
    newCardSection() {
      const s = { header: null, collapsible: false, numUncollapsibleWidgets: null, widgets: [] };
      return {
        setHeader(h) { s.header = h; return this; },
        setCollapsible(c) { s.collapsible = !!c; return this; },
        setNumUncollapsibleWidgets(n) { s.numUncollapsibleWidgets = n; return this; },
        addWidget(w) { s.widgets.push(w); return this; },
        get header() { return s.header; },
        get collapsible() { return s.collapsible; },
        get numUncollapsibleWidgets() { return s.numUncollapsibleWidgets; },
        get widgets() { return s.widgets; },
      };
    },
    newFixedFooter() {
      const f = { primaryButton: null, secondaryButton: null };
      return {
        setPrimaryButton(b) { f.primaryButton = b; return this; },
        setSecondaryButton(b) { f.secondaryButton = b; return this; },
        get primaryButton() { return f.primaryButton; },
        get secondaryButton() { return f.secondaryButton; },
      };
    },
    newTextParagraph() {
      const w = { type: 'TextParagraph', text: '' };
      return {
        setText(t) { w.text = t; return this; },
        get type() { return w.type; },
        get text() { return w.text; },
      };
    },
    newDecoratedText() {
      const w = { type: 'DecoratedText', text: '', bottomLabel: '', topLabel: '', wrapText: false };
      return {
        setText(t) { w.text = t; return this; },
        setBottomLabel(l) { w.bottomLabel = l; return this; },
        setTopLabel(l) { w.topLabel = l; return this; },
        setWrapText(b) { w.wrapText = !!b; return this; },
        get type() { return w.type; },
        get text() { return w.text; },
        get bottomLabel() { return w.bottomLabel; },
        get topLabel() { return w.topLabel; },
        get wrapText() { return w.wrapText; },
      };
    },
    newTextButton() {
      const w = { type: 'TextButton', text: '', style: 'TEXT', action: null, openLink: null };
      return {
        setText(t) { w.text = t; return this; },
        setTextButtonStyle(st) { w.style = st; return this; },
        setOnClickAction(a) { w.action = a; return this; },
        setOpenLink(l) { w.openLink = l; return this; },
        get type() { return w.type; },
        get text() { return w.text; },
        get style() { return w.style; },
        get action() { return w.action; },
        get openLink() { return w.openLink; },
      };
    },
    newAction() {
      const a = { functionName: '', parameters: {} };
      return {
        setFunctionName(fn) { a.functionName = fn; return this; },
        setParameters(p) { a.parameters = p; return this; },
        get functionName() { return a.functionName; },
        get parameters() { return a.parameters; },
      };
    },
    newOpenLink() {
      const l = { url: '' };
      return {
        setUrl(u) { l.url = u; return this; },
        get url() { return l.url; },
      };
    },
    newNotification() {
      const n = { text: '' };
      return {
        setText(t) { n.text = t; return this; },
        get text() { return n.text; },
      };
    },
    newNavigation() {
      const nav = { op: null, card: null };
      return {
        pushCard(c) { nav.op = 'pushCard'; nav.card = c; return this; },
        updateCard(c) { nav.op = 'updateCard'; nav.card = c; return this; },
        get op() { return nav.op; },
        get card() { return nav.card; },
      };
    },
    newActionResponseBuilder() {
      const r = { type: 'ActionResponse', notification: null, navigation: null };
      return {
        setNotification(n) { r.notification = n; return this; },
        setNavigation(nav) { r.navigation = nav; return this; },
        build() { return r; },
      };
    },
    newDriveItemsSelectedActionResponseBuilder() {
      const r = { type: 'DriveItemsSelectedActionResponse', requestedFileScopes: [] };
      return {
        requestFileScope(id) { r.requestedFileScopes.push(id); return this; },
        build() { return r; },
      };
    },
  };

  const PropertiesService = {
    getUserProperties() {
      return {
        getProperty(k) { return Object.prototype.hasOwnProperty.call(propsStore, k) ? propsStore[k] : null; },
        setProperty(k, v) { propsStore[k] = String(v); },
        deleteProperty(k) { delete propsStore[k]; },
      };
    },
  };

  const Drive = {
    Files: {
      get(id) {
        if (!driveFiles[id]) throw new Error('File not found: ' + id);
        return driveFiles[id];
      },
    },
    About: {
      get() { return { user: { permissionId: 'perm-1' } }; },
    },
  };

  const scriptCache = new Map();
  const CacheService = {
    getScriptCache() {
      return {
        get(k) { return scriptCache.has(k) ? scriptCache.get(k) : null; },
        put(k, v) { scriptCache.set(k, String(v)); },
      };
    },
  };

  const UrlFetchApp = {
    fetchAll(reqs) {
      return (reqs || []).map((req) => {
        const m = String(req.url || '').match(/\/drive\/v3\/files\/([^/?]+)/);
        const id = m ? decodeURIComponent(m[1]) : '';
        if (driveFiles[id]) {
          return {
            getResponseCode() { return 200; },
            getContentText() { return JSON.stringify(driveFiles[id]); },
          };
        }
        return {
          getResponseCode() { return 404; },
          getContentText() { return '{}'; },
        };
      });
    },
    fetch(url, params) {
      if (url.endsWith('/health')) {
        if (opts.onHealth) return opts.onHealth(url, params);
        return {
          getResponseCode() { return 200; },
          getContentText() { return JSON.stringify({ ok: true, languages: ['por', 'eng', 'ara', 'heb'] }); },
        };
      }
      fetchCalls.push({ url, params });
      if (opts.onFetch) return opts.onFetch(url, params);
      if (params && params.method === 'post' && url.endsWith('/jobs/batch')) {
        const body = JSON.parse(params.payload);
        const results = (body.items || []).map((item) => {
          jobCounter++;
          return { fileId: item.fileId, http: 202, status: 'queued', jobId: 'job-' + jobCounter };
        });
        return {
          getResponseCode() { return 200; },
          getContentText() { return JSON.stringify({ results, queued: results.length }); },
        };
      }
      if (params && params.method === 'post' && url.endsWith('/jobs/status')) {
        const body = JSON.parse(params.payload);
        const jobs = {};
        (body.jobIds || []).forEach((id) => {
          jobs[id] = { status: 'done', action: 'replace', pages: 3, run_s: 4.2 };
        });
        return {
          getResponseCode() { return 200; },
          getContentText() { return JSON.stringify({ jobs }); },
        };
      }
      if (params && params.method === 'post') {
        const body = JSON.parse(params.payload);
        jobCounter++;
        return {
          getResponseCode() { return 202; },
          getContentText() { return JSON.stringify({ jobId: 'job-' + jobCounter, fileId: body.fileId }); },
        };
      }
      return {
        getResponseCode() { return 200; },
        getContentText() { return JSON.stringify({ status: 'done', action: 'replace', pages: 3, run_s: 4.2 }); },
      };
    },
  };

  const ScriptApp = { getOAuthToken() { return 'fake-token'; } };
  const Logger = { log() {} };

  const DateProxy = new Proxy(Date, {
    get(target, prop) {
      if (prop === 'now') return () => nowMs;
      return Reflect.get(target, prop);
    },
  });

  const sandbox = {
    CardService,
    CacheService,
    PropertiesService,
    Drive,
    UrlFetchApp,
    ScriptApp,
    Logger,
    Date: DateProxy,
    JSON,
    Array,
    String,
    Error,
    encodeURIComponent,
  };
  vm.createContext(sandbox);
  vm.runInContext(CODE_SOURCE, sandbox, { filename: 'Code.gs' });

  return {
    ctx: sandbox,
    propsStore,
    fetchCalls,
    advanceTime(ms) { nowMs += ms; },
  };
}

function pdfItem(id, title, hasPermission) {
  return {
    id,
    title,
    mimeType: 'application/pdf',
    addonHasFileScopePermission: hasPermission,
  };
}

function docItem(id, title) {
  return {
    id,
    title,
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    addonHasFileScopePermission: true,
  };
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('Single PDF renders 4 sections + fixed footer, filled Start OCR (1), language selector, and collapsed Advanced options', () => {
  const h = createHarness();
  const card = h.ctx.onDriveItemsSelected({
    drive: { selectedItems: [pdfItem('f1', 'Scan_01.pdf', true)] },
  });

  assert.equal(card.header.title, 'OCR for Drive');
  assert.equal(card.sections.length, 4);

  // Section 1: Selection Summary
  const summary = card.sections[0];
  assert.equal(summary.header, 'Selected files (1)');
  assert.equal(summary.widgets[0].text, '1 PDF ready.');
  assert.equal(summary.widgets[1].type, 'DecoratedText');
  assert.equal(summary.widgets[1].text, 'Scan_01.pdf');
  assert.equal(summary.widgets[1].bottomLabel, 'Ready');

  // Section 2: Primary Actions
  const actions = card.sections[1];
  const notice = actions.widgets.find((w) => w.type === 'TextParagraph');
  assert.ok(notice, 'expected inline replacement notice');
  assert.match(notice.text, /replaces the PDF in place/i);
  assert.match(notice.text, /Google Drive storage/i);
  assert.match(notice.text, /reverted/i);

  const startBtn = actions.widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrStart');
  assert.ok(startBtn, 'expected Start OCR button');
  assert.equal(startBtn.text, 'Start OCR (1)');
  assert.equal(startBtn.style, 'FILLED');

  const revertBtn = actions.widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrRevert');
  assert.equal(revertBtn, undefined, 'Revert button should not appear when no file is our result');

  // Section 3: OCR Languages
  const langSection = card.sections[2];
  const langInput = langSection.widgets.find((w) => w.type === 'SelectionInput');
  assert.ok(langInput, 'expected OCR language selector');
  assert.equal(langInput.fieldName, 'ocr_lang');

  // Section 4: Collapsible Advanced options
  const advanced = card.sections[3];
  assert.equal(advanced.header, 'Advanced options');
  assert.equal(advanced.collapsible, true);
  assert.equal(advanced.numUncollapsibleWidgets, 0);
  const helper = advanced.widgets.find((w) => w.type === 'TextParagraph');
  assert.ok(helper);
  assert.match(helper.text, /grayscale copy/i);
  assert.match(helper.text, /compare against existing OCR/i);
  const flattenBtn = advanced.widgets.find((w) => w.type === 'TextButton');
  assert.equal(flattenBtn.text, 'Flatten and re-OCR (new copy)');
  assert.equal(flattenBtn.style, 'TEXT');
  assert.equal(flattenBtn.action.functionName, 'onOcrFlatten');

  // Fixed Footer
  assert.ok(card.fixedFooter);
  assert.equal(card.fixedFooter.primaryButton.text, 'View OCR status');
  assert.equal(card.fixedFooter.primaryButton.action.functionName, 'onOcrStatus');
});

test('Mixed selection shows exact counts and secondary Revert OCR button only for our OCR results', () => {
  const h = createHarness({
    driveFiles: {
      f_rev: { md5Checksum: 'abc123', appProperties: { ocrPrevRev: 'rev1', ocrMd5: 'abc123' } },
      f_edited: { md5Checksum: 'edited', appProperties: { ocrPrevRev: 'rev1', ocrMd5: 'abc123' } },
      f_ready: { md5Checksum: 'plain', appProperties: {} },
    },
  });
  const card = h.ctx.onDriveItemsSelected({
    drive: {
      selectedItems: [
        pdfItem('f_ready', 'Ready.pdf', true),
        pdfItem('f_edited', 'Edited.pdf', true),
        pdfItem('f_ungranted', 'Locked.pdf', false),
        pdfItem('f_rev', 'Done.pdf', true),
        docItem('f_doc', 'Notes.docx'),
      ],
    },
  });

  const summary = card.sections[0];
  assert.equal(summary.header, 'Selected files (5)');
  assert.equal(summary.widgets[0].text, '2 PDFs ready, 1 needs access, 1 revertible, 1 skipped.');

  const actions = card.sections[1];
  const startBtn = actions.widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrStart');
  assert.equal(startBtn.text, 'Start OCR (3)');
  assert.equal(startBtn.style, 'FILLED');

  const revertBtn = actions.widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrRevert');
  assert.ok(revertBtn);
  assert.equal(revertBtn.text, 'Revert OCR (1)');
  assert.equal(revertBtn.style, 'TEXT');
});

test('Selection > 10 items shows truncation banner and runAction_ processes at most 10 items', () => {
  const h = createHarness();
  const twelve = [];
  for (let i = 1; i <= 12; i++) twelve.push(pdfItem('f' + i, 'File_' + i + '.pdf', true));

  const card = h.ctx.onDriveItemsSelected({ drive: { selectedItems: twelve } });
  const summary = card.sections[0];
  assert.equal(summary.header, 'Selected files (10)');
  assert.match(summary.widgets[0].text, /Only the first 10 of 12 selected files are shown and processed\./);
  const rows = summary.widgets.filter((w) => w.type === 'DecoratedText');
  assert.equal(rows.length, 10);

  const res = h.ctx.onOcrStart({ drive: { selectedItems: twelve } });
  const batchCalls = h.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch'));
  assert.equal(batchCalls.length, 1);
  assert.equal(JSON.parse(batchCalls[0].params.payload).items.length, 10);
  assert.equal(res.notification.text, 'Started OCR for 10 PDFs.');
});

test('3 ungranted PDFs step through permission queue one by one until all 3 start', () => {
  const h = createHarness();
  const sel = [
    pdfItem('p1', 'One.pdf', false),
    pdfItem('p2', 'Two.pdf', false),
    pdfItem('p3', 'Three.pdf', false),
  ];

  // Initial card shows Start OCR (3)
  const initialCard = h.ctx.onDriveItemsSelected({ drive: { selectedItems: sel } });
  const initialStart = initialCard.sections[1].widgets.find((w) => w.type === 'TextButton');
  assert.equal(initialStart.text, 'Start OCR (3)');
  assert.equal(initialStart.style, 'FILLED');

  // Click Start OCR (3) -> prompts for p1, queues [p1, p2, p3]
  const r1 = h.ctx.onOcrStart({ drive: { selectedItems: sel } });
  assert.equal(r1.type, 'DriveItemsSelectedActionResponse');
  assert.deepEqual(r1.requestedFileScopes, ['p1']);
  assert.equal(h.fetchCalls.length, 0);

  // User clicks Allow for p1 -> Drive calls onDriveItemsSelected with p1 permitted
  sel[0].addonHasFileScopePermission = true;
  const c1 = h.ctx.onDriveItemsSelected({ drive: { selectedItems: sel } });
  assert.equal(h.fetchCalls.length, 1);
  assert.equal(JSON.parse(h.fetchCalls[0].params.payload).fileId, 'p1');
  const cont1 = c1.sections[1].widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrContinue');
  assert.ok(cont1, 'expected Continue button with 2 left');
  assert.equal(cont1.text, 'Grant access to next PDF (2 left)');
  assert.equal(cont1.style, 'FILLED');

  // User clicks Grant access to next PDF (2 left) -> prompts for p2
  const r2 = h.ctx.onOcrContinue({ drive: { selectedItems: sel } });
  assert.deepEqual(r2.requestedFileScopes, ['p2']);

  // User clicks Allow for p2 -> auto-starts p2, 1 left
  sel[1].addonHasFileScopePermission = true;
  const c2 = h.ctx.onDriveItemsSelected({ drive: { selectedItems: sel } });
  assert.equal(h.fetchCalls.length, 2);
  assert.equal(JSON.parse(h.fetchCalls[1].params.payload).fileId, 'p2');
  const cont2 = c2.sections[1].widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrContinue');
  assert.equal(cont2.text, 'Grant access to next PDF (1 left)');

  // User clicks Grant access to next PDF (1 left) -> prompts for p3
  const r3 = h.ctx.onOcrContinue({ drive: { selectedItems: sel } });
  assert.deepEqual(r3.requestedFileScopes, ['p3']);

  // User clicks Allow for p3 -> auto-starts p3, queue cleared
  sel[2].addonHasFileScopePermission = true;
  const c3 = h.ctx.onDriveItemsSelected({ drive: { selectedItems: sel } });
  assert.equal(h.fetchCalls.length, 3);
  assert.equal(JSON.parse(h.fetchCalls[2].params.payload).fileId, 'p3');
  assert.equal(h.propsStore.OCR_PENDING, undefined);
  const cont3 = c3.sections[1].widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrContinue');
  assert.equal(cont3, undefined);
});

test('Cancel button clears pending queue and refreshes card', () => {
  const h = createHarness();
  const sel = [pdfItem('p1', 'One.pdf', false), pdfItem('p2', 'Two.pdf', false)];
  h.ctx.onOcrStart({ drive: { selectedItems: sel } });
  assert.ok(h.propsStore.OCR_PENDING);

  const res = h.ctx.onOcrCancelQueue({ drive: { selectedItems: sel } });
  assert.equal(h.propsStore.OCR_PENDING, undefined);
  assert.equal(res.notification.text, 'Pending permission queue cleared.');
  assert.equal(res.navigation.op, 'updateCard');
  const startBtn = res.navigation.card.sections[1].widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrStart');
  assert.equal(startBtn.text, 'Start OCR (2)');
});

test('Pending queue expires after PENDING_TTL_MS (5 minutes)', () => {
  const h = createHarness();
  const sel = [pdfItem('p1', 'One.pdf', false), pdfItem('p2', 'Two.pdf', false)];
  h.ctx.onOcrStart({ drive: { selectedItems: sel } });

  h.advanceTime(5 * 60 * 1000 + 1);
  sel[0].addonHasFileScopePermission = true;
  h.ctx.onDriveItemsSelected({ drive: { selectedItems: sel } });

  assert.equal(h.fetchCalls.length, 0, 'expired pending queue must not auto-start');
  assert.equal(h.propsStore.OCR_PENDING, undefined, 'expired pending property should be cleaned up');
});

test('Multi-file batch returns concise summary notification instead of joined per-file list', () => {
  const h = createHarness();
  const sel = [
    pdfItem('a', 'A.pdf', true),
    pdfItem('b', 'B.pdf', true),
    pdfItem('c', 'C.pdf', true),
    docItem('d', 'Notes.docx'),
  ];
  const res = h.ctx.onOcrStart({ drive: { selectedItems: sel } });
  assert.equal(res.notification.text, 'Started OCR for 3 PDFs. 1 skipped.');
});

test('View OCR status footer action navigates to buildStatusCard_ without regression', () => {
  const h = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([{ jobId: 'j1', title: 'Report.pdf', action: 'replace', startedAt: 1700000000000 }]),
    },
  });
  const res = h.ctx.onOcrStatus();
  assert.equal(res.navigation.op, 'pushCard');
  assert.equal(res.navigation.card.header.title, 'OCR status');
  assert.match(res.navigation.card.sections[0].widgets[0].text, /Report\.pdf.*Done, file replaced/);
});

test('HTML special characters in file names are escaped in card widgets', () => {
  const h = createHarness();
  const card = h.ctx.onDriveItemsSelected({
    drive: { selectedItems: [pdfItem('f1', 'A & B <Draft>.pdf', true)] },
  });
  const row = card.sections[0].widgets.find((w) => w.type === 'DecoratedText');
  assert.equal(row.text, 'A &amp; B &lt;Draft&gt;.pdf');
});

test('Drive card reconciles finished and expired jobs on load, updating PROP_JOBS and unlocking actions', () => {
  const h = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([
        { jobId: 'j_done', fileId: 'f_done', title: 'Done.pdf', action: 'replace', startedAt: 1700000000000 },
        { jobId: 'j_exp', fileId: 'f_exp', title: 'Expired.pdf', action: 'replace', startedAt: 1700000000000 },
      ]),
    },
    driveFiles: {
      f_done: { md5Checksum: 'md5_done', appProperties: { ocrPrevRev: 'rev1', ocrMd5: 'md5_done' } },
      f_exp: { md5Checksum: 'md5_plain', appProperties: {} },
    },
    onFetch(url) {
      if (url.endsWith('/jobs/status')) {
        return {
          getResponseCode() { return 200; },
          getContentText() {
            return JSON.stringify({
              jobs: {
                j_done: { status: 'done', action: 'replace', pages: 4, run_s: 3.1 },
                j_exp: { status: 'expired' },
              },
            });
          },
        };
      }
    },
  });

  const card = h.ctx.onDriveItemsSelected({
    drive: {
      selectedItems: [
        pdfItem('f_done', 'Done.pdf', true),
        pdfItem('f_exp', 'Expired.pdf', true),
      ],
    },
  });

  const statusCalls = h.fetchCalls.filter((c) => c.url.endsWith('/jobs/status'));
  assert.equal(statusCalls.length, 1);

  const savedJobs = JSON.parse(h.propsStore.OCR_JOBS);
  assert.equal(savedJobs[0].status, 'done');
  assert.equal(savedJobs[1].status, 'expired');

  const rows = card.sections[0].widgets.filter((w) => w.type === 'DecoratedText');
  assert.equal(rows[0].bottomLabel, 'OCR done, can be reverted');
  assert.equal(rows[1].bottomLabel, 'Ready');

  const actions = card.sections[1].widgets;
  const startBtn = actions.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrStart');
  const revertBtn = actions.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrRevert');
  assert.equal(startBtn.text, 'Start OCR (1)');
  assert.equal(revertBtn.text, 'Revert OCR (1)');
});

test('Idle selection does not call /jobs/status even when unrelated jobs are active in PROP_JOBS', () => {
  const h = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([
        { jobId: 'j_other', fileId: 'f_other', title: 'Other.pdf', action: 'replace', startedAt: 1700000000000 },
      ]),
    },
  });

  const card = h.ctx.onDriveItemsSelected({
    drive: { selectedItems: [pdfItem('f_idle', 'Idle.pdf', true)] },
  });

  const statusCalls = h.fetchCalls.filter((c) => c.url.endsWith('/jobs/status'));
  assert.equal(statusCalls.length, 0);
  const row = card.sections[0].widgets.find((w) => w.type === 'DecoratedText');
  assert.equal(row.bottomLabel, 'Ready');
});

test('Failed job shows inline failure note on Drive card and retries cleanly in runAction_ without false skip', () => {
  const h = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([
        { jobId: 'j_fail', fileId: 'f_fail', title: 'Scanned_Invoice_04.pdf', action: 'replace', startedAt: 1700000000000 },
      ]),
    },
    onFetch(url, params) {
      if (url.endsWith('/jobs/status')) {
        return {
          getResponseCode() { return 200; },
          getContentText() {
            return JSON.stringify({
              jobs: {
                j_fail: { status: 'error', action: 'replace', error: 'invalid_pdf' },
              },
            });
          },
        };
      }
      if (url.endsWith('/jobs/batch')) {
        const body = JSON.parse(params.payload);
        const results = (body.items || []).map((item) => ({
          fileId: item.fileId,
          http: 202,
          status: 'queued',
          jobId: 'j_retry',
        }));
        return {
          getResponseCode() { return 200; },
          getContentText() { return JSON.stringify({ results, queued: results.length }); },
        };
      }
      if (url.endsWith('/jobs')) {
        const body = JSON.parse(params.payload);
        return {
          getResponseCode() { return 202; },
          getContentText() { return JSON.stringify({ jobId: 'j_retry', fileId: body.fileId }); },
        };
      }
    },
  });

  const sel = [pdfItem('f_fail', 'Scanned_Invoice_04.pdf', true)];
  const card = h.ctx.onDriveItemsSelected({ drive: { selectedItems: sel } });

  const row = card.sections[0].widgets.find((w) => w.type === 'DecoratedText');
  assert.equal(row.bottomLabel, '<font color="#ba1a1a">Last OCR failed: Invalid PDF</font>');
  const startBtn = card.sections[1].widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrStart');
  assert.ok(startBtn, 'Start OCR should be enabled for failed job');
  assert.equal(startBtn.text, 'Start OCR (1)');

  // Now simulate clicking Start OCR directly while PROP_JOBS still has an unrefreshed failed job
  h.propsStore.OCR_JOBS = JSON.stringify([
    { jobId: 'j_fail', fileId: 'f_fail', title: 'Scanned_Invoice_04.pdf', action: 'replace', startedAt: 1700000000000 },
  ]);
  const res = h.ctx.onOcrStart({ drive: { selectedItems: sel } });
  assert.equal(res.notification.text, 'Started OCR for 1 PDF.');
  assert.doesNotMatch(res.notification.text, /skipped/i);
});

test('Action-aware active labels distinguish replace, revert, and non-blocking flatten', () => {
  const h = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([
        { jobId: 'j_rep', fileId: 'f_rep', title: 'Replacing.pdf', action: 'replace', startedAt: 1700000000000 },
        { jobId: 'j_rev', fileId: 'f_rev', title: 'Reverting.pdf', action: 'revert', startedAt: 1700000000000 },
        { jobId: 'j_flat_ready', fileId: 'f_flat_ready', title: 'Contract_Draft.pdf', action: 'flatten', startedAt: 1700000000000 },
        { jobId: 'j_flat_rev', fileId: 'f_flat_rev', title: 'AlreadyOcr.pdf', action: 'flatten', startedAt: 1700000000000 },
      ]),
    },
    driveFiles: {
      f_flat_rev: { md5Checksum: 'abc', appProperties: { ocrPrevRev: 'rev1', ocrMd5: 'abc' } },
    },
    onFetch(url, params) {
      if (url.endsWith('/jobs/status')) {
        return {
          getResponseCode() { return 200; },
          getContentText() {
            return JSON.stringify({
              jobs: {
                j_rep: { status: 'running', action: 'replace', stage: 'ocr' },
                j_rev: { status: 'running', action: 'revert', stage: 'reverting' },
                j_flat_ready: { status: 'running', action: 'flatten', stage: 'ocr' },
                j_flat_rev: { status: 'running', action: 'flatten', stage: 'ocr' },
              },
            });
          },
        };
      }
      if (url.endsWith('/jobs/batch')) {
        const body = JSON.parse(params.payload);
        const results = (body.items || []).map((item) => ({
          fileId: item.fileId,
          http: 202,
          status: 'queued',
          jobId: 'j_new_' + item.fileId,
        }));
        return {
          getResponseCode() { return 200; },
          getContentText() { return JSON.stringify({ results, queued: results.length }); },
        };
      }
      if (url.endsWith('/jobs')) {
        const body = JSON.parse(params.payload);
        return {
          getResponseCode() { return 202; },
          getContentText() { return JSON.stringify({ jobId: 'j_new_' + body.fileId, fileId: body.fileId }); },
        };
      }
    },
  });

  const sel = [
    pdfItem('f_rep', 'Replacing.pdf', true),
    pdfItem('f_rev', 'Reverting.pdf', true),
    pdfItem('f_flat_ready', 'Contract_Draft.pdf', true),
    pdfItem('f_flat_rev', 'AlreadyOcr.pdf', true),
  ];
  const card = h.ctx.onDriveItemsSelected({ drive: { selectedItems: sel } });

  const rows = card.sections[0].widgets.filter((w) => w.type === 'DecoratedText');
  assert.equal(rows[0].bottomLabel, 'OCR in progress');
  assert.equal(rows[1].bottomLabel, 'Revert in progress');
  assert.equal(rows[2].bottomLabel, 'Flatten copy in progress');
  assert.equal(rows[3].bottomLabel, 'Flatten copy in progress');

  const actions = card.sections[1].widgets;
  const startBtn = actions.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrStart');
  const revertBtn = actions.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrRevert');
  assert.equal(startBtn.text, 'Start OCR (1)');
  assert.equal(revertBtn.text, 'Revert OCR (1)');

  // Flatten job must not cause runAction_('replace') or runAction_('revert') to skip the source PDF
  const startRes = h.ctx.onOcrStart({ drive: { selectedItems: [pdfItem('f_flat_ready', 'Contract_Draft.pdf', true)] } });
  assert.equal(startRes.notification.text, 'Started OCR for 1 PDF.');

  const revertRes = h.ctx.onOcrRevert({ drive: { selectedItems: [pdfItem('f_flat_rev', 'AlreadyOcr.pdf', true)] } });
  assert.equal(revertRes.notification.text, 'Started Revert for 1 PDF.');
});

test('Combined reconciled card matches approved layout: done revertible, red failed note, non-blocking flatten', () => {
  const h = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([
        { jobId: 'j1', fileId: 'f1', title: 'Quarterly_Scan_2026.pdf', action: 'replace', startedAt: 1700000000000 },
        { jobId: 'j2', fileId: 'f2', title: 'Scanned_Invoice_04.pdf', action: 'replace', startedAt: 1700000000000 },
        { jobId: 'j3', fileId: 'f3', title: 'Contract_Draft.pdf', action: 'flatten', startedAt: 1700000000000 },
      ]),
    },
    driveFiles: {
      f1: { md5Checksum: 'm1', appProperties: { ocrPrevRev: 'r1', ocrMd5: 'm1' } },
      f2: { md5Checksum: 'm2', appProperties: {} },
      f3: { md5Checksum: 'm3', appProperties: {} },
    },
    onFetch(url) {
      if (url.endsWith('/jobs/status')) {
        return {
          getResponseCode() { return 200; },
          getContentText() {
            return JSON.stringify({
              jobs: {
                j1: { status: 'done', action: 'replace', pages: 5, run_s: 6.0 },
                j2: { status: 'error', action: 'replace', error: 'invalid_pdf' },
                j3: { status: 'running', action: 'flatten', stage: 'ocr' },
              },
            });
          },
        };
      }
    },
  });

  const card = h.ctx.onDriveItemsSelected({
    drive: {
      selectedItems: [
        pdfItem('f1', 'Quarterly_Scan_2026.pdf', true),
        pdfItem('f2', 'Scanned_Invoice_04.pdf', true),
        pdfItem('f3', 'Contract_Draft.pdf', true),
      ],
    },
  });

  const summary = card.sections[0];
  assert.equal(summary.header, 'Selected files (3)');
  assert.equal(summary.widgets[0].text, '2 PDFs ready, 1 revertible.');
  const rows = summary.widgets.filter((w) => w.type === 'DecoratedText');
  assert.equal(rows[0].bottomLabel, 'OCR done, can be reverted');
  assert.equal(rows[1].bottomLabel, '<font color="#ba1a1a">Last OCR failed: Invalid PDF</font>');
  assert.equal(rows[2].bottomLabel, 'Flatten copy in progress');

  const actions = card.sections[1].widgets;
  const startBtn = actions.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrStart');
  const revertBtn = actions.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrRevert');
  assert.equal(startBtn.text, 'Start OCR (2)');
  assert.equal(startBtn.style, 'FILLED');
  assert.equal(revertBtn.text, 'Revert OCR (1)');
  assert.equal(revertBtn.style, 'TEXT');
  assert.equal(card.fixedFooter.primaryButton.text, 'View OCR status');
});

test('Server unreachable during Drive card load shows warning with Refresh status and falls back to isOurResult_', () => {
  let failNetwork = true;
  const h = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([
        { jobId: 'j_done_offline', fileId: 'f_done', title: 'Finished.pdf', action: 'replace', startedAt: 1700000000000 },
        { jobId: 'j_still_running', fileId: 'f_run', title: 'Running.pdf', action: 'replace', startedAt: 1700000000000 },
      ]),
    },
    driveFiles: {
      f_done: { md5Checksum: 'm_done', appProperties: { ocrPrevRev: 'rev1', ocrMd5: 'm_done' } },
      f_run: { md5Checksum: 'm_run', appProperties: {} },
    },
    onFetch(url) {
      if (url.endsWith('/jobs/status')) {
        if (failNetwork) throw new Error('Connection refused');
        return {
          getResponseCode() { return 200; },
          getContentText() {
            return JSON.stringify({
              jobs: {
                j_done_offline: { status: 'done', action: 'replace', pages: 2, run_s: 2.0 },
                j_still_running: { status: 'done', action: 'replace', pages: 1, run_s: 1.5 },
              },
            });
          },
        };
      }
    },
  });

  const sel = [
    pdfItem('f_done', 'Finished.pdf', true),
    pdfItem('f_run', 'Running.pdf', true),
  ];
  const card = h.ctx.onDriveItemsSelected({ drive: { selectedItems: sel } });

  // Warning banner section with Refresh status button
  const warningSection = card.sections[0];
  assert.match(warningSection.widgets[0].text, /Could not reach the OCR server/i);
  const refreshBtn = warningSection.widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrDriveRefresh');
  assert.ok(refreshBtn, 'expected Refresh status button');
  assert.equal(refreshBtn.text, 'Refresh status');

  // Completed replacement unlocked via isOurResult_, uncompleted stays OCR in progress
  const summarySection = card.sections[1];
  const rows = summarySection.widgets.filter((w) => w.type === 'DecoratedText');
  assert.equal(rows[0].bottomLabel, 'OCR done, can be reverted');
  assert.equal(rows[1].bottomLabel, 'OCR in progress');

  const actionsSection = card.sections[2];
  const revertBtn = actionsSection.widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrRevert');
  assert.ok(revertBtn, 'Revert OCR should be unlocked via Drive metadata fallback');
  assert.equal(revertBtn.text, 'Revert OCR (1)');

  // Clicking Refresh status once server recovers reconciles and clears the warning banner
  failNetwork = false;
  const refreshed = h.ctx.onOcrDriveRefresh({ drive: { selectedItems: sel } });
  assert.equal(refreshed.navigation.op, 'updateCard');
  assert.equal(refreshed.navigation.card.sections[0].header, 'Selected files (2)');
});

test('syncActiveJobs_ caps POST /jobs/status payload at MAX_JOBS (10)', () => {
  const twelveJobs = [];
  for (let i = 1; i <= 12; i++) {
    twelveJobs.push({ jobId: 'j' + i, fileId: 'f' + i, title: 'F' + i + '.pdf', action: 'replace', startedAt: 1700000000000 });
  }
  const h = createHarness({
    initialProps: { OCR_JOBS: JSON.stringify(twelveJobs) },
  });

  h.ctx.syncActiveJobs_(h.ctx.loadJobs_());
  const statusCalls = h.fetchCalls.filter((c) => c.url.endsWith('/jobs/status'));
  assert.equal(statusCalls.length, 1);
  const payload = JSON.parse(statusCalls[0].params.payload);
  assert.equal(payload.jobIds.length, 10);
});

let passed = 0;
for (const t of tests) {
  try {
    t.fn();
    console.log('PASS:', t.name);
    passed++;
  } catch (err) {
    console.error('FAIL:', t.name);
    console.error(err);
    process.exitCode = 1;
  }
}
console.log(`\n${passed}/${tests.length} tests passed.`);
