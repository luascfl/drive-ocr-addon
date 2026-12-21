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
  const recordedParagraphs = [];
  const recordedNotifications = [];
  const stats = {
    driveGetCalls: 0,
    fetchAllCalls: 0,
    fetchAllBatchSizes: [],
    fetchCalls,
    tokenCalls: 0,
    propGets: 0,
    propSets: 0,
    propSetKeys: [],
  };
  let nowMs = opts.nowMs || 1700000000000;
  let jobCounter = 0;

  function makeResponse(code, body) {
    return {
      getResponseCode() { return code; },
      getContentText() { return typeof body === 'string' ? body : JSON.stringify(body); },
    };
  }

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
        setText(t) {
          w.text = t;
          recordedParagraphs.push({ text: t });
          return this;
        },
        get type() { return w.type; },
        get text() { return w.text; },
      };
    },
    newDecoratedText() {
      const w = { type: 'DecoratedText', text: '', bottomLabel: '', topLabel: '', wrapText: false };
      return {
        setText(t) {
          w.text = t;
          recordedParagraphs.push({ text: t });
          return this;
        },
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
        setText(t) {
          n.text = t;
          recordedNotifications.push(t);
          return this;
        },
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
        getProperty(k) {
          stats.propGets++;
          return Object.prototype.hasOwnProperty.call(propsStore, k) ? propsStore[k] : null;
        },
        setProperty(k, v) {
          stats.propSets++;
          stats.propSetKeys.push(k);
          propsStore[k] = String(v);
        },
        deleteProperty(k) { delete propsStore[k]; },
      };
    },
  };

  const Drive = {
    Files: {
      get(id) {
        stats.driveGetCalls++;
        if (opts.forbidSerialDriveGet) {
          throw new Error('Serial Drive.Files.get should not be called');
        }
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
        remove(k) {
          if (opts.cacheRemoveThrows) throw new Error('cache unavailable');
          scriptCache.delete(k);
        },
      };
    },
  };

  const UrlFetchApp = {
    fetchAll(reqs) {
      const list = reqs || [];
      stats.fetchAllCalls++;
      stats.fetchAllBatchSizes.push(list.length);
      return list.map((req) => {
        if (opts.onDriveFetch) {
          const res = opts.onDriveFetch(req);
          return Array.isArray(res) ? makeResponse(res[0], res[1]) : res;
        }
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
      if (opts.onFetch) {
        const res = opts.onFetch(url, params);
        if (res instanceof Error) throw res;
        return Array.isArray(res) ? makeResponse(res[0], res[1]) : res;
      }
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

  const ScriptApp = {
    getOAuthToken() {
      stats.tokenCalls++;
      return opts.oauthToken || 'fake-token';
    },
  };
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
    Date: opts.Date || DateProxy,
    JSON,
    Array,
    String,
    Error,
    encodeURIComponent,
  };
  vm.createContext(sandbox);
  const codeSource = opts.ocrUrl ? CODE_SOURCE.replace('__OCR_URL__', opts.ocrUrl) : CODE_SOURCE;
  vm.runInContext(codeSource, sandbox, { filename: 'Code.gs' });

  return {
    ctx: sandbox,
    stats,
    propsStore,
    scriptCache,
    fetchCalls,
    recordedParagraphs,
    recordedNotifications,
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
  assert.ok(h.fetchCalls[0].url.endsWith('/jobs/batch'));
  assert.deepEqual(JSON.parse(h.fetchCalls[0].params.payload).items.map((it) => it.fileId), ['p1']);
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
  assert.ok(h.fetchCalls[1].url.endsWith('/jobs/batch'));
  assert.deepEqual(JSON.parse(h.fetchCalls[1].params.payload).items.map((it) => it.fileId), ['p2']);
  const cont2 = c2.sections[1].widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrContinue');
  assert.equal(cont2.text, 'Grant access to next PDF (1 left)');

  // User clicks Grant access to next PDF (1 left) -> prompts for p3
  const r3 = h.ctx.onOcrContinue({ drive: { selectedItems: sel } });
  assert.deepEqual(r3.requestedFileScopes, ['p3']);

  // User clicks Allow for p3 -> auto-starts p3, queue cleared
  sel[2].addonHasFileScopePermission = true;
  const c3 = h.ctx.onDriveItemsSelected({ drive: { selectedItems: sel } });
  assert.equal(h.fetchCalls.length, 3);
  assert.ok(h.fetchCalls[2].url.endsWith('/jobs/batch'));
  assert.deepEqual(JSON.parse(h.fetchCalls[2].params.payload).items.map((it) => it.fileId), ['p3']);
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

test('page_too_large formats page-specific detail and falls back cleanly without details', () => {
  const h = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([
        {
          jobId: 'j-old',
          fileId: 'f-old',
          title: 'Legacy_Map.pdf',
          action: 'replace',
          status: 'error',
          error: 'page_too_large',
        },
        {
          jobId: 'j-page3',
          fileId: 'f-page3',
          title: 'Blueprint_Map.pdf',
          action: 'replace',
          status: 'error',
          error: 'page_too_large',
          error_details: { page: 3 },
        },
      ]),
    },
  });

  const card = h.ctx.buildStatusCard_();
  const recent = card.sections.find((s) => s.header === 'Recent jobs');
  assert.ok(recent, 'expected Recent jobs section');

  const paragraphs = recent.widgets.filter((w) => w.type === 'TextParagraph');
  assert.equal(paragraphs.length, 2);
  assert.match(paragraphs[0].text, /Blueprint_Map\.pdf/);
  assert.match(paragraphs[0].text, /Failed: Page too large/);
  assert.match(paragraphs[0].text, /Page 3 exceeds the maximum allowed dimensions\. Resize or split the PDF and try again\./);
  assert.match(paragraphs[1].text, /Legacy_Map\.pdf/);
  assert.match(paragraphs[1].text, /Failed: Page too large/);
  assert.match(paragraphs[1].text, /A page exceeds the maximum allowed dimensions\. Resize or split the PDF and try again\./);

  const buttons = recent.widgets.filter((w) => w.type === 'TextButton');
  assert.equal(buttons.length, 0, 'page_too_large should not render a recovery button');
});

test('ocr_timeout formats plain-language error and renders Retry button only when fileId is present', () => {
  const h = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([
        {
          jobId: 'j-no-file',
          title: 'Missing_Id.pdf',
          action: 'replace',
          status: 'error',
          error: 'ocr_timeout',
        },
        {
          jobId: 'j-timeout',
          fileId: 'f-ledger',
          title: 'Archive_Ledger.pdf',
          action: 'flatten',
          status: 'error',
          error: 'ocr_timeout',
        },
      ]),
    },
  });

  const card = h.ctx.buildStatusCard_();
  const recent = card.sections.find((s) => s.header === 'Recent jobs');
  assert.ok(recent, 'expected Recent jobs section');

  const paragraphs = recent.widgets.filter((w) => w.type === 'TextParagraph');
  assert.match(paragraphs[0].text, /Archive_Ledger\.pdf/);
  assert.match(paragraphs[0].text, /Failed: OCR timed out/);
  assert.match(paragraphs[0].text, /Processing took too long to finish\. Try again, or split a large PDF into smaller files\./);

  const retryBtns = recent.widgets.filter((w) => w.type === 'TextButton' && w.text === 'Retry Archive_Ledger.pdf');
  assert.equal(retryBtns.length, 1, 'expected Retry button only for job with fileId');
  assert.equal(retryBtns[0].action.functionName, 'onOcrRecover');
  assert.deepEqual(Object.assign({}, retryBtns[0].action.parameters), {
    fileId: 'f-ledger',
    title: 'Archive_Ledger.pdf',
    action: 'flatten',
    origAction: 'flatten',
  });
});

test('startJob_ handles HTTP 400 unsupported language by clearing language cache and throwing plain-language error', () => {
  const h = createHarness({
    onFetch() {
      return {
        getResponseCode() { return 400; },
        getContentText() { return JSON.stringify({ error: 'unsupported language' }); },
      };
    },
  });
  h.scriptCache.set('OCR_SERVER_HEALTH', JSON.stringify(['por', 'eng', 'fra']));

  assert.throws(
    () => h.ctx.startJob_(pdfItem('f1', 'Scan.pdf', true), 'replace', 'fra'),
    (err) => {
      assert.match(err.message, /language/i);
      assert.doesNotMatch(err.message, /HTTP 400/);
      return true;
    },
  );
  assert.equal(h.scriptCache.has('OCR_SERVER_HEALTH'), false, 'expected HEALTH_CACHE_KEY to be removed from ScriptCache');

  // Cache removal failure must not mask the user-facing error message
  const hThrow = createHarness({
    cacheRemoveThrows: true,
    onFetch() {
      return {
        getResponseCode() { return 400; },
        getContentText() { return JSON.stringify({ error: 'unsupported language' }); },
      };
    },
  });
  assert.throws(
    () => hThrow.ctx.startJob_(pdfItem('f1', 'Scan.pdf', true), 'replace', 'fra'),
    (err) => {
      assert.match(err.message, /language/i);
      assert.doesNotMatch(err.message, /cache unavailable/);
      return true;
    },
  );

  // Other HTTP 400 validation errors return a plain-language message instead of Server error (HTTP 400)
  const hOther = createHarness({
    onFetch() {
      return {
        getResponseCode() { return 400; },
        getContentText() { return JSON.stringify({ error: 'invalid fileId' }); },
      };
    },
  });
  assert.throws(
    () => hOther.ctx.startJob_(pdfItem('bad', 'Scan.pdf', true), 'replace', 'por+eng'),
    (err) => {
      assert.doesNotMatch(err.message, /Server error \(HTTP 400\)/);
      assert.match(err.message, /rejected/i);
      return true;
    },
  );
});

test('Completed recent jobs format duration with formatDuration_ and omit Saved in add-on history', () => {
  const h = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([
        {
          jobId: 'j-done',
          fileId: 'f-q',
          title: 'Quarterly_Scan_2026.pdf',
          action: 'replace',
          status: 'done',
          pages: 14,
          run_s: 756,
          rotated: 90,
          result_id: 'f-q',
        },
      ]),
    },
  });

  const card = h.ctx.buildStatusCard_();
  const recent = card.sections.find((s) => s.header === 'Recent jobs');
  assert.ok(recent);
  const para = recent.widgets.find((w) => w.type === 'TextParagraph');
  assert.match(para.text, /Quarterly_Scan_2026\.pdf/);
  assert.match(para.text, /Done, file replaced/);
  assert.match(para.text, /14 pages, 12 min 36 s, rotated 90°/);
  assert.doesNotMatch(para.text, /756 s/);
  assert.doesNotMatch(para.text, /Saved in add-on history/);
});

test('escapeHtml_ unit tests', () => {
  const { ctx } = createHarness();
  assert.equal(ctx.escapeHtml_(null), '');
  assert.equal(ctx.escapeHtml_(undefined), '');
  assert.equal(ctx.escapeHtml_(''), '');
  assert.equal(ctx.escapeHtml_('R&D report.pdf'), 'R&amp;D report.pdf');
  assert.equal(
    ctx.escapeHtml_('<b>Canary</b> <a href="https://example.invalid">link</a>.pdf'),
    '&lt;b&gt;Canary&lt;/b&gt; &lt;a href=&quot;https://example.invalid&quot;&gt;link&lt;/a&gt;.pdf'
  );
  assert.equal(
    ctx.escapeHtml_("O'Reilly & \"Friends\" <1>.pdf"),
    'O&#39;Reilly &amp; &quot;Friends&quot; &lt;1&gt;.pdf'
  );
  assert.equal(ctx.escapeHtml_(42), '42');
});

test('Canary HTML strings are single-escaped across all TextParagraph and DecoratedText sinks', () => {
  const canaryTitle = '<b>Canary</b> <a href="https://example.invalid">link</a>.pdf';
  const canaryNote = '<b>note</b> <a href="https://example.invalid">click</a>';
  const canaryError = '<i>err</i> <a href="https://example.invalid">bad</a>';

  const h = createHarness({
    onFetch(url, params) {
      if (params && params.method === 'post' && url.endsWith('/jobs/batch')) {
        const body = JSON.parse(params.payload);
        return {
          getResponseCode: () => 200,
          getContentText: () => JSON.stringify({
            results: (body.items || []).map((it) => ({ fileId: it.fileId, http: 202, status: 'queued', jobId: 'job-canary' })),
            queued: (body.items || []).length,
          }),
        };
      }
      if (params && params.method === 'post' && url.endsWith('/jobs/status')) {
        return {
          getResponseCode: () => 200,
          getContentText: () => JSON.stringify({
            jobs: {
              'job-canary': {
                status: 'error',
                note: canaryNote,
                error: canaryError,
              },
            },
          }),
        };
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  // 1. onDriveItemsSelected without a pending job
  h.ctx.onDriveItemsSelected({
    drive: {
      selectedItems: [
        {
          id: 'file-1',
          title: canaryTitle,
          mimeType: 'application/pdf',
          addonHasFileScopePermission: true,
        },
        {
          id: 'file-2',
          title: 'R&D <notes>.txt',
          mimeType: 'text/plain',
          addonHasFileScopePermission: false,
        },
      ],
    },
  });

  // 2. onDriveItemsSelected with a pending job (exercises startJob_ -> started[] -> TextParagraph)
  h.propsStore.OCR_PENDING = JSON.stringify({
    id: 'file-1',
    action: 'replace',
    t: h.ctx.Date.now(),
  });
  h.ctx.onDriveItemsSelected({
    drive: {
      selectedItems: [
        {
          id: 'file-1',
          title: canaryTitle,
          mimeType: 'application/pdf',
          addonHasFileScopePermission: true,
        },
      ],
    },
  });

  // Verify PROP_JOBS keeps the raw unescaped title (no double-escaping)
  const storedJobs = JSON.parse(h.propsStore.OCR_JOBS);
  assert.equal(storedJobs.length, 1);
  assert.equal(storedJobs[0].title, canaryTitle);

  // 3. onOcrStatus (exercises buildStatusCard_ -> TextParagraph)
  h.ctx.onOcrStatus();

  const unescapedHits = h.recordedParagraphs.filter(
    (p) =>
      p.text.includes('<b>Canary</b>') ||
      p.text.includes('<a href="https://example.invalid">') ||
      p.text.includes('<b>note</b>') ||
      p.text.includes('<i>err</i>') ||
      p.text.includes('<notes>')
  );
  const escapedHits = h.recordedParagraphs.filter(
    (p) =>
      p.text.includes('&lt;b&gt;Canary&lt;/b&gt;') ||
      p.text.includes('&lt;a href=')
  );

  assert.equal(unescapedHits.length, 0, 'Found unescaped HTML in TextParagraph: ' + JSON.stringify(unescapedHits));
  assert.ok(escapedHits.length >= 4, 'Expected escaped canary in item list, started banner, and status card; got ' + escapedHits.length);

  // Verify literal ampersand is escaped once (not double-escaped)
  const ampParagraph = h.recordedParagraphs.find((p) => p.text.includes('R&amp;D &lt;notes&gt;.txt'));
  assert.ok(ampParagraph, 'Expected R&D <notes>.txt to be single-escaped');
  assert.ok(!ampParagraph.text.includes('&amp;amp;'), 'Detected double-escaped ampersand');
});

test('Error messages in pending start are HTML-escaped', () => {
  const h = createHarness({
    onFetch() {
      throw new Error('<b>Boom</b> <a href="https://example.invalid">x</a>');
    },
  });

  h.propsStore.OCR_PENDING = JSON.stringify({
    id: 'file-err',
    action: 'replace',
    t: h.ctx.Date.now(),
  });

  h.ctx.onDriveItemsSelected({
    drive: {
      selectedItems: [
        {
          id: 'file-err',
          title: 'normal.pdf',
          mimeType: 'application/pdf',
          addonHasFileScopePermission: true,
        },
      ],
    },
  });

  const errPara = h.recordedParagraphs.find((p) => p.text.includes('&lt;b&gt;Boom&lt;/b&gt;'));
  assert.ok(errPara, 'Expected caught error message to be HTML-escaped');
  assert.ok(!errPara.text.includes('<b>Boom</b>'));
  assert.ok(!errPara.text.includes('<a href='));
});

test('Notification text remains unescaped plain text', () => {
  const canaryError = '<b>Canary</b> & R&D';
  const h = createHarness({
    onFetch() {
      throw new Error(canaryError);
    },
  });

  h.ctx.onOcrStart({
    drive: {
      selectedItems: [
        {
          id: 'file-notify',
          title: 'normal.pdf',
          mimeType: 'application/pdf',
          addonHasFileScopePermission: true,
        },
      ],
    },
  });

  assert.equal(h.recordedNotifications.length, 1);
  assert.equal(h.recordedNotifications[0], '1 failed (' + canaryError + ').');
});

test('Start OCR (1) on 1 ready PDF and 1 revertible PDF sends exactly 1 POST /jobs request', () => {
  const h = createHarness({
    driveFiles: {
      f_ready: { md5Checksum: 'plain', appProperties: {} },
      f_rev: { md5Checksum: 'abc123', appProperties: { ocrPrevRev: 'rev1', ocrMd5: 'abc123' } },
    },
  });
  const sel = [
    pdfItem('f_ready', 'NewScan.pdf', true),
    pdfItem('f_rev', 'AlreadyOcrd.pdf', true),
  ];

  const card = h.ctx.onDriveItemsSelected({ drive: { selectedItems: sel } });
  const startBtn = card.sections[1].widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrStart');
  assert.equal(startBtn.text, 'Start OCR (1)');

  const res = h.ctx.onOcrStart({ drive: { selectedItems: sel } });
  const postBatches = h.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch'));
  assert.equal(postBatches.length, 1);
  const batchItems = JSON.parse(postBatches[0].params.payload).items;
  assert.equal(batchItems.length, 1);
  assert.equal(batchItems[0].fileId, 'f_ready');
  assert.equal(batchItems[0].action, 'replace');
  assert.equal(res.notification.text, 'Started OCR for 1 PDF. 1 skipped.');
});

test('Revert OCR (1) on 1 revertible PDF and 2 ungranted PDFs sends 1 revert request and zero requestFileScope prompts', () => {
  const h = createHarness({
    driveFiles: {
      f_rev: { md5Checksum: 'abc123', appProperties: { ocrPrevRev: 'rev1', ocrMd5: 'abc123' } },
    },
  });
  const sel = [
    pdfItem('f_rev', 'Done.pdf', true),
    pdfItem('f_ungranted_1', 'Locked1.pdf', false),
    pdfItem('f_ungranted_2', 'Locked2.pdf', false),
  ];

  const card = h.ctx.onDriveItemsSelected({ drive: { selectedItems: sel } });
  const revertBtn = card.sections[1].widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrRevert');
  assert.equal(revertBtn.text, 'Revert OCR (1)');

  const res = h.ctx.onOcrRevert({ drive: { selectedItems: sel } });
  assert.equal(res.type, 'ActionResponse');
  assert.equal(h.propsStore.OCR_PENDING, undefined, 'revert must not queue ungranted files');
  const postBatches = h.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch'));
  assert.equal(postBatches.length, 1);
  const batchItems = JSON.parse(postBatches[0].params.payload).items;
  assert.equal(batchItems.length, 1);
  assert.equal(batchItems[0].fileId, 'f_rev');
  assert.equal(batchItems[0].action, 'revert');
  assert.equal(res.notification.text, 'Started Revert for 1 PDF. 2 skipped.');
});

test('Selecting 4 ready PDFs displays inline concurrency notice stating up to 2 PDFs can run at once', () => {
  const h = createHarness({
    onHealth() {
      return {
        getResponseCode() { return 200; },
        getContentText() { return JSON.stringify({ ok: true, languages: ['por', 'eng'], max_active_jobs: 2 }); },
      };
    },
  });
  const sel = [
    pdfItem('f1', 'One.pdf', true),
    pdfItem('f2', 'Two.pdf', true),
    pdfItem('f3', 'Three.pdf', true),
    pdfItem('f4', 'Four.pdf', true),
  ];

  const card = h.ctx.onDriveItemsSelected({ drive: { selectedItems: sel } });
  const actions = card.sections[1];
  const paragraphs = actions.widgets.filter((w) => w.type === 'TextParagraph');
  const capNotice = paragraphs.find((w) => /up to 2 PDFs can run at once/i.test(w.text));
  assert.ok(capNotice, 'expected inline concurrency notice in Primary Actions');
  assert.doesNotMatch(capNotice.text, /<font/i);
  assert.ok(!capNotice.text.includes('active_limit'), 'must not expose internal error code');

  // Verify fallback to 2 when /health omits max_active_jobs and accounts for already-active jobs
  const hActive = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([{ jobId: 'j1', fileId: 'other', title: 'Other.pdf', action: 'replace', startedAt: 1700000000000 }]),
    },
  });
  const card2 = hActive.ctx.onDriveItemsSelected({
    drive: { selectedItems: [pdfItem('f1', 'One.pdf', true), pdfItem('f2', 'Two.pdf', true)] },
  });
  const capNotice2 = card2.sections[1].widgets.find((w) => w.type === 'TextParagraph' && /up to 2 PDFs can run at once/i.test(w.text));
  assert.ok(capNotice2, 'expected concurrency notice when toStart + active jobs exceeds limit');
  assert.match(capNotice2.text, /1 already running/);
});

test('Batch with 2 started and 2 failed (HTTP 429 active_limit) pushes OCR status with top red failure notice', () => {
  const h = createHarness({
    onFetch(url, params) {
      if (params && params.method === 'post' && url.endsWith('/jobs/batch')) {
        const body = JSON.parse(params.payload);
        const results = (body.items || []).map((item, idx) => (
          idx < 2
            ? { fileId: item.fileId, http: 202, status: 'queued', jobId: 'job-' + (idx + 1) }
            : {
              fileId: item.fileId,
              http: 429,
              status: 'error',
              error_code: 'active_limit',
              error_details: { active: 2, max_active: 2 },
            }
        ));
        return {
          getResponseCode() { return 200; },
          getContentText() { return JSON.stringify({ results, queued: 2 }); },
        };
      }
      if (params && params.method === 'post' && url.endsWith('/jobs/status')) {
        const body = JSON.parse(params.payload);
        const jobs = {};
        (body.jobIds || []).forEach((id) => { jobs[id] = { status: 'queued', queue_pos: 1, age_s: 1 }; });
        return {
          getResponseCode() { return 200; },
          getContentText() { return JSON.stringify({ jobs }); },
        };
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  const sel = [
    pdfItem('f1', 'One.pdf', true),
    pdfItem('f2', 'Two.pdf', true),
    pdfItem('f3', 'Three.pdf', true),
    pdfItem('f4', 'Four.pdf', true),
  ];

  const res = h.ctx.onOcrStart({ drive: { selectedItems: sel } });
  assert.equal(res.navigation.op, 'pushCard');
  const statusCard = res.navigation.card;
  assert.equal(statusCard.header.title, 'OCR status');
  const topNotice = statusCard.sections[0].widgets[0].text;
  assert.doesNotMatch(topNotice, /<font/i);
  assert.match(topNotice, /2 PDFs could not be started/);
  assert.match(topNotice, /Active job limit reached \(2 of 2 running\)/);
  assert.ok(!topNotice.includes('active_limit'), 'must not expose internal error code');
  assert.match(res.notification.text, /Started OCR for 2 PDFs\./);
  assert.match(res.notification.text, /2 failed \(Active job limit reached \(2 of 2 running\)/);
});

test('Batch with 0 started and 3 failed displays notification with 3 failed and quota error reason', () => {
  const h = createHarness({
    onFetch(url, params) {
      if (params && params.method === 'post' && url.endsWith('/jobs/batch')) {
        const body = JSON.parse(params.payload);
        const results = (body.items || []).map((item) => ({
          fileId: item.fileId,
          http: 429,
          status: 'error',
          error_code: 'active_limit',
          error_details: { active: 2, max_active: 2 },
        }));
        return {
          getResponseCode() { return 200; },
          getContentText() { return JSON.stringify({ results, queued: 0 }); },
        };
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  const sel = [
    pdfItem('f1', 'One.pdf', true),
    pdfItem('f2', 'Two.pdf', true),
    pdfItem('f3', 'Three.pdf', true),
  ];

  const res = h.ctx.onOcrStart({ drive: { selectedItems: sel } });
  assert.equal(res.navigation, null);
  assert.match(res.notification.text, /3 failed/);
  assert.match(res.notification.text, /Active job limit reached \(2 of 2 running\)/);
  assert.ok(!res.notification.text.includes('active_limit'), 'must not expose internal error code');
});

test('onDriveItemsSelected and onOcrContinue enforce the same eligibility rules for replace and revert', () => {
  const h = createHarness({
    driveFiles: {
      f_rev: { md5Checksum: 'abc123', appProperties: { ocrPrevRev: 'rev1', ocrMd5: 'abc123' } },
      f_ready: { md5Checksum: 'plain', appProperties: {} },
    },
    initialProps: {
      OCR_PENDING: JSON.stringify({ ids: ['f_rev', 'f_ready'], action: 'replace', lang: 'por+eng', t: 1700000000000 }),
    },
  });
  const sel = [
    pdfItem('f_rev', 'AlreadyOcrd.pdf', true),
    pdfItem('f_ready', 'NewScan.pdf', true),
  ];
  h.ctx.onDriveItemsSelected({ drive: { selectedItems: sel } });
  const postBatches = h.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch'));
  assert.equal(postBatches.length, 1);
  assert.deepEqual(JSON.parse(postBatches[0].params.payload).items.map((it) => it.fileId), ['f_ready']);

  // Verify onOcrContinue skips ungranted files for revert instead of re-requesting access
  const h2 = createHarness({
    initialProps: {
      OCR_PENDING: JSON.stringify({ ids: ['f_locked'], action: 'revert', lang: 'por+eng', t: 1700000000000 }),
    },
  });
  const contRes = h2.ctx.onOcrContinue({ drive: { selectedItems: [pdfItem('f_locked', 'Locked.pdf', false)] } });
  assert.equal(contRes.type, 'ActionResponse');
  assert.equal(h2.propsStore.OCR_PENDING, undefined);
  assert.equal(contRes.notification.text, '1 skipped.');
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
  assert.equal(row.bottomLabel, 'Last OCR failed: Invalid PDF');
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
  assert.equal(rows[1].bottomLabel, 'Last OCR failed: Invalid PDF');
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

test('Recent jobs Open and recovery buttons include distinct PDF names and preserve full title in action parameters', () => {
  const longTitle = 'Quarterly_Financial_Report_2026_Final_Reviewed.pdf';
  const expectedShortLongTitle = 'Quarterly_Financial_Report_20...';
  assert.equal(expectedShortLongTitle.length, 32);

  const h = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([
        { jobId: 'j1', fileId: 'f1', title: 'Invoice_Jan.pdf', action: 'replace', status: 'done', result_id: 'res-1', startedAt: 1700000000000 },
        { jobId: 'j2', fileId: 'f2', title: 'Contract_Feb.pdf', action: 'replace', status: 'done', result_id: 'res-2', startedAt: 1700000001000 },
        { jobId: 'j3', fileId: 'f3', title: longTitle, action: 'replace', status: 'error', error: 'already_searchable', startedAt: 1700000002000 },
        { jobId: 'j4', fileId: 'f4', title: 'Scan_04.pdf', action: 'replace', status: 'error', error: 'drive_unreachable', startedAt: 1700000003000 },
        { jobId: 'j5', fileId: 'f5', title: 'Locked_05.pdf', action: 'replace', status: 'error', error: 'drive_not_found', startedAt: 1700000004000 },
        { jobId: 'j6', fileId: 'f6', title: 'Expired_06.pdf', action: 'replace', status: 'error', error: 'drive_auth', startedAt: 1700000005000 },
      ]),
    },
  });

  const card = h.ctx.buildStatusCard_();
  const recentSection = card.sections.find((s) => s.header === 'Recent jobs');
  assert.ok(recentSection, 'expected Recent jobs section');

  const buttons = recentSection.widgets.filter((w) => w.type === 'TextButton');
  assert.equal(buttons.length, 6);

  // Recent jobs are rendered in reverse chronological order (j6 -> j1)
  assert.equal(buttons[0].text, 'Re-authorize for Expired_06.pdf');
  assert.equal(buttons[0].action.functionName, 'onOcrRecover');
  assert.equal(buttons[0].action.parameters.title, 'Expired_06.pdf');

  assert.equal(buttons[1].text, 'Grant access to Locked_05.pdf');
  assert.equal(buttons[1].action.functionName, 'onOcrRecover');
  assert.equal(buttons[1].action.parameters.title, 'Locked_05.pdf');

  assert.equal(buttons[2].text, 'Retry Scan_04.pdf');
  assert.equal(buttons[2].action.functionName, 'onOcrRecover');
  assert.equal(buttons[2].action.parameters.title, 'Scan_04.pdf');

  assert.equal(buttons[3].text, 'Flatten and re-OCR ' + expectedShortLongTitle);
  assert.equal(buttons[3].style, 'FILLED');
  assert.equal(buttons[3].action.functionName, 'onOcrRecover');
  assert.equal(buttons[3].action.parameters.title, longTitle);

  assert.equal(buttons[4].text, 'Open Contract_Feb.pdf');
  assert.equal(buttons[4].openLink.url, 'https://drive.google.com/file/d/res-2/view');

  assert.equal(buttons[5].text, 'Open Invoice_Jan.pdf');
  assert.equal(buttons[5].openLink.url, 'https://drive.google.com/file/d/res-1/view');
});

test('Recent jobs button labels normalize whitespace/control chars, fall back to PDF, and keep special characters unescaped', () => {
  const exact32 = '1234567890123456789012345678.pdf';
  assert.equal(exact32.length, 32);

  const h = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([
        { jobId: 'j1', fileId: 'f1', title: '', action: 'replace', status: 'done', result_id: 'res-1', startedAt: 1700000000000 },
        { jobId: 'j2', fileId: 'f2', title: '   \n\t\r\u0000  ', action: 'replace', status: 'error', error: 'drive_error', startedAt: 1700000001000 },
        { jobId: 'j3', fileId: 'f3', title: null, action: 'replace', status: 'error', error: 'drive_not_found', startedAt: 1700000002000 },
        { jobId: 'j4', fileId: 'f4', title: 'A & B <Draft>\n\t2026.pdf', action: 'replace', status: 'done', result_id: 'res-4', startedAt: 1700000003000 },
        { jobId: 'j5', fileId: 'f5', title: exact32, action: 'replace', status: 'done', result_id: 'res-5', startedAt: 1700000004000 },
      ]),
    },
  });

  const card = h.ctx.buildStatusCard_();
  const recentSection = card.sections.find((s) => s.header === 'Recent jobs');
  assert.ok(recentSection, 'expected Recent jobs section');

  const buttons = recentSection.widgets.filter((w) => w.type === 'TextButton');
  assert.equal(buttons.length, 5);

  // Reverse chronological order (j5 -> j1)
  assert.equal(buttons[0].text, 'Open ' + exact32);
  assert.equal(buttons[1].text, 'Open A & B <Draft> 2026.pdf');
  assert.equal(buttons[2].text, 'Grant access to PDF');
  assert.equal(buttons[3].text, 'Retry PDF');
  assert.equal(buttons[4].text, 'Open PDF');

  // Adjacent TextParagraph still HTML-escapes special characters
  const paragraphs = recentSection.widgets.filter((w) => w.type === 'TextParagraph');
  assert.match(paragraphs[1].text, /A &amp; B &lt;Draft&gt;/);
});

test('Failed recent jobs render recovery buttons with expected action parameters', () => {
  const h = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([
        {
          jobId: 'j-err-default',
          fileId: 'f-retry',
          title: 'RetryMe.pdf',
          status: 'error',
          error: 'drive_error',
          startedAt: 1700000000000,
        },
        {
          jobId: 'j-err-searchable',
          fileId: 'f-flat',
          title: 'Searchable.pdf',
          status: 'error',
          error: 'already_searchable',
          action: 'replace',
          startedAt: 1700000001000,
        },
      ]),
    },
  });

  const res = h.ctx.onOcrStatus();
  assert.equal(res.navigation.op, 'pushCard');
  assert.equal(h.fetchCalls.length, 0, 'cached terminal jobs should not trigger network polling');

  const recentSection = res.navigation.card.sections.find((s) => s.header === 'Recent jobs');
  assert.ok(recentSection, 'expected Recent jobs section');

  const buttons = recentSection.widgets.filter((w) => w.type === 'TextButton');
  assert.equal(buttons.length, 2);

  // Recent jobs are rendered newest-first
  const flattenBtn = buttons[0];
  assert.equal(flattenBtn.text, 'Flatten and re-OCR Searchable.pdf');
  assert.equal(flattenBtn.style, 'FILLED');
  assert.equal(flattenBtn.action.functionName, 'onOcrRecover');
  assert.deepEqual(Object.assign({}, flattenBtn.action.parameters), {
    fileId: 'f-flat',
    title: 'Searchable.pdf',
    action: 'flatten',
    origAction: 'replace',
  });

  const retryBtn = buttons[1];
  assert.equal(retryBtn.text, 'Retry RetryMe.pdf');
  assert.equal(retryBtn.action.functionName, 'onOcrRecover');
  assert.deepEqual(Object.assign({}, retryBtn.action.parameters), {
    fileId: 'f-retry',
    title: 'RetryMe.pdf',
    action: 'replace',
    origAction: 'replace',
  });
});

test('Active job with unknown or empty non-terminal status renders escaped status or Processing fallback', () => {
  const h = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([
        { jobId: 'j-empty', title: 'Empty.pdf', startedAt: 1700000000000 },
        { jobId: 'j-custom', title: 'Custom.pdf', startedAt: 1700000001000 },
      ]),
    },
    onFetch(url, params) {
      if (params && params.method === 'post' && url.endsWith('/jobs/status')) {
        return {
          getResponseCode() { return 200; },
          getContentText() {
            return JSON.stringify({
              jobs: {
                'j-empty': { status: '' },
                'j-custom': { status: 'paused <1>' },
              },
            });
          },
        };
      }
      throw new Error('Unexpected fetch: ' + url);
    },
  });

  const res = h.ctx.onOcrStatus();
  const activeSection = res.navigation.card.sections.find((s) => s.header === 'Active jobs');
  assert.ok(activeSection, 'expected Active jobs section');
  assert.equal(activeSection.widgets[0].text, '<b>Custom.pdf</b><br>paused &lt;1&gt;');
  assert.equal(activeSection.widgets[1].text, '<b>Empty.pdf</b><br>Processing');
});

test('Status card helpers omit <font color> tags while preserving semantic labels', () => {
  const h = createHarness();

  const activeHtml = h.ctx.formatActiveJobHtml_(
    { title: 'Scan.pdf' },
    { status: 'running', stage: 'ocr', pages_done: 2, pages_total: 10, run_s: 15 }
  );
  assert.doesNotMatch(activeHtml, /<font/i);
  assert.match(activeHtml, /<b>Scan\.pdf<\/b>/);
  assert.match(activeHtml, /OCR page 2 of 10 \(20%\) \u00b7 15 s/);
  assert.doesNotMatch(activeHtml, /Stage: Running OCR/);

  const doneHtml = h.ctx.formatRecentJobHtml_({
    title: 'Book.pdf',
    status: 'done',
    action: 'replace',
    pages: 5,
    run_s: 12,
  });
  assert.doesNotMatch(doneHtml, /<font/i);
  assert.match(doneHtml, /<b>Book\.pdf<\/b>/);
  assert.match(doneHtml, /Done, file replaced/);
  assert.doesNotMatch(doneHtml, /Saved in add-on history/);

  const errHtml = h.ctx.formatRecentJobHtml_({
    title: 'Broken.pdf',
    status: 'error',
    error: 'already_has_text',
  });
  assert.doesNotMatch(errHtml, /<font/i);
  assert.match(errHtml, /<b>Broken\.pdf<\/b>/);
  assert.match(errHtml, /Failed:/);
});

test('buildStatusCard_ emits no <font> tags across notice, banner, active, and recent sections', () => {
  const h = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([
        { jobId: 'j-done', title: 'Done.pdf', action: 'replace', status: 'done', pages: 2, run_s: 5, startedAt: 1700000000000 },
        { jobId: 'j-err', title: 'Err.pdf', action: 'replace', status: 'error', error: 'already_has_text', startedAt: 1700000001000 },
        { jobId: 'j-active', title: 'Live.pdf', action: 'replace', startedAt: 1700000002000 },
      ]),
    },
    onFetch(url) {
      if (url.endsWith('/jobs/status')) {
        return {
          getResponseCode() { return 503; },
          getContentText() { return JSON.stringify({ error: 'unavailable' }); },
        };
      }
      throw new Error('Unexpected fetch: ' + url);
    },
  });

  const card = h.ctx.buildStatusCard_('Notice message');
  const paragraphTexts = card.sections
    .flatMap((s) => s.widgets)
    .filter((w) => w.type === 'TextParagraph')
    .map((w) => w.text);

  assert.ok(paragraphTexts.length >= 5, 'expected notice, banner, active, and recent paragraphs');
  paragraphTexts.forEach((text) => {
    assert.doesNotMatch(text, /<font/i, `unexpected <font> tag in: ${text}`);
  });
  assert.ok(paragraphTexts.some((t) => t === 'Notice message'));
  assert.ok(paragraphTexts.some((t) => /<b>OCR server is temporarily unavailable/.test(t)));
  assert.ok(paragraphTexts.some((t) => /Done\.pdf/.test(t) && /Done/.test(t)));
  assert.ok(paragraphTexts.some((t) => /Err\.pdf/.test(t) && /Failed:/.test(t)));
});

test('buildDriveCard_ emits no <font> tags across sync banner, failed job note, and concurrency notice', () => {
  const h = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([
        { jobId: 'j-active', fileId: 'f-active', title: 'Running.pdf', action: 'replace', startedAt: 1700000000000 },
        { jobId: 'j-fail', fileId: 'f-fail', title: 'Broken.pdf', action: 'replace', status: 'error', error: 'invalid_pdf', startedAt: 1700000001000 },
      ]),
    },
    driveFiles: {
      'f-active': { md5Checksum: 'm-active', appProperties: {} },
      'f-fail': { md5Checksum: 'm-fail', appProperties: {} },
      'f-ready': { md5Checksum: 'm-ready', appProperties: {} },
    },
    onFetch(url) {
      if (url.endsWith('/jobs/status')) {
        return {
          getResponseCode() { return 503; },
          getContentText() { return JSON.stringify({ error: 'unavailable' }); },
        };
      }
      if (url.endsWith('/health')) {
        return {
          getResponseCode() { return 200; },
          getContentText() { return JSON.stringify({ max_active_jobs: 2 }); },
        };
      }
      throw new Error('Unexpected fetch: ' + url);
    },
  });

  const card = h.ctx.buildDriveCard_([
    pdfItem('f-active', 'Running.pdf', true),
    pdfItem('f-fail', 'Broken.pdf', true),
    pdfItem('f-ready', 'Ready.pdf', true),
  ], [], {}, [], 'replace');

  const allWidgets = card.sections.flatMap((s) => s.widgets);
  const paragraphTexts = allWidgets
    .filter((w) => w.type === 'TextParagraph')
    .map((w) => w.text);
  const bottomLabels = allWidgets
    .filter((w) => w.type === 'DecoratedText')
    .map((w) => w.bottomLabel);

  assert.ok(paragraphTexts.length >= 4, 'expected sync banner, summary, notice, and concurrency paragraphs');
  assert.equal(bottomLabels.length, 3, 'expected 3 selected file rows');

  paragraphTexts.forEach((text) => {
    assert.doesNotMatch(text, /<font/i, `unexpected <font> tag in paragraph: ${text}`);
  });
  bottomLabels.forEach((label) => {
    assert.doesNotMatch(label, /<font/i, `unexpected <font> tag in bottomLabel: ${label}`);
  });

  assert.ok(paragraphTexts.some((t) => /<b>OCR server is temporarily unavailable/.test(t)));
  assert.ok(bottomLabels.includes('Last OCR failed: Invalid PDF'));
  assert.ok(paragraphTexts.some((t) => /Up to 2 PDFs can run at once/.test(t)));
});

test('onOcrLangChange returns a notification ActionResponse for non-empty selections and resets empty selections', () => {
  const h = createHarness();

  const saved = h.ctx.onOcrLangChange({
    commonEventObject: {
      formInputs: {
        ocr_lang: { stringInputs: { value: ['por', 'eng', 'ara'] } },
      },
    },
  });
  assert.strictEqual(h.propsStore.OCR_LANG, 'por+eng+ara');
  assert.strictEqual(saved.type, 'ActionResponse');
  assert.ok(saved.notification, 'non-empty language update must return a notification instead of an empty ActionResponse');
  assert.strictEqual(saved.notification.text, 'OCR languages saved: Portuguese, English, Arabic.');

  const reset = h.ctx.onOcrLangChange({
    commonEventObject: {
      formInputs: {
        ocr_lang: { stringInputs: { value: [] } },
      },
    },
  });
  assert.strictEqual(h.propsStore.OCR_LANG, 'por+eng');
  assert.strictEqual(reset.type, 'ActionResponse');
  assert.ok(reset.notification);
  assert.ok(reset.navigation);
  assert.strictEqual(reset.navigation.op, 'updateCard');
});

test('formatRecentJobHtml_ displays upgraded page count with singular and plural forms', () => {
  const h = createHarness();
  const one = h.ctx.formatRecentJobHtml_({
    title: 'Scan.pdf',
    status: 'done',
    action: 'replace',
    pages: 5,
    upgraded: 1,
    run_s: 4.2,
  });
  assert.match(one, /1 page improved/);

  const many = h.ctx.formatRecentJobHtml_({
    title: 'Book.pdf',
    status: 'done',
    action: 'replace',
    pages: 10,
    rotated: 90,
    split: 2,
    upgraded: 3,
    run_s: 12.0,
  });
  assert.match(many, /rotated 90°/);
  assert.match(many, /2 pages split/);
  assert.match(many, /3 pages improved/);
});

test('Empty status card renders step-by-step onboarding guidance and omits Refresh primary footer button', () => {
  const h = createHarness();
  const card = h.ctx.buildStatusCard_();

  assert.equal(card.header.title, 'OCR status');
  assert.equal(card.sections.length, 1);
  const para = card.sections[0].widgets[0];
  assert.equal(para.type, 'TextParagraph');
  assert.doesNotMatch(para.text, /<font/i);
  assert.match(para.text, /No OCR jobs yet\./);
  assert.match(para.text, /Select a scanned PDF in Google Drive/i);
  assert.match(para.text, /Start OCR/);
  assert.equal(card.fixedFooter, null, 'empty status card must not show Refresh primary footer button');
});

test('Expired jobs with fileId render explanatory text, Open Drive link, and Retry button with original action', () => {
  const now = 1700000000000;
  const longTitle = 'Quarterly_Financial_Report_2026_Final_Reviewed.pdf';
  const expectedShortTitle = 'Quarterly_Financial_Report_20...';
  const h = createHarness({
    nowMs: now,
    initialProps: {
      OCR_JOBS: JSON.stringify([
        {
          jobId: 'j-exp-no-id',
          title: 'Legacy_Expired.pdf',
          action: 'replace',
          status: 'expired',
          finishedAt: now - 2 * 60 * 60 * 1000,
        },
        {
          jobId: 'j-exp-flatten',
          fileId: 'f-flat-1',
          title: longTitle,
          action: 'flatten',
          status: 'expired',
          finishedAt: now - 90 * 60 * 1000,
        },
        {
          jobId: 'j-exp-revert',
          fileId: 'f-rev-1',
          title: 'A & B <Scan>.pdf',
          action: 'revert',
          status: 'expired',
          finishedAt: now - 5 * 60 * 1000,
        },
      ]),
    },
  });

  const card = h.ctx.buildStatusCard_();
  const recent = card.sections.find((s) => s.header === 'Recent jobs');
  assert.ok(recent, 'expected Recent jobs section');

  const paragraphs = recent.widgets.filter((w) => w.type === 'TextParagraph');
  assert.equal(paragraphs.length, 3);
  paragraphs.forEach((p) => {
    assert.doesNotMatch(p.text, /<font/i);
    assert.match(p.text, /Expired/);
    assert.match(p.text, /1 hour or a server restart/i);
    assert.match(p.text, /Drive may already be updated/i);
  });
  assert.match(paragraphs[0].text, /A &amp; B &lt;Scan&gt;\.pdf/);
  assert.match(paragraphs[0].text, /Expired \u00b7 5 min ago/);
  assert.match(paragraphs[1].text, /Expired \u00b7 1 hour ago/);
  assert.match(paragraphs[2].text, /Expired \u00b7 2 hours ago/);

  // Only the 2 expired jobs with fileId should have Open + Retry buttons (4 buttons total)
  const buttons = recent.widgets.filter((w) => w.type === 'TextButton');
  assert.equal(buttons.length, 4, 'expired job without fileId must not render buttons');

  // Newest first: j-exp-revert (Open + Retry), then j-exp-flatten (Open + Retry)
  assert.equal(buttons[0].text, 'Open A & B <Scan>.pdf');
  assert.equal(buttons[0].openLink.url, 'https://drive.google.com/file/d/f-rev-1/view');
  assert.equal(buttons[1].text, 'Retry A & B <Scan>.pdf');
  assert.equal(buttons[1].action.functionName, 'onOcrRecover');
  assert.deepEqual(Object.assign({}, buttons[1].action.parameters), {
    fileId: 'f-rev-1',
    title: 'A & B <Scan>.pdf',
    action: 'revert',
    origAction: 'revert',
  });

  assert.equal(buttons[2].text, 'Open ' + expectedShortTitle);
  assert.equal(buttons[2].openLink.url, 'https://drive.google.com/file/d/f-flat-1/view');
  assert.equal(buttons[3].text, 'Retry ' + expectedShortTitle);
  assert.equal(buttons[3].action.functionName, 'onOcrRecover');
  assert.deepEqual(Object.assign({}, buttons[3].action.parameters), {
    fileId: 'f-flat-1',
    title: longTitle,
    action: 'flatten',
    origAction: 'flatten',
  });

  // Triggering Retry via onOcrRecover queues the original action
  const recoverRes = h.ctx.onOcrRecover({ parameters: buttons[3].action.parameters });
  assert.equal(recoverRes.navigation.op, 'updateCard');
  const postJobs = h.fetchCalls.filter((c) => c.url.endsWith('/jobs'));
  assert.equal(postJobs.length, 1);
  const sent = JSON.parse(postJobs[0].params.payload);
  assert.equal(sent.fileId, 'f-flat-1');
  assert.equal(sent.action, 'flatten');
});

test('Active jobs section shows manual-refresh cue, queued action labels, and non-duplicated OCR progress', () => {
  const h = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([
        { jobId: 'j-q-ocr', fileId: 'f1', title: 'Scan_1.pdf', action: 'replace', startedAt: 1700000000000 },
        { jobId: 'j-q-flat', fileId: 'f2', title: 'Scan_2.pdf', action: 'flatten', startedAt: 1700000001000 },
        { jobId: 'j-q-rev', fileId: 'f3', title: 'Scan_3.pdf', action: 'revert', startedAt: 1700000002000 },
        { jobId: 'j-run-ocr', fileId: 'f4', title: 'Book.pdf', action: 'replace', startedAt: 1700000003000 },
        { jobId: 'j-run-prep', fileId: 'f5', title: 'Prep.pdf', action: 'replace', startedAt: 1700000004000 },
      ]),
    },
    onFetch(url, params) {
      if (params && params.method === 'post' && url.endsWith('/jobs/status')) {
        return {
          getResponseCode() { return 200; },
          getContentText() {
            return JSON.stringify({
              jobs: {
                'j-q-ocr': { status: 'queued', queue_pos: 1, age_s: 12 },
                'j-q-flat': { status: 'queued', action: 'flatten', queue_pos: 2, age_s: 65 },
                'j-q-rev': { status: 'queued', queue_pos: 3, age_s: 4 },
                'j-run-ocr': { status: 'running', stage: 'ocr', pages_done: 3, pages_total: 12, run_s: 45 },
                'j-run-prep': { status: 'running', stage: 'preparing', run_s: 8 },
              },
            });
          },
        };
      }
      throw new Error('Unexpected fetch: ' + url);
    },
  });

  const card = h.ctx.buildStatusCard_();
  const active = card.sections.find((s) => s.header === 'Active jobs');
  assert.ok(active, 'expected Active jobs section');

  const texts = active.widgets.filter((w) => w.type === 'TextParagraph').map((w) => w.text);
  texts.forEach((t) => assert.doesNotMatch(t, /<font/i));

  // Reverse chronological order: j-run-prep, j-run-ocr, j-q-rev, j-q-flat, j-q-ocr, then refresh cue
  assert.equal(texts[0], '<b>Prep.pdf</b><br>Preparing pages \u00b7 8 s');
  assert.equal(texts[1], '<b>Book.pdf</b><br>OCR page 3 of 12 (25%) \u00b7 45 s');
  assert.doesNotMatch(texts[1], /Stage: Running OCR/);
  assert.equal(texts[2], '<b>Scan_3.pdf</b><br>Queued \u00b7 Revert \u00b7 position 3 \u00b7 4 s');
  assert.equal(texts[3], '<b>Scan_2.pdf</b><br>Queued \u00b7 Flatten \u00b7 position 2 \u00b7 1 min 5 s');
  assert.equal(texts[4], '<b>Scan_1.pdf</b><br>Queued \u00b7 OCR \u00b7 position 1 \u00b7 12 s');
  assert.match(texts[5], /Status updates when you click Refresh/i);

  assert.ok(card.fixedFooter, 'active status card must include Refresh footer');
  assert.equal(card.fixedFooter.primaryButton.text, 'Refresh');
});

test('Recent jobs display relative completion timestamps for done, error, and expired states when finishedAt is stored', () => {
  const now = 1700000000000;
  const h = createHarness({ nowMs: now });

  assert.equal(h.ctx.formatRelativeTime_(undefined), '');
  assert.equal(h.ctx.formatRelativeTime_(null), '');
  assert.equal(h.ctx.formatRelativeTime_(0), '');
  assert.equal(h.ctx.formatRelativeTime_(now + 5000), 'just now');
  assert.equal(h.ctx.formatRelativeTime_(now - 30 * 1000), 'just now');
  assert.equal(h.ctx.formatRelativeTime_(now - 1 * 60 * 1000), '1 min ago');
  assert.equal(h.ctx.formatRelativeTime_(now - 17 * 60 * 1000), '17 min ago');
  assert.equal(h.ctx.formatRelativeTime_(now - 1 * 60 * 60 * 1000), '1 hour ago');
  assert.equal(h.ctx.formatRelativeTime_(now - 5 * 60 * 60 * 1000), '5 hours ago');
  assert.equal(h.ctx.formatRelativeTime_(now - 24 * 60 * 60 * 1000), '1 day ago');
  assert.equal(h.ctx.formatRelativeTime_(now - 3 * 24 * 60 * 60 * 1000), '3 days ago');

  const doneWithTime = h.ctx.formatRecentJobHtml_({
    title: 'Done.pdf',
    status: 'done',
    action: 'replace',
    pages: 2,
    run_s: 5,
    finishedAt: now - 10 * 60 * 1000,
  });
  assert.match(doneWithTime, /Done, file replaced \u00b7 10 min ago/);

  const errWithTime = h.ctx.formatRecentJobHtml_({
    title: 'Err.pdf',
    status: 'error',
    error: 'invalid_pdf',
    finishedAt: now - 2 * 24 * 60 * 60 * 1000,
  });
  assert.match(errWithTime, /Failed: Invalid PDF \u00b7 2 days ago/);

  const expWithoutTime = h.ctx.formatRecentJobHtml_({
    title: 'Old.pdf',
    status: 'expired',
  });
  assert.equal(
    expWithoutTime,
    '<b>Old.pdf</b><br>Expired<br>Server status expired after 1 hour or a server restart. The file in Drive may already be updated.'
  );
});

function makeItems(count, overrides) {
  return Array.from({ length: count }, (_, i) => Object.assign({
    id: `FILE_ID_${String(i + 1).padStart(4, '0')}`,
    title: `Doc ${i + 1}.pdf`,
    mimeType: 'application/pdf',
    addonHasFileScopePermission: true,
  }, overrides || {}));
}

function allParagraphTexts(card) {
  return card.sections.flatMap((s) => s.widgets.filter((w) => w.type === 'TextParagraph').map((w) => w.text));
}

test('onDriveItemsSelected uses 1 parallel fetchAll call and 1 token for 10 permitted PDFs', () => {
  const { ctx, stats } = createHarness({
    forbidSerialDriveGet: true,
    oauthToken: 'ya29.fake-token-for-tests',
    ocrUrl: 'https://ocr.example.test',
    onDriveFetch(req) {
      assert.match(req.url, /fields=md5Checksum,appProperties&supportsAllDrives=true$/);
      assert.equal(req.headers.Authorization, 'Bearer ya29.fake-token-for-tests');
      if (req.url.includes('FILE_ID_0002') || req.url.includes('FILE_ID_0005')) {
        return [200, { md5Checksum: 'm1', appProperties: { ocrPrevRev: 'rev1', ocrMd5: 'm1' } }];
      }
      return [200, { md5Checksum: 'm0', appProperties: {} }];
    },
  });

  const card = ctx.onDriveItemsSelected({ drive: { selectedItems: makeItems(12) } });
  assert.equal(stats.driveGetCalls, 0);
  assert.equal(stats.fetchAllCalls, 1);
  assert.deepEqual(stats.fetchAllBatchSizes, [10]);
  assert.equal(stats.tokenCalls, 1);

  const rows = card.sections[0].widgets.filter((w) => w.type === 'DecoratedText');
  assert.equal(rows.length, 10);
  assert.equal(rows[0].text, 'Doc 1.pdf');
  assert.equal(rows[0].bottomLabel, 'Ready');
  assert.equal(rows[1].text, 'Doc 2.pdf');
  assert.equal(rows[1].bottomLabel, 'OCR done, can be reverted');
  assert.equal(rows[4].text, 'Doc 5.pdf');
  assert.equal(rows[4].bottomLabel, 'OCR done, can be reverted');

  const actionButtons = card.sections[1].widgets.filter((w) => w.type === 'TextButton').map((w) => w.text);
  assert.deepEqual(actionButtons, ['Start OCR (8)', 'Revert OCR (2)']);
  assert.equal(card.fixedFooter.primaryButton.text, 'View OCR status');
});

test('runAction_ slices >10 selections to 10, sends 1 POST /jobs/batch, and writes PROP_JOBS once', () => {
  let receivedPayload = null;
  const { ctx, stats, propsStore } = createHarness({
    forbidSerialDriveGet: true,
    ocrUrl: 'https://ocr.example.test',
    onDriveFetch() {
      return [200, { md5Checksum: 'abc', appProperties: {} }];
    },
    onFetch(url, params) {
      if (url.endsWith('/jobs/batch')) {
        receivedPayload = JSON.parse(params.payload);
        const results = receivedPayload.items.map((it, idx) =>
          idx < 2
            ? { fileId: it.fileId, http: 202, status: 'queued', jobId: `job_${idx + 1}` }
            : { fileId: it.fileId, http: 429, status: 'error', error: 'usage limit reached, try again later' }
        );
        return [200, { results, queued: 2 }];
      }
      if (url.endsWith('/jobs/status')) {
        return [200, { jobs: { job_1: { status: 'queued' }, job_2: { status: 'queued' } } }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  const resp = ctx.onOcrStart({ drive: { selectedItems: makeItems(15) } });
  assert.equal(receivedPayload.items.length, 10);
  // 1 POST /jobs/batch + 1 POST /jobs/status when pushing status card
  assert.equal(stats.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch')).length, 1);
  assert.equal(stats.fetchCalls.filter((c) => c.url.endsWith('/jobs')).length, 0);
  assert.equal(stats.propSetKeys.filter((k) => k === 'OCR_JOBS').length, 1);

  const savedJobs = JSON.parse(propsStore.OCR_JOBS);
  assert.equal(savedJobs.length, 2);
  assert.equal(savedJobs[0].jobId, 'job_1');
  assert.equal(savedJobs[1].jobId, 'job_2');
  assert.equal(resp.notification.text, 'Started OCR for 2 PDFs. 8 failed (Usage limit reached. Try again later.).');
});

test('runAction_ revert uses 1 parallel fetchAll wave + 1 batch submit and skips ungranted PDFs', () => {
  const { ctx, stats, propsStore } = createHarness({
    forbidSerialDriveGet: true,
    ocrUrl: 'https://ocr.example.test',
    onDriveFetch(req) {
      if (req.url.includes('FILE_ID_0001')) {
        return [200, { md5Checksum: 'm1', appProperties: { ocrPrevRev: 'r1', ocrMd5: 'm1' } }];
      }
      return [200, { md5Checksum: 'm2', appProperties: {} }];
    },
    onFetch(url, params) {
      if (url === 'https://ocr.example.test/jobs/batch') {
        const items = JSON.parse(params.payload).items;
        assert.equal(items.length, 1);
        assert.equal(items[0].fileId, 'FILE_ID_0001');
        assert.equal(items[0].action, 'revert');
        return [200, { results: [{ fileId: 'FILE_ID_0001', http: 202, status: 'queued', jobId: 'rev_job_1' }], queued: 1 }];
      }
      if (url === 'https://ocr.example.test/jobs/status') {
        return [200, { jobs: { rev_job_1: { status: 'queued' } } }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  const items = [
    ...makeItems(2),
    { id: 'FILE_NO_PERM', title: 'Locked.pdf', mimeType: 'application/pdf', addonHasFileScopePermission: false },
  ];
  const resp = ctx.onOcrRevert({ drive: { selectedItems: items } });
  assert.equal(stats.fetchAllCalls, 1);
  assert.equal(stats.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch')).length, 1);
  assert.equal(resp.type, 'ActionResponse');
  assert.equal(resp.requestedFileScopes, undefined);
  assert.equal(propsStore.OCR_PENDING, undefined);
  assert.equal(JSON.parse(propsStore.OCR_JOBS).length, 1);
  assert.equal(resp.notification.text, 'Started Revert for 1 PDF. 2 skipped.');
});

test('runAction_ 404 fallback stops early on HTTP 429 and still writes PROP_JOBS once', () => {
  let serialCount = 0;
  const { ctx, stats, propsStore } = createHarness({
    forbidSerialDriveGet: true,
    ocrUrl: 'https://ocr.example.test',
    onDriveFetch() {
      return [200, { md5Checksum: 'abc', appProperties: {} }];
    },
    onFetch(url) {
      if (url.endsWith('/jobs/batch')) return [404, { error: 'not found' }];
      if (url.endsWith('/jobs/status')) {
        return [200, { jobs: { legacy_1: { status: 'queued' }, legacy_2: { status: 'queued' } } }];
      }
      serialCount++;
      if (serialCount <= 2) return [202, { jobId: `legacy_${serialCount}` }];
      return [429, { error: 'active_limit', error_details: { active: 2, max_active: 2 } }];
    },
  });

  const resp = ctx.onOcrStart({ drive: { selectedItems: makeItems(10) } });
  // 1 batch attempt (404) + 2 successes + 1 HTTP 429 early exit = 4 submit calls (not 11)
  const submitCalls = stats.fetchCalls.filter((c) => !c.url.endsWith('/jobs/status'));
  assert.equal(submitCalls.length, 4);
  assert.equal(stats.propSetKeys.filter((k) => k === 'OCR_JOBS').length, 1);
  assert.equal(JSON.parse(propsStore.OCR_JOBS).length, 2);
  assert.equal(
    resp.notification.text,
    'Started OCR for 2 PDFs. 8 failed (Active job limit reached (2 of 2 running). Wait for a job to finish before starting another.).'
  );
});

test('buildStatusCard_ skips cached terminal & locally expired jobs, polls active jobs in 1 call, and makes 0 calls once terminal', () => {
  const now = 1_700_000_000_000;
  const FakeDate = { now: () => now };
  const initialJobs = [
    // Already cached done job
    { jobId: 'job_cached_done', title: 'Cached.pdf', action: 'replace', startedAt: now - 500_000, status: 'done', pages: 4, run_s: 12.3, result_id: 'RES_1' },
    // Already cached error job
    { jobId: 'job_cached_err', title: 'Bad.pdf', action: 'replace', startedAt: now - 400_000, status: 'error', error: 'invalid_pdf' },
    // Older than JOB_TTL (3600s) -> should expire locally with 0 network calls
    { jobId: 'job_old_ttl', title: 'Old.pdf', action: 'replace', startedAt: now - 4_000_000 },
    // Active jobs that should be polled in 1 POST /jobs/status call
    { jobId: 'job_act_1', title: 'Active1.pdf', action: 'replace', startedAt: now - 30_000 },
    { jobId: 'job_act_2', title: 'Active2.pdf', action: 'flatten', startedAt: now - 20_000 },
  ];

  let polledIds = null;
  const { ctx, stats, propsStore } = createHarness({
    Date: FakeDate,
    ocrUrl: 'https://ocr.example.test',
    initialProps: { OCR_JOBS: JSON.stringify(initialJobs) },
    onFetch(url, params) {
      assert.equal(url, 'https://ocr.example.test/jobs/status');
      polledIds = JSON.parse(params.payload).jobIds;
      return [200, {
        jobs: {
          job_act_1: { status: 'done', action: 'replace', pages: 2, rotated: 90, split: 1, run_s: 8.5, result_id: 'RES_ACT1' },
          job_act_2: { status: 'done', action: 'flatten', pages: 5, run_s: 21.0, result_id: 'RES_ACT2' },
        },
      }];
    },
  });

  // First refresh: polls only the 2 active jobs in 1 HTTP call
  const card1 = ctx.buildStatusCard_();
  assert.deepEqual(polledIds, ['job_act_1', 'job_act_2']);
  assert.equal(stats.fetchCalls.length, 1);
  assert.equal(stats.tokenCalls, 1);
  assert.equal(stats.propSetKeys.filter((k) => k === 'OCR_JOBS').length, 1);

  const lines1 = allParagraphTexts(card1);
  assert.ok(lines1.some((l) => l.includes('Active1.pdf') && l.includes('Done, file replaced') && l.includes('rotated 90\u00b0') && l.includes('1 page split')));
  assert.ok(lines1.some((l) => l.includes('Old.pdf') && l.includes('Expired')));
  assert.ok(lines1.some((l) => l.includes('Cached.pdf') && l.includes('Done, file replaced') && l.includes('4 pages, 12 s')));

  // Second refresh: all jobs are now terminal/expired -> 0 HTTP calls, 0 token calls, 0 property writes
  const prevFetch = stats.fetchCalls.length;
  const prevToken = stats.tokenCalls;
  const prevSets = stats.propSets;
  const card2 = ctx.buildStatusCard_();
  assert.equal(stats.fetchCalls.length, prevFetch);
  assert.equal(stats.tokenCalls, prevToken);
  assert.equal(stats.propSets, prevSets);
  assert.deepEqual(allParagraphTexts(card2), lines1);

  // Verify stored JSON stays well below Apps Script 9 KB property limit
  assert.ok(propsStore.OCR_JOBS.length < 2000);
});

test('buildStatusCard_ 404 fallback polls legacy GET /jobs/<id> and caches terminal states', () => {
  const now = 1_700_000_000_000;
  const FakeDate = { now: () => now };
  const initialJobs = [
    { jobId: 'job_legacy_1', title: 'Leg1.pdf', action: 'replace', startedAt: now - 10_000 },
    { jobId: 'job_legacy_2', title: 'Leg2.pdf', action: 'replace', startedAt: now - 10_000 },
  ];
  const { ctx, stats, propsStore } = createHarness({
    Date: FakeDate,
    ocrUrl: 'https://ocr.example.test',
    initialProps: { OCR_JOBS: JSON.stringify(initialJobs) },
    onFetch(url) {
      if (url.endsWith('/jobs/status')) return [404, { error: 'not found' }];
      if (url.endsWith('/jobs/job_legacy_1')) return [200, { status: 'done', action: 'replace', pages: 1, run_s: 3.1, result_id: 'R1' }];
      return [404, { error: 'unknown or expired job' }];
    },
  });

  ctx.buildStatusCard_();
  // 1 batch attempt (404) + 2 legacy GETs
  assert.equal(stats.fetchCalls.length, 3);
  const saved = JSON.parse(propsStore.OCR_JOBS);
  assert.equal(saved[0].status, 'done');
  assert.equal(saved[1].status, 'expired');

  // Next refresh makes 0 requests because both are cached terminal states
  ctx.buildStatusCard_();
  assert.equal(stats.fetchCalls.length, 3);
});

test('buildStatusCard_ network or 503 error does not mark active jobs expired in PROP_JOBS', () => {
  const now = 1_700_000_000_000;
  const FakeDate = { now: () => now };
  const initialJobs = [{ jobId: 'job_live_1', title: 'Live.pdf', action: 'replace', startedAt: now - 5_000 }];
  const { ctx, stats, propsStore } = createHarness({
    Date: FakeDate,
    ocrUrl: 'https://ocr.example.test',
    initialProps: { OCR_JOBS: JSON.stringify(initialJobs) },
    onFetch() { return [503, { error: 'unavailable' }]; },
  });

  const card = ctx.buildStatusCard_();
  const lines = allParagraphTexts(card);
  assert.ok(lines.some((l) => l.includes('temporarily unavailable')));
  assert.equal(stats.propSetKeys.filter((k) => k === 'OCR_JOBS').length, 0);
  assert.equal(JSON.parse(propsStore.OCR_JOBS)[0].status, undefined);
});

test('onDriveItemsSelected batches OCR_PENDING for K=10 PDFs into 1 fetchAll, 1 POST /jobs/batch, and 1 OCR_JOBS write', () => {
  const now = 1_700_000_000_000;
  const FakeDate = { now: () => now };
  const items = makeItems(10);
  let batchPayload = null;
  const { ctx, stats, propsStore } = createHarness({
    forbidSerialDriveGet: true,
    Date: FakeDate,
    ocrUrl: 'https://ocr.example.test',
    initialProps: {
      OCR_PENDING: JSON.stringify({ ids: items.map((it) => it.id), action: 'replace', lang: 'por+eng', t: now }),
    },
    onDriveFetch() {
      return [200, { md5Checksum: 'm0', appProperties: {} }];
    },
    onFetch(url, params) {
      if (url.endsWith('/jobs/batch')) {
        batchPayload = JSON.parse(params.payload);
        const results = batchPayload.items.map((it, idx) => ({
          fileId: it.fileId,
          http: 202,
          status: 'queued',
          jobId: `pending_job_${idx + 1}`,
        }));
        return [200, { results, queued: results.length }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  const card = ctx.onDriveItemsSelected({ drive: { selectedItems: items } });
  assert.equal(stats.driveGetCalls, 0);
  assert.ok(stats.fetchAllCalls <= 1);
  assert.equal(stats.fetchAllCalls, 1);
  assert.deepEqual(stats.fetchAllBatchSizes, [10]);
  assert.equal(stats.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch')).length, 1);
  assert.equal(stats.fetchCalls.filter((c) => c.url.endsWith('/jobs')).length, 0);
  assert.equal(stats.propSetKeys.filter((k) => k === 'OCR_JOBS').length, 1);
  assert.equal(propsStore.OCR_PENDING, undefined);

  assert.equal(batchPayload.items.length, 10);
  const savedJobs = JSON.parse(propsStore.OCR_JOBS);
  assert.equal(savedJobs.length, 10);
  assert.equal(savedJobs[0].jobId, 'pending_job_1');
  assert.equal(savedJobs[9].jobId, 'pending_job_10');

  const paragraphs = allParagraphTexts(card);
  assert.ok(paragraphs.some((p) => p.includes('OCR started: Doc 1.pdf')));
  assert.ok(paragraphs.some((p) => p.includes('OCR started: Doc 10.pdf')));
});

test('onDriveItemsSelected reuses prefetched metadata in buildDriveCard_ on 429/503 failures and skipped items', () => {
  const now = 1_700_000_000_000;
  const FakeDate = { now: () => now };
  const items = makeItems(10);
  const { ctx, stats, propsStore } = createHarness({
    forbidSerialDriveGet: true,
    Date: FakeDate,
    ocrUrl: 'https://ocr.example.test',
    initialProps: {
      OCR_PENDING: JSON.stringify({ ids: items.map((it) => it.id), action: 'replace', lang: 'por+eng', t: now }),
    },
    onDriveFetch(req) {
      if (req.url.includes('FILE_ID_0001')) {
        return [200, { md5Checksum: 'm1', appProperties: { ocrPrevRev: 'rev1', ocrMd5: 'm1' } }];
      }
      return [200, { md5Checksum: 'm0', appProperties: {} }];
    },
    onFetch(url, params) {
      if (url.endsWith('/jobs/batch')) {
        const body = JSON.parse(params.payload);
        const results = body.items.map((it, idx) => {
          if (idx < 2) return { fileId: it.fileId, http: 202, status: 'queued', jobId: `job_${idx + 1}` };
          if (idx < 5) return { fileId: it.fileId, http: 429, status: 'error', error: 'active_limit', error_details: { active: 2, max_active: 2 } };
          return { fileId: it.fileId, http: 503, status: 'error', error: 'queue_full' };
        });
        return [200, { results, queued: 2 }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  const card = ctx.onDriveItemsSelected({ drive: { selectedItems: items } });
  // 1 fetchAll wave total: buildDriveCard_ must reuse prefetched metadata for the 1 skipped + 7 failed items
  assert.equal(stats.fetchAllCalls, 1);
  assert.deepEqual(stats.fetchAllBatchSizes, [10]);
  assert.equal(stats.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch')).length, 1);
  assert.equal(stats.fetchCalls.filter((c) => c.url.endsWith('/jobs')).length, 0);
  assert.equal(stats.propSetKeys.filter((k) => k === 'OCR_JOBS').length, 1);
  assert.equal(JSON.parse(propsStore.OCR_JOBS).length, 2);

  const paragraphs = allParagraphTexts(card);
  assert.ok(paragraphs.some((p) => p.includes('7 PDFs could not be started: The server queue is full. Try again in a minute.')));
  const rows = card.sections[0].widgets.filter((w) => w.type === 'DecoratedText');
  assert.equal(rows[0].bottomLabel, 'OCR done, can be reverted');
  assert.equal(rows[1].bottomLabel, 'OCR started');
  assert.equal(rows[3].bottomLabel, 'Ready');
});

test('onOcrContinue batches OCR_PENDING for K=10 PDFs into 1 fetchAll, 1 POST /jobs/batch, and 1 OCR_JOBS write', () => {
  const now = 1_700_000_000_000;
  const FakeDate = { now: () => now };
  const items = makeItems(10);
  const { ctx, stats, propsStore } = createHarness({
    forbidSerialDriveGet: true,
    Date: FakeDate,
    ocrUrl: 'https://ocr.example.test',
    initialProps: {
      OCR_PENDING: JSON.stringify({ ids: items.map((it) => it.id), action: 'replace', lang: 'por+eng', t: now }),
    },
    onDriveFetch() {
      return [200, { md5Checksum: 'm0', appProperties: {} }];
    },
    onFetch(url, params) {
      if (url.endsWith('/jobs/batch')) {
        const body = JSON.parse(params.payload);
        const results = body.items.map((it, idx) => ({
          fileId: it.fileId,
          http: 202,
          status: 'queued',
          jobId: `cont_job_${idx + 1}`,
        }));
        return [200, { results, queued: results.length }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  const resp = ctx.onOcrContinue({ drive: { selectedItems: items } });
  assert.equal(stats.driveGetCalls, 0);
  assert.ok(stats.fetchAllCalls <= 1);
  assert.equal(stats.fetchAllCalls, 1);
  assert.equal(stats.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch')).length, 1);
  assert.equal(stats.fetchCalls.filter((c) => c.url.endsWith('/jobs')).length, 0);
  assert.equal(stats.propSetKeys.filter((k) => k === 'OCR_JOBS').length, 1);
  assert.equal(propsStore.OCR_PENDING, undefined);
  assert.equal(JSON.parse(propsStore.OCR_JOBS).length, 10);
  assert.equal(resp.notification.text, 'Started OCR for 10 PDFs.');
});

test('pending flatten action skips Drive metadata fetches in both onDriveItemsSelected and onOcrContinue', () => {
  const now = 1_700_000_000_000;
  const FakeDate = { now: () => now };
  const items = makeItems(10);

  for (const handlerName of ['onDriveItemsSelected', 'onOcrContinue']) {
    const { ctx, stats, propsStore } = createHarness({
      forbidSerialDriveGet: true,
      Date: FakeDate,
      ocrUrl: 'https://ocr.example.test',
      initialProps: {
        OCR_PENDING: JSON.stringify({ ids: items.map((it) => it.id), action: 'flatten', lang: 'por', t: now }),
      },
      onDriveFetch() {
        return [200, { md5Checksum: 'm0', appProperties: {} }];
      },
      onFetch(url, params) {
        if (url.endsWith('/jobs/batch')) {
          const body = JSON.parse(params.payload);
          assert.equal(body.items.length, 10);
          assert.ok(body.items.every((it) => it.action === 'flatten'));
          return [200, {
            results: body.items.map((it, idx) => ({ fileId: it.fileId, http: 202, status: 'queued', jobId: `flat_${idx + 1}` })),
            queued: 10,
          }];
        }
        throw new Error('Unexpected URL: ' + url);
      },
    });

    ctx[handlerName]({ drive: { selectedItems: items } });
    assert.equal(stats.fetchAllCalls, 0, `${handlerName} should skip Drive metadata fetch for flatten`);
    assert.equal(stats.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch')).length, 1);
    assert.equal(stats.fetchCalls.filter((c) => c.url.endsWith('/jobs')).length, 0);
    assert.equal(stats.propSetKeys.filter((k) => k === 'OCR_JOBS').length, 1);
    assert.equal(JSON.parse(propsStore.OCR_JOBS).length, 10);
  }
});

test('onOcrContinue handles HTTP 429 and HTTP 503 batch responses cleanly', () => {
  const now = 1_700_000_000_000;
  const FakeDate = { now: () => now };
  const items = makeItems(4);

  const h429 = createHarness({
    forbidSerialDriveGet: true,
    Date: FakeDate,
    ocrUrl: 'https://ocr.example.test',
    initialProps: {
      OCR_PENDING: JSON.stringify({ ids: items.map((it) => it.id), action: 'replace', lang: 'por+eng', t: now }),
    },
    onDriveFetch() {
      return [200, { md5Checksum: 'm0', appProperties: {} }];
    },
    onFetch(url, params) {
      if (url.endsWith('/jobs/batch')) {
        const body = JSON.parse(params.payload);
        return [200, {
          results: body.items.map((it, idx) => (
            idx < 2
              ? { fileId: it.fileId, http: 202, status: 'queued', jobId: `q_${idx + 1}` }
              : { fileId: it.fileId, http: 429, status: 'error', error: 'active_limit', error_details: { active: 2, max_active: 2 } }
          )),
          queued: 2,
        }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  const resp429 = h429.ctx.onOcrContinue({ drive: { selectedItems: items } });
  assert.equal(h429.stats.fetchAllCalls, 1);
  assert.equal(h429.stats.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch')).length, 1);
  assert.equal(h429.stats.propSetKeys.filter((k) => k === 'OCR_JOBS').length, 1);
  assert.equal(
    resp429.notification.text,
    'Started OCR for 2 PDFs. 2 failed (Active job limit reached (2 of 2 running). Wait for a job to finish before starting another.).'
  );

  const h503 = createHarness({
    forbidSerialDriveGet: true,
    Date: FakeDate,
    ocrUrl: 'https://ocr.example.test',
    initialProps: {
      OCR_PENDING: JSON.stringify({ ids: items.map((it) => it.id), action: 'replace', lang: 'por+eng', t: now }),
    },
    onDriveFetch() {
      return [200, { md5Checksum: 'm0', appProperties: {} }];
    },
    onFetch(url) {
      if (url.endsWith('/jobs/batch')) return [503, { error: 'queue_full' }];
      throw new Error('Unexpected URL: ' + url);
    },
  });
  const resp503 = h503.ctx.onOcrContinue({ drive: { selectedItems: items } });
  assert.equal(h503.stats.fetchAllCalls, 1);
  assert.equal(h503.stats.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch')).length, 1);
  assert.equal(h503.stats.propSetKeys.filter((k) => k === 'OCR_JOBS').length, 0);
  assert.equal(resp503.notification.text, '4 failed (The server queue is full. Try again in a minute.).');
});

test('pending handlers 404 batch fallback stops early on HTTP 429/503 and writes OCR_JOBS once', () => {
  const now = 1_700_000_000_000;
  const FakeDate = { now: () => now };
  const items = makeItems(10);

  for (const [handlerName, failCode, failBody] of [
    ['onDriveItemsSelected', 429, { error: 'active_limit', error_details: { active: 2, max_active: 2 } }],
    ['onOcrContinue', 503, { error: 'queue_full' }],
  ]) {
    let serialCount = 0;
    const { ctx, stats, propsStore } = createHarness({
      forbidSerialDriveGet: true,
      Date: FakeDate,
      ocrUrl: 'https://ocr.example.test',
      initialProps: {
        OCR_PENDING: JSON.stringify({ ids: items.map((it) => it.id), action: 'replace', lang: 'por+eng', t: now }),
      },
      onDriveFetch() {
        return [200, { md5Checksum: 'm0', appProperties: {} }];
      },
      onFetch(url) {
        if (url.endsWith('/jobs/batch')) return [404, { error: 'not found' }];
        serialCount++;
        if (serialCount <= 2) return [202, { jobId: `fallback_${serialCount}` }];
        return [failCode, failBody];
      },
    });

    const res = ctx[handlerName]({ drive: { selectedItems: items } });
    // 1 batch attempt (404) + 2 accepted + 1 early-stop failure = 4 total submit calls (not 11)
    assert.equal(stats.fetchCalls.length, 4);
    assert.equal(stats.fetchAllCalls, 1);
    assert.equal(stats.propSetKeys.filter((k) => k === 'OCR_JOBS').length, 1);
    assert.equal(JSON.parse(propsStore.OCR_JOBS).length, 2);
    if (handlerName === 'onDriveItemsSelected') {
      assert.ok(allParagraphTexts(res).some((p) => p.includes('8 PDFs could not be started:')));
    } else {
      assert.equal(res.notification.text, 'Started OCR for 2 PDFs. 8 failed (The server queue is full. Try again in a minute.).');
    }
  }
});

test('pending handlers preserve already-accepted jobs and clear OCR_PENDING on HTTP 401 re-authorization', () => {
  const now = 1_700_000_000_000;
  const FakeDate = { now: () => now };
  const items = makeItems(5);

  // Direct 401 on /jobs/batch in onDriveItemsSelected
  const hDirect = createHarness({
    forbidSerialDriveGet: true,
    Date: FakeDate,
    ocrUrl: 'https://ocr.example.test',
    initialProps: {
      OCR_PENDING: JSON.stringify({ ids: items.map((it) => it.id), action: 'replace', lang: 'por+eng', t: now }),
    },
    onDriveFetch() {
      return [200, { md5Checksum: 'm0', appProperties: {} }];
    },
    onFetch(url) {
      if (url.endsWith('/jobs/batch')) return [401, { error: 'unauthorized' }];
      throw new Error('Unexpected URL: ' + url);
    },
  });
  const reauthCard = hDirect.ctx.onDriveItemsSelected({ drive: { selectedItems: items } });
  assert.equal(hDirect.propsStore.OCR_PENDING, undefined);
  assert.equal(reauthCard.header.title, 'Re-authorization required');
  assert.ok(allParagraphTexts(reauthCard).some((p) => p.includes('authorization for OCR for Drive has expired')));

  // 404 fallback accepts 2 jobs then hits 401 in onOcrContinue -> preserves the 2 accepted jobs & clears OCR_PENDING
  let serialCount = 0;
  const hFallback = createHarness({
    forbidSerialDriveGet: true,
    Date: FakeDate,
    ocrUrl: 'https://ocr.example.test',
    initialProps: {
      OCR_PENDING: JSON.stringify({ ids: items.map((it) => it.id), action: 'replace', lang: 'por+eng', t: now }),
    },
    onDriveFetch() {
      return [200, { md5Checksum: 'm0', appProperties: {} }];
    },
    onFetch(url) {
      if (url.endsWith('/jobs/batch')) return [404, { error: 'not found' }];
      serialCount++;
      if (serialCount <= 2) return [202, { jobId: `pre_401_${serialCount}` }];
      return [401, { error: 'unauthorized' }];
    },
  });
  const contResp = hFallback.ctx.onOcrContinue({ drive: { selectedItems: items } });
  assert.equal(hFallback.stats.fetchCalls.length, 4);
  assert.equal(hFallback.propsStore.OCR_PENDING, undefined);
  assert.equal(hFallback.stats.propSetKeys.filter((k) => k === 'OCR_JOBS').length, 1);
  assert.deepEqual(
    JSON.parse(hFallback.propsStore.OCR_JOBS).map((j) => j.jobId),
    ['pre_401_1', 'pre_401_2']
  );
  assert.ok(contResp.navigation && contResp.navigation.op === 'pushCard' && contResp.navigation.card);
  assert.equal(contResp.navigation.card.header.title, 'Re-authorization required');
  assert.ok(allParagraphTexts(contResp.navigation.card).some((p) => p.includes('authorization for OCR for Drive has expired')));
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
