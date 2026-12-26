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
    fetchAllRequests: [],
    fetchCalls,
    tokenCalls: 0,
    propGets: 0,
    propGetKeys: [],
    propSets: 0,
    propSetKeys: [],
    cacheGets: 0,
    cacheGetKeys: [],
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
    SelectionInputType: { CHECK_BOX: 'CHECK_BOX', DROPDOWN: 'DROPDOWN' },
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
      const nav = { op: null, card: null, poppedToRoot: false, ops: [] };
      return {
        popToRoot() { nav.poppedToRoot = true; nav.ops.push('popToRoot'); return this; },
        pushCard(c) { nav.op = 'pushCard'; nav.card = c; nav.ops.push('pushCard'); return this; },
        updateCard(c) { nav.op = 'updateCard'; nav.card = c; nav.ops.push('updateCard'); return this; },
        get op() { return nav.op; },
        get card() { return nav.card; },
        get poppedToRoot() { return nav.poppedToRoot; },
        get ops() { return nav.ops; },
      };
    },
    newUniversalActionResponseBuilder() {
      const r = { type: 'UniversalActionResponse', cards: [], openLink: null };
      return {
        displayAddOnCards(cards) { r.cards = Array.isArray(cards) ? cards.slice() : [cards]; return this; },
        setOpenLink(l) { r.openLink = l; return this; },
        build() { return r; },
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
          stats.propGetKeys.push(k);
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
        get(k) {
          stats.cacheGets++;
          stats.cacheGetKeys.push(k);
          return scriptCache.has(k) ? scriptCache.get(k) : null;
        },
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
      list.forEach((req) => { stats.fetchAllRequests.push(req); });
      if (opts.onFetchAll) {
        const res = opts.onFetchAll(list);
        if (res instanceof Error) throw res;
        return res;
      }
      return list.map((req) => {
        const url = String(req.url || '');
        const isDrive = /\/drive\/v3\/files\//.test(url);
        if (!isDrive) {
          if (url.endsWith('/health')) {
            if (opts.onHealth) {
              const res = opts.onHealth(url, req);
              if (res instanceof Error) throw res;
              return Array.isArray(res) ? makeResponse(res[0], res[1]) : res;
            }
            return makeResponse(200, { ok: true, languages: ['por', 'eng', 'ara', 'heb'] });
          }
          if (opts.onFetch) {
            const res = opts.onFetch(url, req);
            if (res instanceof Error) throw res;
            return Array.isArray(res) ? makeResponse(res[0], res[1]) : res;
          }
          if (req.method === 'post' && url.endsWith('/jobs/status')) {
            const body = JSON.parse(req.payload);
            const jobs = {};
            (body.jobIds || []).forEach((id) => {
              jobs[id] = { status: 'done', action: 'replace', pages: 3, run_s: 4.2 };
            });
            return makeResponse(200, { jobs });
          }
          return makeResponse(200, { status: 'done', action: 'replace', pages: 3, run_s: 4.2 });
        }
        if (opts.onDriveFetch) {
          const res = opts.onDriveFetch(req);
          if (res instanceof Error) throw res;
          return Array.isArray(res) ? makeResponse(res[0], res[1]) : res;
        }
        const m = url.match(/\/drive\/v3\/files\/([^/?]+)/);
        const id = m ? decodeURIComponent(m[1]) : '';
        if (driveFiles[id]) {
          return makeResponse(200, driveFiles[id]);
        }
        return makeResponse(404, {});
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
      const driveMatch = String(url || '').match(/\/drive\/v3\/files\/([^/?]+)/);
      if (driveMatch) {
        const id = decodeURIComponent(driveMatch[1]);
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
  if ('Intl' in opts) sandbox.Intl = opts.Intl;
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

  // Section 2: OCR Languages (rendered above Primary Actions)
  const langSection = card.sections[1];
  const langInput = langSection.widgets.find((w) => w.type === 'SelectionInput');
  assert.ok(langInput, 'expected OCR language selector');
  assert.equal(langInput.fieldName, 'ocr_lang');

  // Section 3: Primary Actions
  const actions = card.sections[2];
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

  // Section 4: Collapsible Advanced options
  const advanced = card.sections[3];
  assert.equal(advanced.header, 'Advanced options');
  assert.equal(advanced.collapsible, true);
  assert.equal(advanced.numUncollapsibleWidgets, 0);
  const helper = advanced.widgets.find((w) => w.type === 'TextParagraph');
  assert.ok(helper);
  assert.match(helper.text, /separate searchable copy/i);
  assert.doesNotMatch(helper.text, /300 DPI|grayscale copy/i);
  const flattenBtn = advanced.widgets.find((w) => w.type === 'TextButton');
  assert.equal(flattenBtn.text, 'Create searchable copy (1)');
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

  const actions = card.sections[2];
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
  const initialStart = initialCard.sections[2].widgets.find((w) => w.type === 'TextButton');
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
  const batchCalls = h.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch'));
  const statusCalls = h.fetchCalls.filter((c) => c.url.endsWith('/jobs/status'));
  assert.equal(batchCalls.length, 3);
  assert.equal(statusCalls.length, 1, 'onOcrContinue syncs active jobs once when at 2/2 capacity before p3');
  assert.deepEqual(JSON.parse(batchCalls[2].params.payload).items.map((it) => it.fileId), ['p3']);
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
  const startBtn = res.navigation.card.sections[2].widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrStart');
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
  h.ctx.resetStorageCaches_();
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

test('Error banners and pending start messages are HTML-escaped while raw UrlFetchApp errors are masked', () => {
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

  const connPara = h.recordedParagraphs.find((p) => p.text.includes('Could not reach the OCR server.'));
  assert.ok(connPara, 'Expected plain connectivity message instead of raw exception');
  assert.ok(!h.recordedParagraphs.some((p) => p.text.includes('Boom')), 'Raw exception text must not leak');

  // Verify buildDriveCard_ HTML-escapes both startedMessages and errorBanner
  const h2 = createHarness();
  h2.ctx.buildDriveCard_(
    [pdfItem('file-err', 'normal.pdf', true)],
    ['<b>Started</b> <a href="https://example.invalid">x</a>'],
    {},
    [],
    'replace',
    null,
    '<b>Banner</b> <a href="https://example.invalid">y</a>'
  );
  const startedPara = h2.recordedParagraphs.find((p) => p.text.includes('&lt;b&gt;Started&lt;/b&gt;'));
  const bannerPara = h2.recordedParagraphs.find((p) => p.text.includes('&lt;b&gt;Banner&lt;/b&gt;'));
  assert.ok(startedPara, 'Expected startedMessages to be HTML-escaped');
  assert.ok(bannerPara, 'Expected errorBanner to be HTML-escaped');
  assert.ok(!startedPara.text.includes('<b>Started</b>'));
  assert.ok(!bannerPara.text.includes('<b>Banner</b>'));
  assert.ok(!bannerPara.text.includes('<a href='));
});

test('Notification text remains unescaped plain text', () => {
  const canaryText = '<b>Canary</b> & R&D';
  const h = createHarness();
  h.ctx.notify_(canaryText);

  assert.equal(h.recordedNotifications.length, 1);
  assert.equal(h.recordedNotifications[0], canaryText);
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
  const startBtn = card.sections[2].widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrStart');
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
  const revertBtn = card.sections[2].widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrRevert');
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
  assert.equal(res.notification.text, 'Started revert for 1 PDF. 2 skipped.');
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
  const actions = card.sections[2];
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
  const capNotice2 = card2.sections[2].widgets.find((w) => w.type === 'TextParagraph' && /up to 2 PDFs can run at once/i.test(w.text));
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

test('Batch with 0 started and 3 failed (active_limit) pushes OCR status card with persistent notice and clean toast', () => {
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
  assert.equal(res.navigation.op, 'pushCard');
  const statusCard = res.navigation.card;
  assert.equal(statusCard.header.title, 'OCR status');
  const topNotice = statusCard.sections[0].widgets[0].text;
  assert.match(topNotice, /3 PDFs could not be started/);
  assert.match(topNotice, /Active job limit reached \(2 of 2 running\)/);
  assert.doesNotMatch(topNotice, /<font/i);
  assert.match(res.notification.text, /3 failed/);
  assert.match(res.notification.text, /Active job limit reached \(2 of 2 running\)/);
  assert.ok(!res.notification.text.includes('.).'), 'toast must not contain double punctuation .).');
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

  const statusCalls = h.fetchCalls.filter((c) => c.url.endsWith('/jobs/status'))
    .concat(h.stats.fetchAllRequests.filter((r) => r.url.endsWith('/jobs/status')));
  assert.equal(statusCalls.length, 1);

  const savedJobs = JSON.parse(h.propsStore.OCR_JOBS);
  assert.equal(savedJobs[0].status, 'done');
  assert.equal(savedJobs[1].status, 'expired');

  const rows = card.sections[0].widgets.filter((w) => w.type === 'DecoratedText');
  assert.equal(rows[0].bottomLabel, 'OCR done, can be reverted');
  assert.equal(rows[1].bottomLabel, 'Ready');

  const actions = card.sections[2].widgets;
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
  const startBtn = card.sections[2].widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrStart');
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
  assert.equal(rows[2].bottomLabel, 'Ready - Searchable copy in progress');
  assert.equal(rows[3].bottomLabel, 'OCR done - Searchable copy in progress');

  const actions = card.sections[2].widgets;
  const startBtn = actions.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrStart');
  const revertBtn = actions.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrRevert');
  assert.equal(startBtn.text, 'Start OCR (1)');
  assert.equal(revertBtn.text, 'Revert OCR (1)');
  assert.equal(card.sections.find((s) => s.header === 'Advanced options'), undefined);

  // Flatten job must not cause runAction_('replace') or runAction_('revert') to skip the source PDF
  const startRes = h.ctx.onOcrStart({ drive: { selectedItems: [pdfItem('f_flat_ready', 'Contract_Draft.pdf', true)] } });
  assert.equal(startRes.notification.text, 'Started OCR for 1 PDF.');

  const revertRes = h.ctx.onOcrRevert({ drive: { selectedItems: [pdfItem('f_flat_rev', 'AlreadyOcr.pdf', true)] } });
  assert.equal(revertRes.notification.text, 'Started revert for 1 PDF.');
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
  assert.equal(rows[2].bottomLabel, 'Ready - Searchable copy in progress');

  const actions = card.sections[2].widgets;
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

  assert.equal(buttons[3].text, 'Create searchable copy of ' + expectedShortLongTitle);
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
  assert.equal(flattenBtn.text, 'Create searchable copy of Searchable.pdf');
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

test('Duplicate flatten is blocked while active, syncs before flatten, and unlocks once finished', () => {
  let flattenDone = false;
  const h = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([
        { jobId: 'j_flat', fileId: 'f_flat', title: 'Draft.pdf', action: 'flatten', startedAt: 1700000000000 },
      ]),
    },
    onFetch(url, params) {
      if (url.endsWith('/jobs/status')) {
        return {
          getResponseCode() { return 200; },
          getContentText() {
            return JSON.stringify({
              jobs: {
                j_flat: flattenDone
                  ? { status: 'done', action: 'flatten', pages: 2, run_s: 3.0 }
                  : { status: 'running', action: 'flatten', stage: 'ocr' },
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
          jobId: 'j_flat_new',
        }));
        return {
          getResponseCode() { return 200; },
          getContentText() { return JSON.stringify({ results, queued: results.length }); },
        };
      }
      throw new Error('Unexpected fetch: ' + url);
    },
  });

  const sel = [pdfItem('f_flat', 'Draft.pdf', true)];
  const card = h.ctx.onDriveItemsSelected({ drive: { selectedItems: sel } });
  const row = card.sections[0].widgets.find((w) => w.type === 'DecoratedText');
  assert.equal(row.bottomLabel, 'Ready - Searchable copy in progress');
  assert.equal(card.sections.find((s) => s.header === 'Advanced options'), undefined, 'Advanced options should be hidden when toFlatten is 0');

  // Clicking flatten while still active syncs /jobs/status and skips duplicate dispatch
  h.fetchCalls.length = 0;
  const skippedRes = h.ctx.onOcrFlatten({ drive: { selectedItems: sel } });
  assert.equal(h.fetchCalls.filter((c) => c.url.endsWith('/jobs/status')).length, 1);
  assert.equal(h.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch')).length, 0);
  assert.equal(skippedRes.notification.text, '1 skipped.');

  // Once the active flatten job completes on the server, runAction_('flatten') syncs before dispatching a new flatten job
  flattenDone = true;
  h.fetchCalls.length = 0;
  const startedRes = h.ctx.onOcrFlatten({ drive: { selectedItems: sel } });
  const callUrls = h.fetchCalls.map((c) => c.url);
  assert.ok(callUrls[0].endsWith('/jobs/status'), 'expected /jobs/status sync before /jobs/batch');
  assert.ok(callUrls[1].endsWith('/jobs/batch'), 'expected /jobs/batch after reconciliation');
  assert.equal(JSON.parse(h.fetchCalls[1].params.payload).items[0].action, 'flatten');
  assert.equal(startedRes.notification.text, 'Started searchable copy for 1 PDF.');

  // Pending permission queue for flatten must also skip a file that already has an active flatten job
  h.propsStore.OCR_PENDING = JSON.stringify({ ids: ['f_flat'], action: 'flatten', lang: 'por+eng', t: h.ctx.Date.now() });
  h.ctx.resetStorageCaches_();
  h.fetchCalls.length = 0;
  const contRes = h.ctx.onOcrContinue({ drive: { selectedItems: sel } });
  const contBatchCalls = h.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch'));
  assert.equal(contBatchCalls.length, 0, 'pending flatten must not start duplicate job');
  assert.equal(contRes.notification.text, '1 skipped.');
});

test('toFlatten count gates Advanced options and excludes active-flatten, active-blocking, non-PDF, and queued items', () => {
  const h = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([
        { jobId: 'j_flat', fileId: 'f_flat', title: 'Flattening.pdf', action: 'flatten', startedAt: 1700000000000 },
        { jobId: 'j_rep', fileId: 'f_rep', title: 'Replacing.pdf', action: 'replace', startedAt: 1700000000000 },
        { jobId: 'j_flat_locked', fileId: 'f_flat_locked', title: 'LockedFlat.pdf', action: 'flatten', startedAt: 1700000000000 },
      ]),
    },
    driveFiles: {
      f_rev: { md5Checksum: 'abc', appProperties: { ocrPrevRev: 'r1', ocrMd5: 'abc' } },
    },
    onFetch(url) {
      if (url.endsWith('/jobs/status')) {
        return {
          getResponseCode() { return 200; },
          getContentText() {
            return JSON.stringify({
              jobs: {
                j_flat: { status: 'running', action: 'flatten', stage: 'ocr' },
                j_rep: { status: 'running', action: 'replace', stage: 'ocr' },
                j_flat_locked: { status: 'running', action: 'flatten', stage: 'ocr' },
              },
            });
          },
        };
      }
      throw new Error('Unexpected fetch: ' + url);
    },
  });

  const sel = [
    pdfItem('f_ready', 'Ready.pdf', true),
    pdfItem('f_rev', 'Revertible.pdf', true),
    pdfItem('f_locked', 'Locked.pdf', false),
    pdfItem('f_flat', 'Flattening.pdf', true),
    pdfItem('f_rep', 'Replacing.pdf', true),
    pdfItem('f_flat_locked', 'LockedFlat.pdf', false),
    docItem('f_doc', 'Notes.docx'),
  ];

  const card = h.ctx.onDriveItemsSelected({ drive: { selectedItems: sel } });
  const rows = card.sections[0].widgets.filter((w) => w.type === 'DecoratedText');
  assert.equal(rows[3].bottomLabel, 'Ready - Searchable copy in progress');
  assert.equal(rows[5].bottomLabel, 'Needs permission - Searchable copy in progress');

  const advanced = card.sections.find((s) => s.header === 'Advanced options');
  assert.ok(advanced, 'expected Advanced options when toFlatten > 0');
  const flattenBtn = advanced.widgets.find((w) => w.type === 'TextButton');
  assert.equal(flattenBtn.text, 'Create searchable copy (3)');

  // When f_locked is already queued for permission, toFlatten excludes it
  const queuedCard = h.ctx.buildDriveCard_(sel, [], {}, ['f_locked'], 'flatten');
  const queuedAdv = queuedCard.sections.find((s) => s.header === 'Advanced options');
  assert.ok(queuedAdv);
  assert.equal(queuedAdv.widgets.find((w) => w.type === 'TextButton').text, 'Create searchable copy (2)');
});

test('OCR language section renders above Primary Actions only for Start OCR or promoted flatten, moves into Advanced options for revertible-only, and hides when both are zero', () => {
  const h = createHarness({
    initialProps: {
      OCR_LANG: 'ara+heb',
      OCR_JOBS: JSON.stringify([
        { jobId: 'j_flat_rev', fileId: 'f_flat_rev', title: 'RevFlat.pdf', action: 'flatten', startedAt: 1700000000000 },
      ]),
    },
    driveFiles: {
      f_rev: { md5Checksum: 'm1', appProperties: { ocrPrevRev: 'r1', ocrMd5: 'm1' } },
      f_flat_rev: { md5Checksum: 'm2', appProperties: { ocrPrevRev: 'r2', ocrMd5: 'm2' } },
    },
    onFetch(url, params) {
      if (url.endsWith('/jobs/status')) {
        return {
          getResponseCode() { return 200; },
          getContentText() {
            return JSON.stringify({
              jobs: { j_flat_rev: { status: 'running', action: 'flatten', stage: 'ocr' } },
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
          jobId: 'j_new',
        }));
        return {
          getResponseCode() { return 200; },
          getContentText() { return JSON.stringify({ results, queued: results.length }); },
        };
      }
      throw new Error('Unexpected fetch: ' + url);
    },
  });

  // 1. Revertible-only PDF (toStart === 0, toFlatten === 1) renders Revert OCR immediately and places OCR languages inside collapsed Advanced options
  const revCard = h.ctx.onDriveItemsSelected({
    drive: { selectedItems: [pdfItem('f_rev', 'Done.pdf', true)] },
  });
  const langIdx = revCard.sections.findIndex((s) => s.widgets.some((w) => w.type === 'SelectionInput'));
  const actionsIdx = revCard.sections.findIndex((s) => s.widgets.some((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrRevert'));
  const advIdx = revCard.sections.findIndex((s) => s.header === 'Advanced options');
  assert.equal(actionsIdx, 1);
  assert.equal(advIdx, 2);
  assert.equal(langIdx, advIdx, 'OCR languages should be inside Advanced options for revertible-only selection');
  assert.equal(revCard.sections[advIdx].collapsible, true);
  assert.equal(revCard.sections[advIdx].numUncollapsibleWidgets, 0);
  const advLangWidgetIdx = revCard.sections[advIdx].widgets.findIndex((w) => w.type === 'SelectionInput' && w.fieldName === 'ocr_lang');
  const advFlattenWidgetIdx = revCard.sections[advIdx].widgets.findIndex((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrFlatten');
  assert.ok(advLangWidgetIdx >= 0 && advFlattenWidgetIdx > advLangWidgetIdx, 'OCR languages should appear above Flatten button inside Advanced options');

  // 2. Revertible PDF with active flatten (toStart === 0, toFlatten === 0) hides language section and Advanced options
  const revFlatCard = h.ctx.onDriveItemsSelected({
    drive: { selectedItems: [pdfItem('f_flat_rev', 'RevFlat.pdf', true)] },
  });
  assert.equal(revFlatCard.sections.findIndex((s) => s.widgets.some((w) => w.type === 'SelectionInput')), -1);
  assert.equal(revFlatCard.sections.find((s) => s.header === 'Advanced options'), undefined);
  const revertBtn = revFlatCard.sections[1].widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrRevert');
  assert.equal(revertBtn.text, 'Revert OCR (1)');

  // 3. Non-PDF only (toStart === 0, toFlatten === 0) hides language section and Advanced options
  const docCard = h.ctx.onDriveItemsSelected({
    drive: { selectedItems: [docItem('d1', 'Notes.docx')] },
  });
  assert.equal(docCard.sections.findIndex((s) => s.widgets.some((w) => w.type === 'SelectionInput')), -1);
  assert.equal(docCard.sections.find((s) => s.header === 'Advanced options'), undefined);

  // 4. runAction_ still falls back to saved getUserLang_() when formInputs has no ocr_lang
  h.fetchCalls.length = 0;
  h.ctx.onOcrStart({ drive: { selectedItems: [pdfItem('f_new', 'New.pdf', true)] } });
  const batchCall = h.fetchCalls.find((c) => c.url.endsWith('/jobs/batch'));
  assert.equal(JSON.parse(batchCall.params.payload).items[0].lang, 'ara+heb');
});

test('buildHomepageCard_ displays local job summary without network calls and pins View OCR status in fixedFooter', () => {
  // Empty history: no Recent activity section, fixed footer present, zero network calls
  const hEmpty = createHarness();
  const emptyCard = hEmpty.ctx.buildHomepageCard_();
  assert.equal(hEmpty.fetchCalls.length, 0, 'homepage must not call /jobs/status');
  assert.equal(emptyCard.sections.find((s) => s.header === 'Recent activity'), undefined);
  assert.equal(
    emptyCard.sections.flatMap((s) => s.widgets).find((w) => w.type === 'TextButton' && w.action && w.action.functionName === 'onOcrStatus'),
    undefined,
    'View OCR status must not be rendered inline'
  );
  assert.ok(emptyCard.fixedFooter, 'expected fixedFooter on homepage');
  assert.equal(emptyCard.fixedFooter.primaryButton.text, 'View OCR status');
  assert.equal(emptyCard.fixedFooter.primaryButton.action.functionName, 'onOcrStatus');

  // Populated history: shows active and recent counts locally without network calls
  const now = 1700000000000;
  const hJobs = createHarness({
    nowMs: now,
    initialProps: {
      OCR_JOBS: JSON.stringify([
        { jobId: 'j1', fileId: 'f1', title: 'Running.pdf', action: 'replace', startedAt: now - 1000 },
        { jobId: 'j2', fileId: 'f2', title: 'Done.pdf', action: 'replace', status: 'done', startedAt: now - 5000 },
        { jobId: 'j3', fileId: 'f3', title: 'Failed.pdf', action: 'replace', status: 'error', error: 'invalid_pdf', startedAt: now - 10000 },
        { jobId: 'j4', fileId: 'f4', title: 'Stale.pdf', action: 'replace', startedAt: now - 2 * 60 * 60 * 1000 },
      ]),
    },
  });
  const card = hJobs.ctx.buildHomepageCard_();
  assert.equal(hJobs.fetchCalls.length, 0, 'homepage must stay offline-safe with no /jobs/status calls');
  const activity = card.sections.find((s) => s.header === 'Recent activity');
  assert.ok(activity, 'expected Recent activity section when local jobs exist');
  assert.match(activity.widgets[0].text, /1 active job, 3 recent jobs\./);
  assert.ok(card.fixedFooter);
  assert.equal(card.fixedFooter.primaryButton.text, 'View OCR status');
  assert.equal(card.fixedFooter.primaryButton.action.functionName, 'onOcrStatus');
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
    assert.match(p.text, /Status details are no longer available/i);
    assert.match(p.text, /Check your file in Drive or click Retry/i);
    assert.doesNotMatch(p.text, /1 hour or a server restart/i);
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
  assert.equal(texts[3], '<b>Scan_2.pdf</b><br>Queued \u00b7 Searchable copy \u00b7 position 2 \u00b7 1 min 5 s');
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
    '<b>Old.pdf</b><br>Expired<br>Status details are no longer available. Check your file in Drive or click Retry if it was not updated.'
  );
});

test('onOcrStart evicts HEALTH_CACHE_KEY and updates Drive card with refreshed languages on batch HTTP 400 unsupported language', () => {
  let healthCalls = 0;
  const h = createHarness({
    initialProps: { OCR_LANG: 'fra' },
    onHealth() {
      healthCalls++;
      return {
        getResponseCode() { return 200; },
        getContentText() { return JSON.stringify({ ok: true, languages: ['por', 'eng'], max_active_jobs: 2 }); },
      };
    },
    onFetch(url) {
      if (url.endsWith('/jobs/batch')) {
        return {
          getResponseCode() { return 400; },
          getContentText() { return JSON.stringify({ error: 'unsupported language' }); },
        };
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  h.scriptCache.set('OCR_SERVER_HEALTH', JSON.stringify({ languages: ['por', 'eng', 'fra'], maxActiveJobs: 2 }));

  const res = h.ctx.onOcrStart({ drive: { selectedItems: [pdfItem('f1', 'Scan.pdf', true)] } });
  assert.equal(healthCalls, 1, 'expected /health to be re-fetched after HEALTH_CACHE_KEY eviction');
  const refreshedCache = JSON.parse(h.scriptCache.get('OCR_SERVER_HEALTH'));
  assert.deepEqual(refreshedCache.languages, ['por', 'eng']);

  assert.equal(res.navigation.op, 'updateCard');
  const card = res.navigation.card;
  const banner = card.sections[0].widgets[0].text;
  assert.doesNotMatch(banner, /<font/i);
  assert.match(banner, /^<b>/);
  assert.match(banner, /1 PDF could not be started/i);
  assert.match(banner, /language/i);
  assert.doesNotMatch(banner, /HTTP 400/);

  const langSection = card.sections.find((s) => s.widgets.some((w) => w.type === 'SelectionInput'));
  assert.ok(langSection, 'expected refreshed language section');
  const langInput = langSection.widgets.find((w) => w.type === 'SelectionInput');
  assert.deepEqual(langInput.items.map((it) => it.value), ['por', 'eng']);
  assert.deepEqual(langInput.items.filter((it) => it.selected).map((it) => it.value), ['por', 'eng']);
  assert.ok(!res.notification.text.includes('.).'), 'toast must not contain double punctuation');
});

test('onOcrStart evicts HEALTH_CACHE_KEY and stops early on 404 fallback HTTP 400 unsupported language', () => {
  let healthCalls = 0;
  let serialCalls = 0;
  const h = createHarness({
    initialProps: { OCR_LANG: 'fra' },
    onHealth() {
      healthCalls++;
      return {
        getResponseCode() { return 200; },
        getContentText() { return JSON.stringify({ ok: true, languages: ['por', 'eng'], max_active_jobs: 2 }); },
      };
    },
    onFetch(url) {
      if (url.endsWith('/jobs/batch')) {
        return {
          getResponseCode() { return 404; },
          getContentText() { return JSON.stringify({ error: 'not found' }); },
        };
      }
      if (url.endsWith('/jobs')) {
        serialCalls++;
        return {
          getResponseCode() { return 400; },
          getContentText() { return JSON.stringify({ error: 'unsupported language' }); },
        };
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  h.scriptCache.set('OCR_SERVER_HEALTH', JSON.stringify({ languages: ['por', 'eng', 'fra'], maxActiveJobs: 2 }));

  const sel = [pdfItem('f1', 'One.pdf', true), pdfItem('f2', 'Two.pdf', true)];
  const res = h.ctx.onOcrStart({ drive: { selectedItems: sel } });

  assert.equal(serialCalls, 1, '404 fallback should stop early after HTTP 400 unsupported language');
  assert.equal(healthCalls, 1, 'expected /health to be re-fetched after cache eviction');
  assert.equal(res.navigation.op, 'updateCard');
  assert.match(res.navigation.card.sections[0].widgets[0].text, /2 PDFs could not be started/);
  assert.match(res.navigation.card.sections[0].widgets[0].text, /language/i);
  assert.doesNotMatch(res.notification.text, /HTTP 400/);
  assert.ok(!res.notification.text.includes('.).'));
});

test('onOcrStart evicts HEALTH_CACHE_KEY on per-item batch HTTP 400 unsupported language', () => {
  let healthCalls = 0;
  const h = createHarness({
    initialProps: { OCR_LANG: 'fra' },
    onHealth() {
      healthCalls++;
      return {
        getResponseCode() { return 200; },
        getContentText() { return JSON.stringify({ ok: true, languages: ['por', 'eng'], max_active_jobs: 2 }); },
      };
    },
    onFetch(url) {
      if (url.endsWith('/jobs/batch')) {
        return {
          getResponseCode() { return 200; },
          getContentText() {
            return JSON.stringify({
              results: [{ fileId: 'f1', http: 400, status: 'error', error: 'unsupported language' }],
              queued: 0,
            });
          },
        };
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  h.scriptCache.set('OCR_SERVER_HEALTH', JSON.stringify({ languages: ['por', 'eng', 'fra'], maxActiveJobs: 2 }));

  const res = h.ctx.onOcrStart({ drive: { selectedItems: [pdfItem('f1', 'Scan.pdf', true)] } });
  assert.equal(healthCalls, 1);
  assert.equal(res.navigation.op, 'updateCard');
  assert.match(res.navigation.card.sections[0].widgets[0].text, /language/i);
});

test('UrlFetchApp connectivity and placeholder OCR_URL errors never expose raw exception text across handlers', () => {
  const rawDnsError = 'Exception: DNS error: https://secret-host.internal/jobs';
  const rawPlaceholderError = 'Exception: Invalid argument: __OCR_URL__/jobs/batch';

  // 1. onOcrStart connectivity error -> Drive card update with plain connectivity banner
  const hStartConn = createHarness({
    onFetch() { throw new Error(rawDnsError); },
  });
  const startConnRes = hStartConn.ctx.onOcrStart({ drive: { selectedItems: [pdfItem('f1', 'A.pdf', true)] } });
  assert.equal(startConnRes.navigation.op, 'updateCard');
  assert.match(startConnRes.notification.text, /Could not reach the OCR server\. Check your connection and try again/);
  assert.ok(!startConnRes.notification.text.includes('secret-host.internal'));
  assert.ok(!startConnRes.notification.text.includes('.).'));
  assert.match(startConnRes.navigation.card.sections[0].widgets[0].text, /Could not reach the OCR server\./);

  // 2. onOcrStart placeholder OCR_URL error -> plain misconfigured URL message
  const hStartCfg = createHarness({
    onFetch() { throw new Error(rawPlaceholderError); },
  });
  const startCfgRes = hStartCfg.ctx.onOcrStart({ drive: { selectedItems: [pdfItem('f1', 'A.pdf', true)] } });
  assert.equal(startCfgRes.navigation.op, 'updateCard');
  assert.match(startCfgRes.notification.text, /OCR server is not configured/);
  assert.ok(!startCfgRes.notification.text.includes('__OCR_URL__'));
  assert.ok(!startCfgRes.notification.text.includes('Invalid argument'));

  // 3. onDriveItemsSelected pending auto-start -> plain connectivity message
  const hSelect = createHarness({
    initialProps: {
      OCR_PENDING: JSON.stringify({ ids: ['f1'], action: 'replace', lang: 'por+eng', t: 1700000000000 }),
    },
    onFetch() { throw new Error(rawDnsError); },
  });
  hSelect.ctx.onDriveItemsSelected({ drive: { selectedItems: [pdfItem('f1', 'A.pdf', true)] } });
  assert.ok(hSelect.recordedParagraphs.some((p) => p.text.includes('Could not reach the OCR server.')));
  assert.ok(!hSelect.recordedParagraphs.some((p) => p.text.includes('secret-host.internal')));

  // 4. onOcrContinue -> plain connectivity message without double punctuation
  const hCont = createHarness({
    initialProps: {
      OCR_PENDING: JSON.stringify({ ids: ['f1'], action: 'replace', lang: 'por+eng', t: 1700000000000 }),
    },
    onFetch() { throw new Error(rawDnsError); },
  });
  const contRes = hCont.ctx.onOcrContinue({ drive: { selectedItems: [pdfItem('f1', 'A.pdf', true)] } });
  assert.match(contRes.notification.text, /1 failed \(Could not reach the OCR server\. Check your connection and try again\)\./);
  assert.ok(!contRes.notification.text.includes('secret-host.internal'));
  assert.ok(!contRes.notification.text.includes('.).'));

  // 5. onOcrRecover -> status card updated with plain connectivity message
  const hRec = createHarness({
    onFetch() { throw new Error(rawDnsError); },
  });
  const recRes = hRec.ctx.onOcrRecover({
    parameters: { fileId: 'f1', title: 'A.pdf', action: 'replace', origAction: 'replace' },
  });
  assert.equal(recRes.navigation.op, 'updateCard');
  assert.equal(recRes.notification.text, 'Could not reach the OCR server. Check your connection and try again.');
  assert.ok(!recRes.notification.text.includes('secret-host.internal'));
  assert.equal(recRes.navigation.card.sections[0].widgets[0].text, 'Could not reach the OCR server. Check your connection and try again.');
});

test('Total failure on non-active_limit errors updates Drive card with persistent banner and clean toast', () => {
  const h = createHarness({
    onFetch(url) {
      if (url.endsWith('/jobs/batch')) {
        return {
          getResponseCode() { return 200; },
          getContentText() {
            return JSON.stringify({
              results: [{
                fileId: 'f1',
                http: 429,
                status: 'error',
                error_code: 'daily_limit',
                error_details: { used: 50, max_daily: 50 },
              }],
              queued: 0,
            });
          },
        };
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  const res = h.ctx.onOcrStart({ drive: { selectedItems: [pdfItem('f1', 'Scan.pdf', true)] } });
  assert.equal(res.navigation.op, 'updateCard');
  assert.equal(res.navigation.card.header.title, 'OCR for Drive');
  assert.match(
    res.navigation.card.sections[0].widgets[0].text,
    /1 PDF could not be started: Daily job limit reached \(50 of 50 used in the last 24 hours\)\. Slots free up as older jobs pass 24 hours; try again later\./
  );
  assert.equal(
    res.notification.text,
    '1 failed (Daily job limit reached (50 of 50 used in the last 24 hours). Slots free up as older jobs pass 24 hours; try again later).'
  );
  assert.ok(!res.notification.text.includes('.).'));
});

test('formatBatchSummary_ normalizes trailing punctuation and never emits .).', () => {
  const { ctx } = createHarness();
  assert.equal(
    ctx.formatBatchSummary_('replace', {
      started: 1,
      failed: 2,
      lastError: 'Active job limit reached (2 of 2 running). Wait for a job to finish before starting another.',
    }),
    'Started OCR for 1 PDF. 2 failed (Active job limit reached (2 of 2 running). Wait for a job to finish before starting another).'
  );
  assert.equal(
    ctx.formatBatchSummary_('replace', {
      started: 0,
      failed: 1,
      lastError: 'Server error (HTTP 500)',
    }),
    '1 failed (Server error (HTTP 500)).'
  );
});

test('Unselected recovery grant auto-starts via Drive v3 metadata when another file is selected', () => {
  const h = createHarness({
    driveFiles: {
      f_rec: { id: 'f_rec', name: 'Lost_Scan.pdf', mimeType: 'application/pdf', md5Checksum: 'm1', appProperties: {} },
    },
  });

  const grantRes = h.ctx.onOcrRecover({
    parameters: { fileId: 'f_rec', title: 'Lost_Scan.pdf', action: 'grant', origAction: 'replace' },
  });
  assert.equal(grantRes.type, 'DriveItemsSelectedActionResponse');
  assert.deepEqual(grantRes.requestedFileScopes, ['f_rec']);

  const savedPending = JSON.parse(h.propsStore.OCR_PENDING);
  assert.deepEqual(savedPending.entries, [{ id: 'f_rec', title: 'Lost_Scan.pdf', source: 'recovery' }]);

  // User clicks Allow while a completely different file is selected in Drive
  const card = h.ctx.onDriveItemsSelected({
    drive: { selectedItems: [pdfItem('f_other', 'Other.pdf', true)] },
  });

  const postBatches = h.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch'));
  assert.equal(postBatches.length, 1);
  const batchItems = JSON.parse(postBatches[0].params.payload).items;
  assert.equal(batchItems.length, 1);
  assert.equal(batchItems[0].fileId, 'f_rec');
  assert.equal(batchItems[0].action, 'replace');
  assert.equal(h.propsStore.OCR_PENDING, undefined);

  const summaryTexts = card.sections[0].widgets
    .filter((w) => w.type === 'TextParagraph')
    .map((w) => w.text);
  assert.ok(summaryTexts.some((t) => t.includes('OCR started: Lost_Scan.pdf')));
});

test('Unselected recovery grant auto-starts on homepage, keeps denied recovery informed, and supports legacy PROP_PENDING ids', () => {
  // 1. Homepage recovery auto-start when no file is selected
  const h = createHarness({
    driveFiles: {
      f_rec: { id: 'f_rec', name: 'Home_Recovery.pdf', mimeType: 'application/pdf', md5Checksum: 'm1', appProperties: {} },
    },
  });
  h.ctx.onOcrRecover({
    parameters: { fileId: 'f_rec', title: 'Home_Recovery.pdf', action: 'grant', origAction: 'flatten' },
  });

  const cards = h.ctx.onHomepage();
  assert.equal(cards.length, 1);
  const postBatches = h.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch'));
  assert.equal(postBatches.length, 1);
  const batchItems = JSON.parse(postBatches[0].params.payload).items;
  assert.equal(batchItems.length, 1);
  assert.equal(batchItems[0].fileId, 'f_rec');
  assert.equal(batchItems[0].action, 'flatten');
  assert.equal(h.propsStore.OCR_PENDING, undefined);
  assert.ok(
    cards[0].sections[0].widgets.some((w) => w.type === 'TextParagraph' && w.text.includes('Searchable copy started: Home_Recovery.pdf'))
  );

  // 2. Denied recovery (HTTP 404) stays queued with clear notice and retries on onOcrContinue
  const hDenied = createHarness();
  hDenied.ctx.onOcrRecover({
    parameters: { fileId: 'f_denied', title: 'Still_Locked.pdf', action: 'grant', origAction: 'replace' },
  });
  const deniedCards = hDenied.ctx.onHomepage();
  assert.ok(hDenied.propsStore.OCR_PENDING, 'denied recovery should remain pending');
  const noticeSection = deniedCards[0].sections[0];
  assert.ok(
    noticeSection.widgets.some((w) => w.type === 'TextParagraph' && /not granted yet/i.test(w.text)),
    'expected denied access guidance on homepage'
  );
  const contBtn = noticeSection.widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrContinue');
  assert.ok(contBtn, 'expected Grant access to next PDF button for denied recovery');

  const retryRes = hDenied.ctx.onOcrContinue({ drive: { selectedItems: [] } });
  assert.equal(retryRes.type, 'DriveItemsSelectedActionResponse');
  assert.deepEqual(retryRes.requestedFileScopes, ['f_denied']);

  // 3. Backward compatibility with legacy bare ids array in PROP_PENDING
  const hLegacy = createHarness({
    initialProps: {
      OCR_PENDING: JSON.stringify({ ids: ['legacy_1', 'legacy_2'], action: 'replace', lang: 'por+eng', t: 1700000000000 }),
    },
  });
  const loaded = hLegacy.ctx.loadPending_();
  assert.deepEqual(Array.from(loaded.ids), ['legacy_1', 'legacy_2']);
  assert.equal(loaded.entries.length, 2);
  assert.equal(loaded.entries[0].id, 'legacy_1');
  assert.equal(loaded.entries[0].source, 'selection');
});

test('Homepage onOcrContinue preserves selection queue, promotes next PDF, auto-starts on grant, and handles denied grant', () => {
  // 1. Multi-file selection queue continued from homepage: promotes first PDF, auto-starts on grant, preserves later PDFs
  const h = createHarness({
    driveFiles: {
      sel_1: {
        id: 'sel_1',
        name: 'First_Scan.pdf',
        mimeType: 'application/pdf',
        md5Checksum: 'm1',
        appProperties: {},
      },
      sel_2: {
        id: 'sel_2',
        name: 'Second_Scan.pdf',
        mimeType: 'application/pdf',
        md5Checksum: 'm2',
        appProperties: {},
      },
    },
  });
  const startRes = h.ctx.onOcrStart({
    drive: {
      selectedItems: [
        pdfItem('sel_1', 'First_Scan.pdf', false),
        pdfItem('sel_2', 'Second_Scan.pdf', false),
      ],
    },
  });
  assert.equal(startRes.type, 'DriveItemsSelectedActionResponse');
  assert.deepEqual(startRes.requestedFileScopes, ['sel_1']);

  // User returns to homepage with empty selection; both selection entries remain queued without Drive v3 lookups
  const homeBefore = h.ctx.onHomepage();
  assert.equal(homeBefore.length, 1);
  assert.equal(
    h.fetchCalls.filter((c) => c.url.includes('googleapis.com/drive/v3/files/')).length,
    0,
    'selection-only queue should not query Drive v3 on homepage before continue'
  );
  const homeContBtn = homeBefore[0].sections[0].widgets.find(
    (w) => w.type === 'TextButton' && w.action.functionName === 'onOcrContinue'
  );
  assert.ok(homeContBtn, 'expected Grant access to next PDF button on homepage');
  assert.match(homeContBtn.text, /\(2 left\)/);

  // User clicks Grant access to next PDF from homepage (empty selection)
  const contRes1 = h.ctx.onOcrContinue({ drive: { selectedItems: [] } });
  assert.equal(contRes1.type, 'DriveItemsSelectedActionResponse');
  assert.deepEqual(contRes1.requestedFileScopes, ['sel_1']);

  const promotedPending = JSON.parse(h.propsStore.OCR_PENDING);
  assert.deepEqual(promotedPending.entries, [
    { id: 'sel_1', title: 'First_Scan.pdf', source: 'recovery' },
    { id: 'sel_2', title: 'Second_Scan.pdf', source: 'selection' },
  ]);

  // User grants access to sel_1 -> onHomepage verifies and auto-starts sel_1 while preserving sel_2 without querying sel_2
  const homeAfterFirst = h.ctx.onHomepage();
  const driveLookupsAfterFirst = h.stats.fetchAllRequests.filter((c) => c.url.includes('googleapis.com/drive/v3/files/'));
  assert.equal(driveLookupsAfterFirst.length, 1, 'should only query Drive v3 for promoted sel_1');
  assert.ok(driveLookupsAfterFirst[0].url.includes('/sel_1?'));
  assert.equal(h.fetchCalls.filter((c) => c.url.includes('googleapis.com/drive/v3/files/')).length, 0);
  const postBatches1 = h.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch'));
  assert.equal(postBatches1.length, 1);
  assert.equal(JSON.parse(postBatches1[0].params.payload).items[0].fileId, 'sel_1');
  assert.ok(
    homeAfterFirst[0].sections[0].widgets.some(
      (w) => w.type === 'TextParagraph' && w.text.includes('OCR started: First_Scan.pdf')
    )
  );
  const contBtnAfterFirst = homeAfterFirst[0].sections[0].widgets.find(
    (w) => w.type === 'TextButton' && w.action.functionName === 'onOcrContinue'
  );
  assert.ok(contBtnAfterFirst, 'expected remaining queue button for sel_2');
  assert.match(contBtnAfterFirst.text, /\(1 left\)/);
  assert.deepEqual(JSON.parse(h.propsStore.OCR_PENDING).entries, [
    { id: 'sel_2', title: 'Second_Scan.pdf', source: 'selection' },
  ]);

  // Clicking Grant access on homepage promotes sel_2 and subsequent grant auto-starts it and clears queue
  const contRes2 = h.ctx.onOcrContinue({ drive: { selectedItems: [] } });
  assert.equal(contRes2.type, 'DriveItemsSelectedActionResponse');
  assert.deepEqual(contRes2.requestedFileScopes, ['sel_2']);
  assert.deepEqual(JSON.parse(h.propsStore.OCR_PENDING).entries, [
    { id: 'sel_2', title: 'Second_Scan.pdf', source: 'recovery' },
  ]);

  const homeAfterSecond = h.ctx.onHomepage();
  const postBatches2 = h.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch'));
  assert.equal(postBatches2.length, 2);
  assert.equal(JSON.parse(postBatches2[1].params.payload).items[0].fileId, 'sel_2');
  assert.equal(h.propsStore.OCR_PENDING, undefined, 'queue should be cleared after last PDF starts');
  assert.ok(
    homeAfterSecond[0].sections[0].widgets.some(
      (w) => w.type === 'TextParagraph' && w.text.includes('OCR started: Second_Scan.pdf')
    )
  );
  assert.equal(
    homeAfterSecond[0].sections[0].widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrContinue'),
    undefined
  );

  // 2. Denied grant (HTTP 404 from Drive v3) keeps promoted entry queued with retry notice and preserves later selection entries
  const hDenied = createHarness();
  hDenied.ctx.onOcrStart({
    drive: {
      selectedItems: [
        pdfItem('den_1', 'Denied_First.pdf', false),
        pdfItem('den_2', 'Queued_Second.pdf', false),
      ],
    },
  });
  const deniedCont1 = hDenied.ctx.onOcrContinue({ drive: { selectedItems: [] } });
  assert.equal(deniedCont1.type, 'DriveItemsSelectedActionResponse');
  assert.deepEqual(deniedCont1.requestedFileScopes, ['den_1']);

  const homeDenied = hDenied.ctx.onHomepage();
  const driveLookupsDenied = hDenied.stats.fetchAllRequests.filter((c) => c.url.includes('googleapis.com/drive/v3/files/'));
  assert.equal(driveLookupsDenied.length, 1, 'should only query Drive v3 for promoted den_1');
  assert.ok(driveLookupsDenied[0].url.includes('/den_1?'));
  assert.equal(hDenied.fetchCalls.filter((c) => c.url.includes('googleapis.com/drive/v3/files/')).length, 0);
  assert.ok(
    homeDenied[0].sections[0].widgets.some((w) => w.type === 'TextParagraph' && /not granted yet/i.test(w.text)),
    'expected denied-grant retry guidance on homepage'
  );
  assert.deepEqual(JSON.parse(hDenied.propsStore.OCR_PENDING).entries, [
    { id: 'den_1', title: 'Denied_First.pdf', source: 'recovery' },
    { id: 'den_2', title: 'Queued_Second.pdf', source: 'selection' },
  ]);

  // Clicking Grant access again retries den_1 without dropping den_2
  const retryRes = hDenied.ctx.onOcrContinue({ drive: { selectedItems: [] } });
  assert.equal(retryRes.type, 'DriveItemsSelectedActionResponse');
  assert.deepEqual(retryRes.requestedFileScopes, ['den_1']);

  // 3. Reselecting a promoted PDF in Drive before granting skips Drive v3 lookup in reconcilePendingQueue_
  const hResel = createHarness();
  hResel.ctx.onOcrStart({
    drive: { selectedItems: [pdfItem('sel_r1', 'Reselected.pdf', false)] },
  });
  hResel.ctx.onOcrContinue({ drive: { selectedItems: [] } });
  assert.equal(JSON.parse(hResel.propsStore.OCR_PENDING).entries[0].source, 'recovery');

  hResel.ctx.onDriveItemsSelected({
    drive: { selectedItems: [pdfItem('sel_r1', 'Reselected.pdf', false)] },
  });
  const reselDriveCalls = hResel.fetchCalls.filter((c) => c.url.includes('googleapis.com/drive/v3/files/'));
  assert.equal(reselDriveCalls.length, 0, 'reselected promoted PDF should not trigger serial Drive v3 lookup');
  assert.equal(hResel.stats.fetchAllCalls, 0, 'reselected promoted PDF should not trigger batched Drive v3 lookup');
  assert.equal(JSON.parse(hResel.propsStore.OCR_PENDING).entries[0].id, 'sel_r1');
});

test('Completing or expiring the last queued PDF in onOcrContinue updates Drive card and removes stale queue buttons', () => {
  // 1. Finishing the last queued PDF via onOcrContinue updates the Drive card
  const h = createHarness();
  const sel = [pdfItem('p1', 'Last.pdf', false)];
  h.ctx.onOcrStart({ drive: { selectedItems: sel } });

  sel[0].addonHasFileScopePermission = true;
  const finishRes = h.ctx.onOcrContinue({ drive: { selectedItems: sel } });
  assert.equal(finishRes.type, 'ActionResponse');
  assert.equal(finishRes.notification.text, 'Started OCR for 1 PDF.');
  assert.equal(finishRes.navigation.op, 'updateCard');
  assert.equal(h.propsStore.OCR_PENDING, undefined);

  const finishButtons = finishRes.navigation.card.sections[1].widgets.filter((w) => w.type === 'TextButton');
  assert.equal(finishButtons.find((b) => b.action.functionName === 'onOcrContinue'), undefined);
  assert.equal(finishButtons.find((b) => b.action.functionName === 'onOcrCancelQueue'), undefined);

  // 2. Expiring the queue before clicking onOcrContinue updates the Drive card and removes stale buttons
  const hExp = createHarness();
  const selExp = [pdfItem('p2', 'Expired.pdf', false)];
  hExp.ctx.onOcrStart({ drive: { selectedItems: selExp } });
  hExp.advanceTime(5 * 60 * 1000 + 1);

  const expRes = hExp.ctx.onOcrContinue({ drive: { selectedItems: selExp } });
  assert.equal(expRes.type, 'ActionResponse');
  assert.equal(expRes.notification.text, 'No pending permission requests.');
  assert.equal(expRes.navigation.op, 'updateCard');
  assert.equal(hExp.propsStore.OCR_PENDING, undefined);

  const expButtons = expRes.navigation.card.sections[2].widgets.filter((w) => w.type === 'TextButton');
  assert.equal(expButtons.find((b) => b.action.functionName === 'onOcrContinue'), undefined);
  assert.equal(expButtons.find((b) => b.action.functionName === 'onOcrCancelQueue'), undefined);
  const startBtn = expButtons.find((b) => b.action.functionName === 'onOcrStart');
  assert.ok(startBtn, 'expected Start OCR button restored after expired queue cleared');
});

test('onOcrDriveRefresh and empty onOcrLangChange preserve active queue buttons while PROP_PENDING is valid', () => {
  const h = createHarness();
  const sel = [
    pdfItem('q1', 'Queued1.pdf', false),
    pdfItem('q2', 'Queued2.pdf', false),
  ];
  h.ctx.onOcrStart({ drive: { selectedItems: sel } });
  assert.ok(h.propsStore.OCR_PENDING);

  // Refreshing the Drive card keeps the queue buttons visible
  const refreshRes = h.ctx.onOcrDriveRefresh({ drive: { selectedItems: sel } });
  assert.equal(refreshRes.navigation.op, 'updateCard');
  const refreshActions = refreshRes.navigation.card.sections[1].widgets;
  const refreshCont = refreshActions.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrContinue');
  const refreshCancel = refreshActions.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrCancelQueue');
  assert.ok(refreshCont, 'expected Continue button after onOcrDriveRefresh');
  assert.equal(refreshCont.text, 'Grant access to next PDF (2 left)');
  assert.ok(refreshCancel, 'expected Cancel button after onOcrDriveRefresh');

  // Clearing all language checkboxes resets to defaults without hiding active queue buttons
  const langRes = h.ctx.onOcrLangChange({
    drive: { selectedItems: sel },
    commonEventObject: { formInputs: { ocr_lang: { stringInputs: { value: [] } } } },
  });
  assert.equal(langRes.navigation.op, 'updateCard');
  const langActions = langRes.navigation.card.sections[1].widgets;
  const langCont = langActions.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrContinue');
  const langCancel = langActions.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrCancelQueue');
  assert.ok(langCont, 'expected Continue button after empty onOcrLangChange reset');
  assert.equal(langCont.text, 'Grant access to next PDF (2 left)');
  assert.ok(langCancel, 'expected Cancel button after empty onOcrLangChange reset');
});

test('Mixed batch skips requestFileScope on HTTP 429 or 503 and preserves batch summary when eligible starts cleanly', () => {
  // 1. Mixed batch hitting HTTP 429 skips requestFileScope and returns failure summary immediately
  const h429 = createHarness({
    onFetch(url, params) {
      if (url.endsWith('/jobs/batch')) {
        const body = JSON.parse(params.payload);
        return {
          getResponseCode() { return 200; },
          getContentText() {
            return JSON.stringify({
              results: body.items.map((it, idx) => (
                idx === 0
                  ? { fileId: it.fileId, http: 202, status: 'queued', jobId: 'job-1' }
                  : { fileId: it.fileId, http: 429, status: 'error', error_code: 'active_limit', error_details: { active: 2, max_active: 2 } }
              )),
            });
          },
        };
      }
      if (url.endsWith('/jobs/status')) {
        return {
          getResponseCode() { return 200; },
          getContentText() { return JSON.stringify({ jobs: { 'job-1': { status: 'queued' } } }); },
        };
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  const res429 = h429.ctx.onOcrStart({
    drive: {
      selectedItems: [
        pdfItem('f1', 'Ready1.pdf', true),
        pdfItem('f2', 'Ready2.pdf', true),
        pdfItem('f3', 'Locked.pdf', false),
      ],
    },
  });
  assert.equal(res429.type, 'ActionResponse');
  assert.equal(h429.propsStore.OCR_PENDING, undefined, 'must not queue ungranted files after 429');
  assert.equal(res429.navigation.op, 'pushCard');
  assert.match(res429.notification.text, /Started OCR for 1 PDF\./);
  assert.match(res429.notification.text, /1 failed \(Active job limit reached/);

  // 2. Mixed batch hitting HTTP 503 skips requestFileScope and reports queue full
  const h503 = createHarness({
    onFetch(url) {
      if (url.endsWith('/jobs/batch')) {
        return {
          getResponseCode() { return 503; },
          getContentText() { return JSON.stringify({ error: 'queue_full' }); },
        };
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  const res503 = h503.ctx.onOcrStart({
    drive: {
      selectedItems: [
        pdfItem('f1', 'Ready1.pdf', true),
        pdfItem('f2', 'Locked.pdf', false),
      ],
    },
  });
  assert.equal(res503.type, 'ActionResponse');
  assert.equal(h503.propsStore.OCR_PENDING, undefined, 'must not queue ungranted files after 503');
  assert.match(res503.notification.text, /1 failed \(The server queue is full\. Try again in a minute\)/);

  // 3. Mixed batch where eligible succeeds saves batchNotice and displays it in onDriveItemsSelected after Allow
  const hMixed = createHarness();
  const selMixed = [
    pdfItem('f_ok', 'Ready.pdf', true),
    pdfItem('f_lock', 'Locked.pdf', false),
  ];
  const promptRes = hMixed.ctx.onOcrStart({ drive: { selectedItems: selMixed } });
  assert.equal(promptRes.type, 'DriveItemsSelectedActionResponse');
  assert.deepEqual(promptRes.requestedFileScopes, ['f_lock']);
  const pendingPayload = JSON.parse(hMixed.propsStore.OCR_PENDING);
  assert.equal(pendingPayload.batchNotice, 'Started OCR for 1 PDF.');

  selMixed[1].addonHasFileScopePermission = true;
  const afterAllowCard = hMixed.ctx.onDriveItemsSelected({ drive: { selectedItems: selMixed } });
  const summaryTexts = afterAllowCard.sections[0].widgets
    .filter((w) => w.type === 'TextParagraph')
    .map((w) => w.text);
  assert.ok(summaryTexts.some((t) => t.includes('Started OCR for 1 PDF.')), 'expected saved batchNotice on refreshed Drive card');
  assert.ok(summaryTexts.some((t) => t.includes('OCR started: Locked.pdf')), 'expected newly granted PDF confirmation');
  assert.equal(hMixed.propsStore.OCR_PENDING, undefined);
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
    assert.match(p.text, /Status details are no longer available/i);
    assert.match(p.text, /Check your file in Drive or click Retry/i);
    assert.doesNotMatch(p.text, /1 hour or a server restart/i);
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
  assert.equal(texts[3], '<b>Scan_2.pdf</b><br>Queued \u00b7 Searchable copy \u00b7 position 2 \u00b7 1 min 5 s');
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
    '<b>Old.pdf</b><br>Expired<br>Status details are no longer available. Check your file in Drive or click Retry if it was not updated.'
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
  // 10 Drive v3 metadata GETs + 1 cold GET /health batched in the same wave
  assert.deepEqual(stats.fetchAllBatchSizes, [11]);
  assert.equal(stats.tokenCalls, 1);

  const rows = card.sections[0].widgets.filter((w) => w.type === 'DecoratedText');
  assert.equal(rows.length, 10);
  assert.equal(rows[0].text, 'Doc 1.pdf');
  assert.equal(rows[0].bottomLabel, 'Ready');
  assert.equal(rows[1].text, 'Doc 2.pdf');
  assert.equal(rows[1].bottomLabel, 'OCR done, can be reverted');
  assert.equal(rows[4].text, 'Doc 5.pdf');
  assert.equal(rows[4].bottomLabel, 'OCR done, can be reverted');

  const actionButtons = card.sections[2].widgets.filter((w) => w.type === 'TextButton').map((w) => w.text);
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
  assert.equal(resp.notification.text, 'Started OCR for 2 PDFs. 8 failed (Usage limit reached. Try again later).');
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
  assert.equal(resp.notification.text, 'Started revert for 1 PDF. 2 skipped.');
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
    'Started OCR for 2 PDFs. 8 failed (Active job limit reached (2 of 2 running). Wait for a job to finish before starting another).'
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
  // 1 batch attempt (404) via fetch + 1 batched fetchAll wave for the 2 legacy GETs
  assert.equal(stats.fetchCalls.length, 1);
  assert.equal(stats.fetchAllCalls, 1);
  assert.deepEqual(stats.fetchAllBatchSizes, [2]);
  const saved = JSON.parse(propsStore.OCR_JOBS);
  assert.equal(saved[0].status, 'done');
  assert.equal(saved[1].status, 'expired');

  // Next refresh makes 0 requests because both are cached terminal states
  ctx.buildStatusCard_();
  assert.equal(stats.fetchCalls.length, 1);
  assert.equal(stats.fetchAllCalls, 1);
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
    'Started OCR for 2 PDFs. 2 failed (Active job limit reached (2 of 2 running). Wait for a job to finish before starting another).'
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
  assert.equal(resp503.notification.text, '4 failed (The server queue is full. Try again in a minute).');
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
      assert.equal(res.notification.text, 'Started OCR for 2 PDFs. 8 failed (The server queue is full. Try again in a minute).');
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
test('Unselected recovery grant performs 1 bounded Drive v3 lookup and auto-starts onDriveItemsSelected and onHomepage', () => {
  const { ctx, stats, propsStore } = createHarness({
    onDriveFetch(req) {
      const url = req.url || '';
      if (url.startsWith('https://www.googleapis.com/drive/v3/files/REC_1')) {
        assert.match(req.headers.Authorization, /^Bearer \S+/);
        return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ id: 'REC_1', name: 'Recovered.pdf', mimeType: 'application/pdf', md5Checksum: 'm1', appProperties: {} }) };
      }
      if (url.startsWith('https://www.googleapis.com/drive/v3/files/REC_2')) {
        assert.match(req.headers.Authorization, /^Bearer \S+/);
        return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ id: 'REC_2', name: 'HomeRecovered.pdf', mimeType: 'application/pdf', md5Checksum: 'm2', appProperties: {} }) };
      }
      return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ md5Checksum: 'other', appProperties: {} }) };
    },
    onFetch(url, params) {
      if (url.endsWith('/jobs/batch')) {
        const body = JSON.parse(params.payload);
        return { getResponseCode: () => 200, getContentText: () => JSON.stringify({
          results: body.items.map((it) => ({ fileId: it.fileId, http: 202, status: 'queued', jobId: 'rec_job_' + it.fileId })),
          queued: body.items.length,
        }) };
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  const prompt = ctx.onOcrRecover({
    parameters: { fileId: 'REC_1', title: 'Recovered.pdf', action: 'grant', origAction: 'replace' },
  });
  assert.deepEqual(prompt.requestedFileScopes, ['REC_1']);

  const card = ctx.onDriveItemsSelected({ drive: { selectedItems: makeItems(1) } });
  const driveCalls = stats.fetchAllRequests.filter((c) => c.url.includes('/drive/v3/files/REC_1'));
  assert.equal(driveCalls.length, 1);
  assert.equal(stats.fetchCalls.filter((c) => c.url.includes('/drive/v3/files/')).length, 0);
  assert.equal(stats.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch')).length, 1);
  assert.equal(propsStore.OCR_PENDING, undefined);
  assert.ok(allParagraphTexts(card).some((t) => t.includes('OCR started: Recovered.pdf')));

  // Also verify homepage-originated recovery grant
  ctx.onOcrRecover({
    parameters: { fileId: 'REC_2', title: 'HomeRecovered.pdf', action: 'grant', origAction: 'flatten' },
  });
  const homeCards = ctx.onHomepage();
  assert.equal(homeCards.length, 1);
  assert.equal(stats.fetchCalls.filter((c) => c.url.includes('/drive/v3/files/')).length, 0);
  assert.equal(propsStore.OCR_PENDING, undefined);
  assert.ok(allParagraphTexts(homeCards[0]).some((t) => t.includes('Searchable copy started: HomeRecovered.pdf')));
});

test('onOcrDriveRefresh and onOcrLangChange preserve active queues, and onOcrContinue clears stale buttons on completion', () => {
  const { ctx, propsStore } = createHarness({
    onFetch(url, params) {
      if (url.endsWith('/jobs/batch')) {
        const body = JSON.parse(params.payload);
        return { getResponseCode: () => 200, getContentText: () => JSON.stringify({
          results: body.items.map((it) => ({ fileId: it.fileId, http: 202, status: 'queued', jobId: 'job_cont_1' })),
          queued: body.items.length,
        }) };
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  const items = makeItems(1, { addonHasFileScopePermission: false });
  const prompt = ctx.onOcrStart({ drive: { selectedItems: items } });
  assert.deepEqual(prompt.requestedFileScopes, ['FILE_ID_0001']);

  const refreshed = ctx.onOcrDriveRefresh({ drive: { selectedItems: items } });
  assert.equal(refreshed.navigation.op, 'updateCard');
  assert.ok(
    refreshed.navigation.card.sections.some((s) => s.widgets.some((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrContinue'))
  );

  const reset = ctx.onOcrLangChange({
    drive: { selectedItems: items },
    commonEventObject: { formInputs: { ocr_lang: { stringInputs: { value: [] } } } },
  });
  assert.ok(
    reset.navigation.card.sections.some((s) => s.widgets.some((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrContinue'))
  );

  items[0].addonHasFileScopePermission = true;
  const finished = ctx.onOcrContinue({ drive: { selectedItems: items } });
  assert.equal(propsStore.OCR_PENDING, undefined);
  assert.equal(finished.notification.text, 'Started OCR for 1 PDF.');
  assert.equal(finished.navigation.op, 'updateCard');
  assert.equal(
    finished.navigation.card.sections.some((s) => s.widgets.some((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrContinue')),
    false
  );
});

test('runAction_ stops before requestFileScope on 429/503 and preserves batchNotice across permission dialog when eligible succeeds', () => {
  // 404 fallback hitting 503 skips requestFileScope
  const h503 = createHarness({
    onFetch(url) {
      if (url.endsWith('/jobs/batch')) return { getResponseCode: () => 404, getContentText: () => JSON.stringify({ error: 'not found' }) };
      if (url.endsWith('/jobs')) return { getResponseCode: () => 503, getContentText: () => JSON.stringify({ error: 'queue full' }) };
      throw new Error('Unexpected URL: ' + url);
    },
  });
  const mixed503 = [
    ...makeItems(1, { addonHasFileScopePermission: true }),
    { id: 'LOCKED_1', title: 'Locked.pdf', mimeType: 'application/pdf', addonHasFileScopePermission: false },
  ];
  const resp503 = h503.ctx.onOcrStart({ drive: { selectedItems: mixed503 } });
  assert.equal(resp503.requestedFileScopes, undefined);
  assert.equal(h503.propsStore.OCR_PENDING, undefined);
  assert.match(resp503.notification.text, /server queue is full/i);

  // Clean eligible batch saves batchNotice and displays it in onDriveItemsSelected
  const hOk = createHarness({
    onFetch(url, params) {
      if (url.endsWith('/jobs/batch')) {
        const items = JSON.parse(params.payload).items;
        return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ results: items.map((it, i) => ({ fileId: it.fileId, http: 202, jobId: `j_${i}` })), queued: items.length }) };
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  const mixedOk = [
    ...makeItems(1, { addonHasFileScopePermission: true }),
    { id: 'LOCKED_2', title: 'Locked2.pdf', mimeType: 'application/pdf', addonHasFileScopePermission: false },
  ];
  const promptOk = hOk.ctx.onOcrStart({ drive: { selectedItems: mixedOk } });
  assert.deepEqual(promptOk.requestedFileScopes, ['LOCKED_2']);
  assert.equal(JSON.parse(hOk.propsStore.OCR_PENDING).batchNotice, 'Started OCR for 1 PDF.');

  mixedOk[1].addonHasFileScopePermission = true;
  const card = hOk.ctx.onDriveItemsSelected({ drive: { selectedItems: mixedOk } });
  const texts = allParagraphTexts(card);
  assert.ok(texts.some((t) => t.includes('Started OCR for 1 PDF.')));
  assert.ok(texts.some((t) => t.includes('OCR started: Locked2.pdf')));
});

test('onOcrStart on 2 permitted PDFs with no prior active jobs sends 1 fetchAll, 1 POST /jobs/batch, and 0 POST /jobs/status', () => {
  const now = 1_700_000_000_000;
  const FakeDate = { now: () => now };
  const items = makeItems(2, { addonHasFileScopePermission: true });
  const { ctx, stats } = createHarness({
    forbidSerialDriveGet: true,
    Date: FakeDate,
    ocrUrl: 'https://ocr.example.test',
    onDriveFetch() {
      return [200, { md5Checksum: 'm0', appProperties: {} }];
    },
    onFetch(url, params) {
      if (url.endsWith('/jobs/batch')) {
        const body = JSON.parse(params.payload);
        return [200, {
          results: body.items.map((it, idx) => ({
            fileId: it.fileId,
            http: 202,
            status: 'queued',
            jobId: `fresh_${idx + 1}`,
          })),
          queued: body.items.length,
        }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  const resp = ctx.onOcrStart({ drive: { selectedItems: items } });
  assert.equal(stats.fetchAllCalls, 1);
  assert.deepEqual(stats.fetchAllBatchSizes, [2]);
  assert.equal(stats.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch')).length, 1);
  assert.equal(stats.fetchCalls.filter((c) => c.url.endsWith('/jobs/status')).length, 0);
  assert.equal(resp.navigation.op, 'pushCard');
  const statusCard = resp.navigation.card;
  assert.equal(statusCard.header.title, 'OCR status');
  const texts = allParagraphTexts(statusCard);
  assert.ok(texts.some((t) => t.includes('<b>Doc 1.pdf</b><br>Queued \u00b7 OCR')));
  assert.ok(texts.some((t) => t.includes('<b>Doc 2.pdf</b><br>Queued \u00b7 OCR')));
});

test('onOcrStart skips polling freshly submitted jobs while still polling older active jobs', () => {
  const now = 1_700_000_000_000;
  const FakeDate = { now: () => now };
  const statusPolls = [];
  const items = makeItems(2, { addonHasFileScopePermission: true });
  const { ctx, stats } = createHarness({
    forbidSerialDriveGet: true,
    Date: FakeDate,
    ocrUrl: 'https://ocr.example.test',
    initialProps: {
      OCR_JOBS: JSON.stringify([
        { jobId: 'older_active_1', fileId: 'OTHER_FILE', title: 'Earlier.pdf', action: 'replace', startedAt: now - 5000 },
      ]),
    },
    onDriveFetch() {
      return [200, { md5Checksum: 'm0', appProperties: {} }];
    },
    onFetch(url, params) {
      if (url.endsWith('/jobs/batch')) {
        const body = JSON.parse(params.payload);
        return [200, {
          results: body.items.map((it, idx) => ({
            fileId: it.fileId,
            http: 202,
            status: 'queued',
            jobId: `new_batch_${idx + 1}`,
          })),
          queued: body.items.length,
        }];
      }
      if (url.endsWith('/jobs/status')) {
        const body = JSON.parse(params.payload);
        statusPolls.push(body.jobIds);
        return [200, {
          jobs: {
            older_active_1: { status: 'running', stage: 'ocr', pages_done: 2, pages_total: 4, run_s: 12 },
          },
        }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  const resp = ctx.onOcrStart({ drive: { selectedItems: items } });
  assert.equal(stats.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch')).length, 1);
  assert.deepEqual(statusPolls, [['older_active_1']]);
  const texts = allParagraphTexts(resp.navigation.card);
  assert.ok(texts.some((t) => t.includes('<b>Doc 1.pdf</b><br>Queued \u00b7 OCR')));
  assert.ok(texts.some((t) => t.includes('<b>Earlier.pdf</b><br>OCR page 2 of 4 (50%) \u00b7 12 s')));
});

test('onOcrRecover skips POST /jobs/status when no prior active jobs exist and polls only older active jobs when present', () => {
  const now = 1_700_000_000_000;
  const FakeDate = { now: () => now };

  // Case 1: no prior active jobs -> 1 POST /jobs, 0 POST /jobs/status
  const hEmpty = createHarness({
    Date: FakeDate,
    ocrUrl: 'https://ocr.example.test',
    onFetch(url) {
      if (url.endsWith('/jobs')) {
        return [202, { jobId: 'rec_job_1', status: 'queued' }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  const resp1 = hEmpty.ctx.onOcrRecover({
    parameters: { fileId: 'f_rec_1', title: 'Retry.pdf', action: 'replace' },
  });
  assert.equal(hEmpty.stats.fetchCalls.filter((c) => c.url.endsWith('/jobs')).length, 1);
  assert.equal(hEmpty.stats.fetchCalls.filter((c) => c.url.endsWith('/jobs/status')).length, 0);
  assert.equal(resp1.navigation.op, 'updateCard');
  assert.ok(allParagraphTexts(resp1.navigation.card).some((t) => t.includes('<b>Retry.pdf</b><br>Queued \u00b7 OCR')));

  // Case 2: older active job present -> 1 POST /jobs, 1 POST /jobs/status containing only the older job ID
  const polledBatches = [];
  const hWithOlder = createHarness({
    Date: FakeDate,
    ocrUrl: 'https://ocr.example.test',
    initialProps: {
      OCR_JOBS: JSON.stringify([
        { jobId: 'old_job_99', fileId: 'f_old', title: 'Older.pdf', action: 'replace', startedAt: now - 3000 },
      ]),
    },
    onFetch(url, params) {
      if (url.endsWith('/jobs')) {
        return [202, { jobId: 'rec_job_2', status: 'queued' }];
      }
      if (url.endsWith('/jobs/status')) {
        const body = JSON.parse(params.payload);
        polledBatches.push(body.jobIds);
        return [200, {
          jobs: {
            old_job_99: { status: 'running', stage: 'downloading', run_s: 3 },
          },
        }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  const resp2 = hWithOlder.ctx.onOcrRecover({
    parameters: { fileId: 'f_rec_2', title: 'Retry2.pdf', action: 'flatten' },
  });
  assert.equal(hWithOlder.stats.fetchCalls.filter((c) => c.url.endsWith('/jobs')).length, 1);
  assert.deepEqual(polledBatches, [['old_job_99']]);
  const texts2 = allParagraphTexts(resp2.navigation.card);
  assert.ok(texts2.some((t) => t.includes('<b>Retry2.pdf</b><br>Queued \u00b7 Searchable copy')));
  assert.ok(texts2.some((t) => t.includes('<b>Older.pdf</b><br>Downloading PDF \u00b7 3 s')));

  // Case 3: explicit onOcrStatusRefresh still polls all active jobs including rec_job_2
  const refreshPolls = [];
  const hRefresh = createHarness({
    Date: FakeDate,
    ocrUrl: 'https://ocr.example.test',
    initialProps: { OCR_JOBS: hWithOlder.propsStore.OCR_JOBS },
    onFetch(url, params) {
      if (url.endsWith('/jobs/status')) {
        const body = JSON.parse(params.payload);
        refreshPolls.push(body.jobIds);
        return [200, { jobs: { old_job_99: { status: 'queued' }, rec_job_2: { status: 'queued' } } }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  hRefresh.ctx.onOcrStatusRefresh();
  assert.deepEqual(refreshPolls, [['old_job_99', 'rec_job_2']]);
});

test('onOcrStart on 10 permitted PDFs with HTTP 503 sends 1 fetchAll wave (10 Drive GETs) and flatten failure safely fetches metadata', () => {
  const items = makeItems(10, { addonHasFileScopePermission: true });
  const hStart = createHarness({
    forbidSerialDriveGet: true,
    ocrUrl: 'https://ocr.example.test',
    onDriveFetch() {
      return [200, { md5Checksum: 'm0', appProperties: {} }];
    },
    onFetch(url) {
      if (url.endsWith('/jobs/batch')) {
        return [503, { error: 'queue_full' }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  const resp = hStart.ctx.onOcrStart({ drive: { selectedItems: items } });
  assert.equal(hStart.stats.fetchAllCalls, 1);
  assert.deepEqual(hStart.stats.fetchAllBatchSizes, [10]);
  assert.equal(resp.navigation.op, 'updateCard');
  assert.ok(allParagraphTexts(resp.navigation.card).some((t) => t.includes('10 PDFs could not be started')));

  // Flatten failure recovery: runAction_ starts with ourResults = {}, so buildDriveCard_ must still fetch permitted metadata once
  const hFlatten = createHarness({
    forbidSerialDriveGet: true,
    ocrUrl: 'https://ocr.example.test',
    onDriveFetch(req) {
      if (req.url.includes('FILE_ID_0001')) {
        return [200, { md5Checksum: 'm1', appProperties: { ocrPrevRev: 'rev1', ocrMd5: 'm1' } }];
      }
      return [200, { md5Checksum: 'm0', appProperties: {} }];
    },
    onFetch(url) {
      if (url.endsWith('/jobs/batch')) {
        return [503, { error: 'queue_full' }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  const flatItems = makeItems(2, { addonHasFileScopePermission: true });
  const flatResp = hFlatten.ctx.onOcrFlatten({ drive: { selectedItems: flatItems } });
  assert.equal(hFlatten.stats.fetchAllCalls, 1);
  // 2 Drive v3 metadata GETs + 1 cold GET /health in 1 wave
  assert.deepEqual(hFlatten.stats.fetchAllBatchSizes, [3]);
  const rows = flatResp.navigation.card.sections[1].widgets.filter((w) => w.type === 'DecoratedText');
  assert.equal(rows[0].bottomLabel, 'OCR done, can be reverted');
  assert.equal(rows[1].bottomLabel, 'Ready');
});

test('buildDriveCard_ with cold health cache and failing /health sends exactly 1 GET /health and recovers on next render', () => {
  let healthShouldFail = true;
  let healthCalls = 0;
  const items = makeItems(3, { addonHasFileScopePermission: true });
  const { ctx, scriptCache } = createHarness({
    forbidSerialDriveGet: true,
    ocrUrl: 'https://ocr.example.test',
    onDriveFetch() {
      return [200, { md5Checksum: 'm0', appProperties: {} }];
    },
    onHealth() {
      healthCalls++;
      if (healthShouldFail) {
        return {
          getResponseCode() { return 503; },
          getContentText() { return JSON.stringify({ error: 'unavailable' }); },
        };
      }
      return {
        getResponseCode() { return 200; },
        getContentText() { return JSON.stringify({ languages: ['por', 'eng', 'fra'], max_active_jobs: 5 }); },
      };
    },
  });

  // First render: cold cache + failing /health -> exactly 1 GET /health, fallback languages & concurrency notice, nothing cached
  const card1 = ctx.buildDriveCard_(items);
  assert.equal(healthCalls, 1);
  assert.equal(scriptCache.has(ctx.HEALTH_CACHE_KEY), false);
  const texts1 = allParagraphTexts(card1);
  assert.ok(texts1.some((t) => t.includes('Up to 2 PDFs can run at once')));

  // Second render after server recovers -> 1 more GET /health (2 total), caches healthy response, reflects max_active_jobs=5 (no concurrency notice for 3 items)
  healthShouldFail = false;
  ctx.resetStorageCaches_();
  const card2 = ctx.buildDriveCard_(items);
  assert.equal(healthCalls, 2);
  assert.equal(scriptCache.has(ctx.HEALTH_CACHE_KEY), true);
  const texts2 = allParagraphTexts(card2);
  assert.equal(texts2.some((t) => t.includes('can run at once')), false);
});

test('Retrying failed or expired recent job supersedes old entry and hides stale retry buttons', () => {
  const now = Date.now();
  let jobCounter = 0;
  let serverStatus = { status: 'running', stage: 'ocr', pages_done: 1, pages_total: 3, run_s: 4 };
  const h = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([
        {
          jobId: 'j-err-1',
          fileId: 'f-1',
          title: 'Invoice.pdf',
          action: 'replace',
          status: 'error',
          error: 'ocr_timeout',
          startedAt: now - 10 * 60 * 1000,
          finishedAt: now - 9 * 60 * 1000,
        },
        {
          jobId: 'j-exp-2',
          fileId: 'f-2',
          title: 'Archive.pdf',
          action: 'flatten',
          status: 'expired',
          startedAt: now - 70 * 60 * 1000,
          finishedAt: now - 5 * 60 * 1000,
        },
      ]),
    },
    onFetch(url, params) {
      if (params && params.method === 'post' && url.endsWith('/jobs')) {
        jobCounter++;
        return {
          getResponseCode: () => 202,
          getContentText: () => JSON.stringify({ jobId: 'j-retry-' + jobCounter }),
        };
      }
      if (params && params.method === 'post' && url.endsWith('/jobs/status')) {
        const ids = JSON.parse(params.payload).jobIds;
        const jobs = {};
        ids.forEach((id) => { jobs[id] = serverStatus; });
        return {
          getResponseCode: () => 200,
          getContentText: () => JSON.stringify({ jobs }),
        };
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  // Initial status card shows Retry for both f-1 (error) and f-2 (expired)
  const initialCard = h.ctx.buildStatusCard_();
  const initialRecent = initialCard.sections.find((s) => s.header === 'Recent jobs');
  const initialBtns = initialRecent.widgets.filter((w) => w.type === 'TextButton');
  const f1RetryBtn = initialBtns.find((b) => b.text === 'Retry Invoice.pdf');
  const f2RetryBtn = initialBtns.find((b) => b.text === 'Retry Archive.pdf');
  assert.ok(f1RetryBtn, 'expected Retry button for f-1');
  assert.ok(f2RetryBtn, 'expected Retry button for f-2');

  // Click Retry on f-1 -> starts 1 job, marks j-err-1 superseded, hides Retry on j-err-1
  const res1 = h.ctx.onOcrRecover({ parameters: f1RetryBtn.action.parameters });
  assert.equal(res1.navigation.op, 'updateCard');
  const stored1 = JSON.parse(h.propsStore.OCR_JOBS);
  assert.equal(stored1.find((j) => j.jobId === 'j-err-1').superseded, true);
  assert.ok(stored1.find((j) => j.jobId === 'j-retry-1'), 'expected new retry job appended');

  const active1 = res1.navigation.card.sections.find((s) => s.header === 'Active jobs');
  assert.ok(active1, 'expected Active jobs section');
  assert.match(active1.widgets[0].text, /Invoice\.pdf/);
  const recent1 = res1.navigation.card.sections.find((s) => s.header === 'Recent jobs');
  const recentBtns1 = recent1.widgets.filter((w) => w.type === 'TextButton');
  assert.equal(recentBtns1.some((b) => b.text === 'Retry Invoice.pdf'), false, 'superseded error must hide Retry button');
  assert.equal(recentBtns1.some((b) => b.text === 'Retry Archive.pdf'), true, 'unrelated expired job keeps Retry button');

  // Click Retry on f-2 (expired) -> hides Retry on j-exp-2 while keeping Open link and history text
  const res2 = h.ctx.onOcrRecover({ parameters: f2RetryBtn.action.parameters });
  const stored2 = JSON.parse(h.propsStore.OCR_JOBS);
  assert.equal(stored2.find((j) => j.jobId === 'j-exp-2').superseded, true);
  const recent2 = res2.navigation.card.sections.find((s) => s.header === 'Recent jobs');
  const recentBtns2 = recent2.widgets.filter((w) => w.type === 'TextButton');
  assert.equal(recentBtns2.some((b) => b.text === 'Retry Archive.pdf'), false, 'superseded expired job must hide Retry button');
  assert.equal(recentBtns2.some((b) => b.text === 'Open Archive.pdf'), true, 'expired job retains Open link');

  // Once j-retry-1 finishes, Recent jobs shows Open for completed job and keeps old error as history without Retry
  serverStatus = { status: 'done', pages: 3, run_s: 12, result_id: 'res-f1' };
  const doneCard = h.ctx.buildStatusCard_();
  const doneRecent = doneCard.sections.find((s) => s.header === 'Recent jobs');
  const doneParas = doneRecent.widgets.filter((w) => w.type === 'TextParagraph').map((w) => w.text);
  assert.ok(doneParas.some((t) => t.includes('Invoice.pdf') && t.includes('Failed: OCR timed out')), 'older error remains readable as history');
  const doneBtns = doneRecent.widgets.filter((w) => w.type === 'TextButton');
  assert.ok(doneBtns.some((b) => b.text === 'Open Invoice.pdf' && b.openLink && b.openLink.url.includes('res-f1')));
  assert.equal(doneBtns.some((b) => b.action && b.action.functionName === 'onOcrRecover'), false, 'no stale retry buttons remain');
});

test('buildStatusCard_ hides recovery buttons on non-latest records and respects active action conflict rules', () => {
  const now = Date.now();
  const h = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([
        // Legacy older error (without superseded flag) followed by newer done job for same fileId
        { jobId: 'j-old-err', fileId: 'f-done', title: 'Finished.pdf', action: 'replace', status: 'error', error: 'drive_error', startedAt: now - 50000 },
        { jobId: 'j-new-done', fileId: 'f-done', title: 'Finished.pdf', action: 'replace', status: 'done', result_id: 'res-done', startedAt: now - 40000 },
        // Active flatten does NOT block replace recovery, but DOES block flatten recovery
        { jobId: 'j-act-flat', fileId: 'f-flat-ok', title: 'FlatOk.pdf', action: 'flatten', startedAt: now - 30000 },
        { jobId: 'j-err-rep', fileId: 'f-flat-ok', title: 'FlatOk.pdf', action: 'replace', status: 'error', error: 'ocr_timeout', startedAt: now - 20000 },
        { jobId: 'j-act-flat2', fileId: 'f-flat-blk', title: 'FlatBlock.pdf', action: 'flatten', startedAt: now - 30000 },
        { jobId: 'j-err-flat', fileId: 'f-flat-blk', title: 'FlatBlock.pdf', action: 'replace', status: 'error', error: 'already_searchable', startedAt: now - 20000 },
        // Active replace blocks flatten recovery
        { jobId: 'j-act-rep', fileId: 'f-rep-blk', title: 'RepBlock.pdf', action: 'replace', startedAt: now - 30000 },
        { jobId: 'j-err-flat2', fileId: 'f-rep-blk', title: 'RepBlock.pdf', action: 'replace', status: 'error', error: 'already_searchable', startedAt: now - 20000 },
      ]),
    },
    onFetch(url, params) {
      if (params && params.method === 'post' && url.endsWith('/jobs/status')) {
        const ids = JSON.parse(params.payload).jobIds;
        const jobs = {};
        ids.forEach((id) => { jobs[id] = { status: 'running', stage: 'ocr', pages_done: 1, pages_total: 2 }; });
        return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ jobs }) };
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  const card = h.ctx.buildStatusCard_();
  const recent = card.sections.find((s) => s.header === 'Recent jobs');
  const btns = recent.widgets.filter((w) => w.type === 'TextButton');
  const labels = btns.map((b) => b.text);

  assert.ok(labels.includes('Open Finished.pdf'));
  assert.equal(labels.includes('Retry Finished.pdf'), false, 'non-latest error must not render Retry');
  assert.equal(labels.includes('Retry FlatOk.pdf'), true, 'active flatten does not block replace recovery');
  assert.equal(labels.includes('Flatten and re-OCR FlatBlock.pdf'), false, 'active flatten blocks duplicate flatten recovery');
  assert.equal(labels.includes('Flatten and re-OCR RepBlock.pdf'), false, 'active replace blocks flatten recovery');
});

test('onOcrRecover blocks duplicate submissions while conflicting job is active and allows non-conflicting replace during flatten', () => {
  const now = Date.now();
  const makeHarnessForActive = (activeAction) => createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([
        { jobId: 'j-err', fileId: 'f-1', title: 'A <B>.pdf', action: activeAction, status: 'error', error: 'ocr_timeout', startedAt: now - 60000 },
        { jobId: 'j-act', fileId: 'f-1', title: 'A <B>.pdf', action: activeAction, startedAt: now - 10000 },
      ]),
    },
    onFetch(url, params) {
      if (params && params.method === 'post' && url.endsWith('/jobs/status')) {
        return {
          getResponseCode: () => 200,
          getContentText: () => JSON.stringify({
            jobs: { 'j-act': { status: 'running', stage: 'ocr', pages_done: 2, pages_total: 5 } },
          }),
        };
      }
      if (params && params.method === 'post' && url.endsWith('/jobs')) {
        return {
          getResponseCode: () => 202,
          getContentText: () => JSON.stringify({ jobId: 'j-new' }),
        };
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  // Active replace blocks replace, revert, and flatten
  for (const targetAction of ['replace', 'revert', 'flatten']) {
    const h = makeHarnessForActive('replace');
    const res = h.ctx.onOcrRecover({ parameters: { fileId: 'f-1', title: 'A <B>.pdf', action: targetAction, origAction: 'replace' } });
    assert.equal(h.fetchCalls.filter((c) => c.url.endsWith('/jobs')).length, 0, `active replace must block ${targetAction}`);
    assert.equal(h.fetchCalls.filter((c) => c.url.endsWith('/jobs/status')).length, 1, 'should sync active jobs once without duplicate status poll');
    assert.equal(res.navigation.op, 'updateCard');
    assert.match(res.notification.text, /OCR is already running for A <B>\.pdf/i);
    const noticeText = res.navigation.card.sections[0].widgets[0].text;
    assert.match(noticeText, /OCR is already running for A &lt;B&gt;\.pdf/);
    assert.doesNotMatch(noticeText, /<font/i);
  }

  // Active revert blocks replace, revert, and flatten
  for (const targetAction of ['replace', 'revert', 'flatten']) {
    const h = makeHarnessForActive('revert');
    const res = h.ctx.onOcrRecover({ parameters: { fileId: 'f-1', title: 'A <B>.pdf', action: targetAction, origAction: 'revert' } });
    assert.equal(h.fetchCalls.filter((c) => c.url.endsWith('/jobs')).length, 0, `active revert must block ${targetAction}`);
    assert.match(res.notification.text, /Revert is already running/i);
  }

  // Active flatten blocks duplicate flatten, but allows replace
  const hFlatBlock = makeHarnessForActive('flatten');
  const resFlatBlock = hFlatBlock.ctx.onOcrRecover({ parameters: { fileId: 'f-1', title: 'A <B>.pdf', action: 'flatten', origAction: 'flatten' } });
  assert.equal(hFlatBlock.fetchCalls.filter((c) => c.url.endsWith('/jobs')).length, 0, 'active flatten must block duplicate flatten');
  assert.match(resFlatBlock.notification.text, /Searchable copy is already running/i);

  const hFlatAllow = makeHarnessForActive('flatten');
  const resFlatAllow = hFlatAllow.ctx.onOcrRecover({ parameters: { fileId: 'f-1', title: 'A <B>.pdf', action: 'replace', origAction: 'replace' } });
  assert.equal(hFlatAllow.fetchCalls.filter((c) => c.url.endsWith('/jobs')).length, 1, 'active flatten must allow replace');
  assert.equal(resFlatAllow.navigation.op, 'updateCard');
});

test('onOcrRecover succeeds after prior active job finishes, fails, or expires during syncActiveJobs_', () => {
  const now = Date.now();
  const terminalPayloads = [
    { label: 'done', state: { status: 'done', pages: 2, run_s: 5, result_id: 'res-1' } },
    { label: 'error', state: { status: 'error', error: 'drive_error' } },
    { label: 'expired', state: { status: 'expired' } },
  ];

  for (const tc of terminalPayloads) {
    let statusCalls = 0;
    const h = createHarness({
      initialProps: {
        OCR_JOBS: JSON.stringify([
          { jobId: 'j-prev-act', fileId: 'f-1', title: 'Scan.pdf', action: 'replace', startedAt: now - 20000 },
        ]),
      },
      onFetch(url, params) {
        if (params && params.method === 'post' && url.endsWith('/jobs/status')) {
          statusCalls++;
          const ids = JSON.parse(params.payload).jobIds;
          const jobs = {};
          ids.forEach((id) => {
            jobs[id] = id === 'j-prev-act' ? tc.state : { status: 'queued', action: 'replace', queue_pos: 1 };
          });
          return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ jobs }) };
        }
        if (params && params.method === 'post' && url.endsWith('/jobs')) {
          return { getResponseCode: () => 202, getContentText: () => JSON.stringify({ jobId: 'j-after-' + tc.label }) };
        }
        throw new Error('Unexpected URL: ' + url);
      },
    });

    const res = h.ctx.onOcrRecover({ parameters: { fileId: 'f-1', title: 'Scan.pdf', action: 'replace', origAction: 'replace' } });
    assert.ok(statusCalls >= 1, `${tc.label}: expected syncActiveJobs_ to poll /jobs/status`);
    const postJobs = h.fetchCalls.filter((c) => c.url.endsWith('/jobs'));
    assert.equal(postJobs.length, 1, `${tc.label}: expected startJob_ to run after sync`);
    assert.equal(res.navigation.op, 'updateCard');
    assert.match(res.notification.text, /OCR started: Scan\.pdf/);
  }
});

test('no_parents error renders Start OCR recovery button and submits replace action when clicked', () => {
  const now = Date.now();
  const h = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([
        {
          jobId: 'j-np-no-id',
          title: 'OrphanNoId.pdf',
          action: 'flatten',
          status: 'error',
          error: 'no_parents',
          startedAt: now - 30000,
          finishedAt: now - 20000,
        },
        {
          jobId: 'j-np-1',
          fileId: 'f-np-1',
          title: 'SharedFile.pdf',
          action: 'flatten',
          status: 'error',
          error: 'no_parents',
          startedAt: now - 15000,
          finishedAt: now - 10000,
        },
      ]),
    },
    onFetch(url, params) {
      if (params && params.method === 'post' && url.endsWith('/jobs')) {
        return { getResponseCode: () => 202, getContentText: () => JSON.stringify({ jobId: 'j-np-replace' }) };
      }
      if (params && params.method === 'post' && url.endsWith('/jobs/status')) {
        return {
          getResponseCode: () => 200,
          getContentText: () => JSON.stringify({ jobs: { 'j-np-replace': { status: 'queued', action: 'replace' } } }),
        };
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  const card = h.ctx.buildStatusCard_();
  const recent = card.sections.find((s) => s.header === 'Recent jobs');
  const btns = recent.widgets.filter((w) => w.type === 'TextButton');
  assert.equal(btns.length, 1, 'only no_parents entry with fileId renders a recovery button');
  assert.equal(btns[0].text, 'Start OCR SharedFile.pdf');
  assert.equal(btns[0].style, 'FILLED');
  assert.equal(btns[0].action.functionName, 'onOcrRecover');
  assert.deepEqual(Object.assign({}, btns[0].action.parameters), {
    fileId: 'f-np-1',
    title: 'SharedFile.pdf',
    action: 'replace',
    origAction: 'flatten',
  });

  // Clicking Start OCR submits a replace job and supersedes the no_parents failure
  const res = h.ctx.onOcrRecover({ parameters: btns[0].action.parameters });
  assert.equal(res.navigation.op, 'updateCard');
  const postJobs = h.fetchCalls.filter((c) => c.url.endsWith('/jobs'));
  assert.equal(postJobs.length, 1);
  const sent = JSON.parse(postJobs[0].params.payload);
  assert.equal(sent.fileId, 'f-np-1');
  assert.equal(sent.action, 'replace');

  const updatedRecent = res.navigation.card.sections.find((s) => s.header === 'Recent jobs');
  const updatedBtns = updatedRecent.widgets.filter((w) => w.type === 'TextButton');
  assert.equal(updatedBtns.length, 0, 'superseded no_parents entry hides Start OCR button');
});

test('onOcrRecover grant and reauthorize flows remain unaffected when no job is running', () => {
  const h = createHarness();
  const reauthRes = h.ctx.onOcrRecover({ parameters: { fileId: 'f-auth', title: 'Auth.pdf', action: 'reauthorize', origAction: 'replace' } });
  assert.equal(reauthRes.navigation.op, 'pushCard');
  assert.equal(h.fetchCalls.length, 0);

  const grantRes = h.ctx.onOcrRecover({ parameters: { fileId: 'f-grant', title: 'Grant.pdf', action: 'grant', origAction: 'replace' } });
  assert.deepEqual(grantRes.requestedFileScopes, ['f-grant']);
  assert.equal(h.fetchCalls.length, 0);
});


test('Revertible-only PDF places Revert OCR directly under summary and puts OCR languages + Flatten inside collapsed Advanced options', () => {
  const h = createHarness({
    initialProps: { OCR_LANG: 'por+eng' },
    driveFiles: {
      f_rev: { md5Checksum: 'm1', appProperties: { ocrPrevRev: 'r1', ocrMd5: 'm1' } },
    },
  });
  const sel = [pdfItem('f_rev', 'Already_OCR.pdf', true)];
  const card = h.ctx.onDriveItemsSelected({ drive: { selectedItems: sel } });

  assert.equal(card.sections.length, 3);
  assert.equal(card.sections[0].header, 'Selected files (1)');
  assert.equal(card.sections[0].widgets[0].text, '1 revertible.');

  // Section 1: Primary Actions directly below summary (no OCR languages section above Revert OCR)
  const actions = card.sections[1];
  assert.equal(actions.widgets.find((w) => w.type === 'SelectionInput'), undefined);
  const revertBtn = actions.widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrRevert');
  assert.ok(revertBtn, 'expected Revert OCR button in Primary Actions');
  assert.equal(revertBtn.text, 'Revert OCR (1)');
  assert.equal(revertBtn.style, 'TEXT');

  // Section 2: Collapsed Advanced options containing OCR languages above Flatten and re-OCR
  const advanced = card.sections[2];
  assert.equal(advanced.header, 'Advanced options');
  assert.equal(advanced.collapsible, true);
  assert.equal(advanced.numUncollapsibleWidgets, 0);
  const langIdx = advanced.widgets.findIndex((w) => w.type === 'SelectionInput' && w.fieldName === 'ocr_lang');
  const flattenIdx = advanced.widgets.findIndex((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrFlatten');
  assert.ok(langIdx >= 0, 'expected ocr_lang checkbox group inside Advanced options');
  assert.ok(flattenIdx > langIdx, 'expected Flatten button below OCR languages inside Advanced options');
  assert.equal(advanced.widgets[langIdx].action.functionName, 'onOcrLangChange');
  assert.equal(advanced.widgets[flattenIdx].text, 'Create searchable copy (1)');
  assert.equal(advanced.widgets[flattenIdx].style, 'TEXT');

  // Changing OCR languages from Advanced options saves PROP_LANG and applies to onOcrFlatten
  const changeRes = h.ctx.onOcrLangChange({
    drive: { selectedItems: sel },
    commonEventObject: { formInputs: { ocr_lang: { stringInputs: { value: ['ara', 'eng'] } } } },
  });
  assert.equal(h.propsStore.OCR_LANG, 'ara+eng');
  assert.equal(changeRes.notification.text, 'OCR languages saved: Arabic, English.');

  h.fetchCalls.length = 0;
  const flatRes = h.ctx.onOcrFlatten({
    drive: { selectedItems: sel },
    commonEventObject: { formInputs: { ocr_lang: { stringInputs: { value: ['ara', 'eng'] } } } },
  });
  assert.equal(flatRes.notification.text, 'Started searchable copy for 1 PDF.');
  const batchCall = h.fetchCalls.find((c) => c.url.endsWith('/jobs/batch'));
  assert.ok(batchCall, 'expected /jobs/batch request for flatten');
  const payload = JSON.parse(batchCall.params.payload);
  assert.equal(payload.items[0].action, 'flatten');
  assert.equal(payload.items[0].lang, 'ara+eng');
});

test('Single PDF failing with already_searchable or overlay_unavailable promotes FILLED Flatten and demotes Start OCR to Advanced options', () => {
  for (const errCode of ['already_searchable', 'overlay_unavailable']) {
    const h = createHarness({
      initialProps: {
        OCR_JOBS: JSON.stringify([
          {
            jobId: 'j_fail_' + errCode,
            fileId: 'f1',
            title: 'Searchable.pdf',
            action: 'replace',
            status: 'error',
            error: errCode,
          },
        ]),
      },
    });
    const sel = [pdfItem('f1', 'Searchable.pdf', true)];
    const card = h.ctx.onDriveItemsSelected({ drive: { selectedItems: sel } });

    assert.equal(card.sections.length, 4, `expected 4 sections for ${errCode}`);

    // Section 0: Summary prints needs a searchable copy, never 1 PDF ready.
    const summary = card.sections[0];
    assert.equal(summary.widgets[0].text, '1 needs a searchable copy.');
    assert.doesNotMatch(summary.widgets[0].text, /ready/i);

    // Section 1: OCR languages above Primary Actions
    const langSection = card.sections[1];
    assert.ok(langSection.widgets.some((w) => w.type === 'SelectionInput' && w.fieldName === 'ocr_lang'));

    // Section 2: Primary Actions promotes Create searchable copy as FILLED, omits Start OCR
    const actions = card.sections[2];
    const flattenBtn = actions.widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrFlatten');
    assert.ok(flattenBtn, `expected promoted Flatten button for ${errCode}`);
    assert.equal(flattenBtn.text, 'Create searchable copy (1)');
    assert.equal(flattenBtn.style, 'FILLED');
    assert.equal(
      actions.widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrStart'),
      undefined,
      'Start OCR should be demoted out of Primary Actions when no fresh PDFs exist'
    );

    // Section 3: Collapsed Advanced options contains demoted TEXT Start OCR (1) and no duplicate language selector
    const advanced = card.sections[3];
    assert.equal(advanced.header, 'Advanced options');
    assert.equal(advanced.collapsible, true);
    assert.equal(advanced.numUncollapsibleWidgets, 0);
    assert.equal(advanced.widgets.find((w) => w.type === 'SelectionInput'), undefined, 'must not duplicate ocr_lang widget');
    const startBtn = advanced.widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrStart');
    assert.ok(startBtn, `expected demoted Start OCR button in Advanced options for ${errCode}`);
    assert.equal(startBtn.text, 'Start OCR (1)');
    assert.equal(startBtn.style, 'TEXT');

    // Demoted Start OCR still executes cleanly via runAction_ (e.g. after external edit)
    const retryRes = h.ctx.onOcrStart({ drive: { selectedItems: sel } });
    assert.equal(retryRes.notification.text, 'Started OCR for 1 PDF.');
  }
});

test('Mixed fresh PDF and already_searchable PDF surfaces both Start OCR and Flatten in Primary Actions with OCR languages above', () => {
  const h = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([
        {
          jobId: 'j_search',
          fileId: 'f_search',
          title: 'HasText.pdf',
          action: 'replace',
          status: 'error',
          error: 'already_searchable',
        },
      ]),
    },
  });
  const sel = [
    pdfItem('f_fresh', 'Fresh.pdf', true),
    pdfItem('f_search', 'HasText.pdf', true),
  ];
  const card = h.ctx.onDriveItemsSelected({ drive: { selectedItems: sel } });

  // 3 sections: Summary, OCR Languages, Primary Actions (no Advanced options needed)
  assert.equal(card.sections.length, 3);
  assert.equal(card.sections[0].widgets[0].text, '1 PDF ready, 1 needs a searchable copy.');
  assert.ok(card.sections[1].widgets.some((w) => w.type === 'SelectionInput' && w.fieldName === 'ocr_lang'));

  const actions = card.sections[2];
  const startBtn = actions.widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrStart');
  const flattenBtn = actions.widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrFlatten');
  assert.ok(startBtn && flattenBtn, 'expected both Start OCR and Flatten in Primary Actions');
  assert.equal(startBtn.text, 'Start OCR (2)');
  assert.equal(startBtn.style, 'FILLED');
  assert.equal(flattenBtn.text, 'Create searchable copy (2)');
  assert.equal(flattenBtn.style, 'TEXT');
  assert.equal(card.sections.find((s) => s.header === 'Advanced options'), undefined);
});

test('Mixed revertible PDF and overlay_unavailable PDF promotes FILLED Flatten alongside Revert OCR and demotes Start OCR', () => {
  const h = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([
        {
          jobId: 'j_ov',
          fileId: 'f_ov',
          title: 'LockedOverlay.pdf',
          action: 'replace',
          status: 'error',
          error: 'overlay_unavailable',
        },
      ]),
    },
    driveFiles: {
      f_rev: { md5Checksum: 'm1', appProperties: { ocrPrevRev: 'r1', ocrMd5: 'm1' } },
    },
  });
  const sel = [
    pdfItem('f_rev', 'Done.pdf', true),
    pdfItem('f_ov', 'LockedOverlay.pdf', true),
  ];
  const card = h.ctx.onDriveItemsSelected({ drive: { selectedItems: sel } });

  assert.equal(card.sections.length, 4);
  assert.equal(card.sections[0].widgets[0].text, '1 needs a searchable copy, 1 revertible.');
  assert.ok(card.sections[1].widgets.some((w) => w.type === 'SelectionInput' && w.fieldName === 'ocr_lang'));

  const actions = card.sections[2];
  const flattenBtn = actions.widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrFlatten');
  const revertBtn = actions.widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrRevert');
  assert.equal(flattenBtn.text, 'Create searchable copy (2)');
  assert.equal(flattenBtn.style, 'FILLED');
  assert.equal(revertBtn.text, 'Revert OCR (1)');
  assert.equal(revertBtn.style, 'TEXT');

  const advanced = card.sections[3];
  assert.equal(advanced.header, 'Advanced options');
  assert.equal(advanced.widgets.find((w) => w.type === 'SelectionInput'), undefined);
  const startBtn = advanced.widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrStart');
  assert.equal(startBtn.text, 'Start OCR (1)');
  assert.equal(startBtn.style, 'TEXT');
});

test('Non-replace failed jobs and isFlattenRecoverableError_ do not misclassify non-recoverable errors', () => {
  const h = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([
        {
          jobId: 'j_flat_err',
          fileId: 'f1',
          title: 'FlatFail.pdf',
          action: 'flatten',
          status: 'error',
          error: 'overlay_unavailable',
        },
      ]),
    },
  });
  assert.equal(h.ctx.isFlattenRecoverableError_('already_searchable'), true);
  assert.equal(h.ctx.isFlattenRecoverableError_('overlay_unavailable'), true);
  assert.equal(h.ctx.isFlattenRecoverableError_('invalid_pdf'), false);

  const card = h.ctx.onDriveItemsSelected({
    drive: { selectedItems: [pdfItem('f1', 'FlatFail.pdf', true)] },
  });
  assert.equal(card.sections[0].widgets[0].text, '1 PDF ready.');
  const startBtn = card.sections[2].widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrStart');
  assert.equal(startBtn.style, 'FILLED');
  const advanced = card.sections[3];
  assert.equal(advanced.header, 'Advanced options');
  assert.ok(advanced.widgets.some((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrFlatten'));
});

test('Homepage defaults to English with UI language selector and falls back to English for unknown locales', () => {
  const h = createHarness();
  assert.equal(h.ctx.getUiLang_(), 'en');
  const card = h.ctx.buildHomepageCard_();
  assert.equal(card.header.title, 'OCR for Drive');
  assert.match(card.header.subtitle, /^Version /);
  assert.equal(card.fixedFooter.primaryButton.text, 'View OCR status');

  const uiInput = card.sections.flatMap((s) => s.widgets).find((w) => w.type === 'SelectionInput' && w.fieldName === 'ui_lang');
  assert.ok(uiInput, 'expected ui_lang SelectionInput on homepage');
  assert.equal(uiInput.inputType, 'DROPDOWN');
  assert.equal(uiInput.title, 'Interface language');
  assert.equal(uiInput.action.functionName, 'onUiLangChange');
  assert.deepEqual(
    uiInput.items.map((it) => ({ value: it.value, selected: it.selected })),
    [
      { value: 'en', selected: true },
      { value: 'pt-BR', selected: false },
    ],
  );

  // Unknown stored locale falls back cleanly to English
  const hUnknown = createHarness({ initialProps: { OCR_UI_LANG: 'fr-FR' } });
  assert.equal(hUnknown.ctx.getUiLang_(), 'en');
  assert.equal(hUnknown.ctx.buildHomepageCard_().header.title, 'OCR for Drive');
});

test('Switching UI language to pt-BR persists in UserProperties and re-renders homepage, Drive, status, and reauth cards', () => {
  const now = 1700000000000;
  const h = createHarness({
    nowMs: now,
    initialProps: {
      OCR_JOBS: JSON.stringify([
        {
          jobId: 'j-done',
          fileId: 'f-done',
          title: 'Contrato.pdf',
          action: 'replace',
          status: 'done',
          pages: 4,
          run_s: 75,
          rotated: 90,
          split: 2,
          upgraded: 1,
          result_id: 'f-done',
          finishedAt: now - 120000,
        },
        {
          jobId: 'j-err',
          fileId: 'f-err',
          title: 'Protegido.pdf',
          action: 'replace',
          status: 'error',
          error: 'already_searchable',
          finishedAt: now - 60000,
        },
      ]),
    },
  });

  // Switch to pt-BR via homepage selector
  const switchRes = h.ctx.onUiLangChange({
    commonEventObject: { formInputs: { ui_lang: { stringInputs: { value: ['pt-BR'] } } } },
  });
  assert.equal(h.propsStore.OCR_UI_LANG, 'pt-BR');
  assert.equal(h.ctx.getUiLang_(), 'pt-BR');
  assert.equal(switchRes.navigation.op, 'updateCard');
  assert.match(switchRes.notification.text, /Idioma da interface salvo: Português \(Brasil\)\./);

  const homePt = switchRes.navigation.card;
  assert.equal(homePt.header.title, 'OCR para Drive');
  assert.match(homePt.header.subtitle, /^Versão /);
  assert.equal(homePt.fixedFooter.primaryButton.text, 'Ver status do OCR');
  const uiInputPt = homePt.sections.flatMap((s) => s.widgets).find((w) => w.type === 'SelectionInput' && w.fieldName === 'ui_lang');
  assert.equal(uiInputPt.title, 'Idioma da interface');
  assert.deepEqual(
    uiInputPt.items.map((it) => ({ value: it.value, selected: it.selected })),
    [
      { value: 'en', selected: false },
      { value: 'pt-BR', selected: true },
    ],
  );

  // Persisted across reloads: Drive card renders in Portuguese
  const drivePt = h.ctx.onDriveItemsSelected({
    drive: { selectedItems: [pdfItem('f-new', 'Relatorio.pdf', true)] },
  });
  assert.equal(drivePt.header.title, 'OCR para Drive');
  assert.equal(drivePt.sections[0].header, 'Arquivos selecionados (1)');
  assert.equal(drivePt.sections[0].widgets[0].text, '1 PDF pronto.');
  const startBtnPt = drivePt.sections[2].widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrStart');
  assert.equal(startBtnPt.text, 'Iniciar OCR (1)');
  assert.equal(drivePt.sections[3].header, 'Opções avançadas');

  // Status card renders in Portuguese (done, error, recovery button, footer)
  const statusPt = h.ctx.buildStatusCard_();
  assert.equal(statusPt.header.title, 'Status do OCR');
  const recentPt = statusPt.sections.find((s) => s.header === 'Tarefas recentes');
  assert.ok(recentPt, 'expected Portuguese Recent jobs header');
  const paras = recentPt.widgets.filter((w) => w.type === 'TextParagraph').map((w) => w.text);
  assert.ok(paras.some((t) => /Concluído, arquivo substituído/.test(t) && /4 páginas/.test(t)));
  assert.ok(paras.some((t) => /Falhou: Já pesquisável/.test(t)));
  const recoverBtn = recentPt.widgets.find((w) => w.type === 'TextButton' && w.action && w.action.functionName === 'onOcrRecover');
  assert.ok(recoverBtn && /Criar cópia pesquisável de/.test(recoverBtn.text));
  assert.equal(statusPt.fixedFooter.primaryButton.text, 'Atualizar');
  assert.equal(statusPt.fixedFooter.secondaryButton.text, 'Limpar concluídas');

  // Reauth card renders in Portuguese
  const reauthPt = h.ctx.buildReauthCard_();
  assert.equal(reauthPt.header.title, 'Reautorização necessária');
  const reauthButtonsPt = reauthPt.sections[0].widgets.filter((w) => w.type === 'TextButton');
  assert.equal(reauthButtonsPt.length, 2);
  assert.equal(reauthButtonsPt[0].text, 'Gerenciar permissões do Google');
  assert.equal(reauthButtonsPt[0].style, 'FILLED');
  assert.equal(reauthButtonsPt[0].openLink.url, 'https://myaccount.google.com/permissions');
  assert.equal(reauthButtonsPt[1].text, 'Voltar para o status do OCR');
  assert.equal(reauthButtonsPt[1].style, 'TEXT');
  assert.equal(reauthButtonsPt[1].action.functionName, 'onOcrStatusRefresh');

  // Switching back to English restores English immediately and persists
  const backRes = h.ctx.onUiLangChange({ formInputs: { ui_lang: ['en'] } });
  assert.equal(h.propsStore.OCR_UI_LANG, 'en');
  assert.equal(backRes.navigation.card.header.title, 'OCR for Drive');
  assert.match(backRes.notification.text, /Interface language saved: English\./);
});

test('classifySubmissionHttpError_ branches on error_code without English text in en and pt-BR, with legacy fallback', () => {
  // Structured error_code with non-English error text in pt-BR mode
  const hPt = createHarness({ initialProps: { OCR_UI_LANG: 'pt-BR' } });
  hPt.scriptCache.set('OCR_SERVER_HEALTH', JSON.stringify({ languages: ['por', 'eng'], maxActiveJobs: 2 }));

  const stale = hPt.ctx.classifySubmissionHttpError_(400, {
    error_code: 'unsupported_language',
    error: 'idioma indisponivel',
  });
  assert.equal(stale.kind, 'stale_language');
  assert.equal(stale.isStaleLanguage, true);
  assert.equal(hPt.scriptCache.has('OCR_SERVER_HEALTH'), false);
  assert.match(stale.message, /idioma de OCR selecionado/i);

  const unauth = hPt.ctx.classifySubmissionHttpError_(401, { error_code: 'unauthorized', error: 'sem autorizacao' });
  assert.equal(unauth.kind, 'auth');
  assert.equal(unauth.isAuthError, true);
  assert.match(unauth.message, /Autorização expirada/);

  const activeLim = hPt.ctx.classifySubmissionHttpError_(429, {
    error_code: 'active_limit',
    error: 'limite ativo',
    error_details: { active: 2, max_active: 2 },
  });
  assert.equal(activeLim.kind, 'active_limit');
  assert.equal(activeLim.isActiveLimit, true);
  assert.match(activeLim.message, /Limite de tarefas ativas atingido \(2 de 2/);

  const rateLim = hPt.ctx.classifySubmissionHttpError_(429, { error_code: 'rate_limited', error: 'muitas requisicoes' });
  assert.equal(rateLim.kind, 'quota');
  assert.match(rateLim.message, /Muitas solicitações/);

  const qFull = hPt.ctx.classifySubmissionHttpError_(503, { error_code: 'queue_full', error: 'fila cheia' });
  assert.equal(qFull.kind, 'unavailable');
  assert.match(qFull.message, /fila do servidor está cheia/i);

  // Legacy rollout fallback (no error_code, English error string) still works in en mode
  const hEn = createHarness();
  const legacyStale = hEn.ctx.classifySubmissionHttpError_(400, { error: 'unsupported language' });
  assert.equal(legacyStale.kind, 'stale_language');
  assert.equal(legacyStale.isStaleLanguage, true);
  assert.match(legacyStale.message, /Selected OCR language is no longer available/);
});

test('Flatten submissions forward uiLang (en by default, pt-BR when selected) on /jobs, /jobs/batch, and 404 fallback', () => {
  // Default en on /jobs and /jobs/batch
  const hEn = createHarness();
  hEn.ctx.startJob_(pdfItem('f1', 'Scan.pdf', true), 'flatten', 'por+eng');
  const singleEnPayload = JSON.parse(hEn.fetchCalls[0].params.payload);
  assert.equal(singleEnPayload.uiLang, 'en');

  hEn.ctx.startJob_(pdfItem('f2', 'Scan2.pdf', true), 'replace', 'por+eng');
  const replacePayload = JSON.parse(hEn.fetchCalls[1].params.payload);
  assert.equal(replacePayload.uiLang, undefined);

  // pt-BR on /jobs/batch
  const hPt = createHarness({ initialProps: { OCR_UI_LANG: 'pt-BR' } });
  hPt.ctx.startJobsBatch_([pdfItem('f3', 'Rel.pdf', true)], 'flatten', 'por+eng');
  const batchPtPayload = JSON.parse(hPt.fetchCalls[0].params.payload);
  assert.equal(batchPtPayload.items[0].uiLang, 'pt-BR');

  // pt-BR on 404 fallback to serial /jobs
  const hFallback = createHarness({
    initialProps: { OCR_UI_LANG: 'pt-BR' },
    onFetch(url, params) {
      if (url.endsWith('/jobs/batch')) return [404, { error: 'not found' }];
      return [202, { jobId: 'job-fb-1', fileId: JSON.parse(params.payload).fileId }];
    },
  });
  hFallback.ctx.startJobsBatch_([pdfItem('f4', 'Rel2.pdf', true)], 'flatten', 'por+eng');
  const fallbackJobCall = hFallback.fetchCalls.find((c) => c.url.endsWith('/jobs'));
  assert.equal(JSON.parse(fallbackJobCall.params.payload).uiLang, 'pt-BR');
});

test('I18N catalog maintains strict key and placeholder parity between en and pt-BR', () => {
  const h = createHarness();
  const en = h.ctx.I18N.en;
  const pt = h.ctx.I18N['pt-BR'];

  function extractPlaceholders(str) {
    return Array.from(String(str).matchAll(/\{([a-zA-Z0-9_]+)\}/g)).map((m) => m[1]).sort();
  }

  function assertParity(objA, objB, prefix) {
    const keysA = Object.keys(objA).sort();
    const keysB = Object.keys(objB).sort();
    assert.deepEqual(keysB, keysA, `Key mismatch at ${prefix || 'root'}`);
    for (const key of keysA) {
      const fullKey = prefix ? `${prefix}.${key}` : key;
      const valA = objA[key];
      const valB = objB[key];
      assert.equal(typeof valB, typeof valA, `Type mismatch at ${fullKey}`);
      if (valA && typeof valA === 'object') {
        assertParity(valA, valB, fullKey);
      } else {
        assert.ok(String(valA).trim().length > 0, `Empty en value at ${fullKey}`);
        assert.ok(String(valB).trim().length > 0, `Empty pt-BR value at ${fullKey}`);
        assert.deepEqual(
          extractPlaceholders(valB),
          extractPlaceholders(valA),
          `Placeholder mismatch at ${fullKey}`,
        );
      }
    }
  }

  assertParity(en, pt, '');
});

test('normalizeUiLang_ normalizes pt, pt-br, and pt_BR variants and falls back cleanly', () => {
  const h = createHarness();
  for (const variant of ['pt', 'PT', '  pt  ', 'pt-br', 'PT-BR', 'pt-BR', 'pt_BR', 'pt_br', ' pt_BR ']) {
    assert.equal(h.ctx.normalizeUiLang_(variant), 'pt-BR', `expected ${JSON.stringify(variant)} -> pt-BR`);
  }
  for (const fallback of ['en', 'en-US', 'fr', 'pt-PT', '', '   ', null, undefined, 123, {}]) {
    assert.equal(h.ctx.normalizeUiLang_(fallback), 'en', `expected ${JSON.stringify(fallback)} -> en`);
  }

  // Persisted variant values in UserProperties resolve to pt-BR
  for (const stored of ['pt', 'pt-br', 'pt_BR']) {
    const hv = createHarness({ initialProps: { OCR_UI_LANG: stored } });
    assert.equal(hv.ctx.getUiLang_(), 'pt-BR');
  }
  assert.equal(h.ctx.setUiLang_('pt_BR'), 'pt-BR');
  assert.equal(h.propsStore.OCR_UI_LANG, 'pt-BR');
});

test('formatJobError_ formats numeric details with Intl.NumberFormat and falls back cleanly', () => {
  const hEn = createHarness({ initialProps: { OCR_UI_LANG: 'en' } });
  const enPages = hEn.ctx.formatJobError_('too_many_pages', { pages: 1200, max_pages: 500 });
  assert.equal(enPages.detail, '1,200 pages exceeds the 500-page limit. Split the PDF and try again.');
  const enLarge = hEn.ctx.formatJobError_('too_large', { size_mb: 12.5, max_mb: 25 });
  assert.equal(enLarge.detail, '12.5 MB exceeds the 25 MB limit. Compress or split the PDF and try again.');
  const enPage = hEn.ctx.formatJobError_('page_too_large', { page: 1234 });
  assert.equal(enPage.detail, 'Page 1,234 exceeds the maximum allowed dimensions. Resize or split the PDF and try again.');

  const hPt = createHarness({ initialProps: { OCR_UI_LANG: 'pt_BR' } });
  const ptPages = hPt.ctx.formatJobError_('too_many_pages', { pages: 1200, max_pages: 500 });
  assert.equal(ptPages.detail, '1.200 p\u00e1ginas excedem o limite de 500 p\u00e1ginas. Divida o PDF e tente novamente.');
  const ptLarge = hPt.ctx.formatJobError_('too_large', { size_mb: 12.5, max_mb: 25 });
  assert.equal(ptLarge.detail, '12,5 MB excedem o limite de 25 MB. Comprima ou divida o PDF e tente novamente.');
  const ptPage = hPt.ctx.formatJobError_('page_too_large', { page: 1234 });
  assert.equal(ptPage.detail, 'A p\u00e1gina 1.234 excede as dimens\u00f5es m\u00e1ximas permitidas. Redimensione ou divida o PDF e tente novamente.');

  // Non-numeric / non-finite details bypass Intl.NumberFormat cleanly
  assert.equal(hPt.ctx.formatNumber_(NaN), 'NaN');
  assert.equal(hPt.ctx.formatNumber_(Infinity), 'Infinity');
  assert.equal(hPt.ctx.formatNumber_('abc'), 'abc');

  // Missing Intl.NumberFormat falls back to String(value)
  const hNoIntl = createHarness({ initialProps: { OCR_UI_LANG: 'pt-BR' }, Intl: undefined });
  const fbLarge = hNoIntl.ctx.formatJobError_('too_large', { size_mb: 12.5, max_mb: 25 });
  assert.equal(fbLarge.detail, '12.5 MB excedem o limite de 25 MB. Comprima ou divida o PDF e tente novamente.');
});

test('formatBatchSummary_ and Drive selection summary use singular and plural pt-BR forms without parentheticals', () => {
  const hPt = createHarness({ initialProps: { OCR_UI_LANG: 'pt-BR' } });
  assert.equal(hPt.ctx.formatBatchSummary_('replace', { skipped: 1 }), '1 ignorado.');
  assert.equal(hPt.ctx.formatBatchSummary_('replace', { skipped: 3 }), '3 ignorados.');

  const hEn = createHarness({ initialProps: { OCR_UI_LANG: 'en' } });
  assert.equal(hEn.ctx.formatBatchSummary_('replace', { skipped: 1 }), '1 skipped.');
  assert.equal(hEn.ctx.formatBatchSummary_('replace', { skipped: 3 }), '3 skipped.');

  // Singular Drive selection summary: 1 revertible, 1 started (active), 1 skipped (non-PDF)
  const hSingular = createHarness({
    initialProps: {
      OCR_UI_LANG: 'pt-BR',
      OCR_JOBS: JSON.stringify([
        { jobId: 'j-act-1', fileId: 'f-act-1', title: 'Ativo1.pdf', action: 'replace', status: 'queued' },
      ]),
    },
    driveFiles: {
      'f-rev-1': { id: 'f-rev-1', name: 'Rev1.pdf', mimeType: 'application/pdf', md5Checksum: 'm1', appProperties: { ocrPrevRev: 'r1', ocrMd5: 'm1' } },
      'f-act-1': { id: 'f-act-1', name: 'Ativo1.pdf', mimeType: 'application/pdf' },
    },
    onFetch(url) {
      if (url.includes('/jobs/batch-status')) {
        return [200, { jobs: { 'j-act-1': { jobId: 'j-act-1', status: 'processing', pages_done: 1, pages_total: 2 } } }];
      }
      return [200, { languages: ['por', 'eng'], maxActiveJobs: 2 }];
    },
  });
  const cardSingular = hSingular.ctx.onDriveItemsSelected({
    drive: {
      selectedItems: [
        pdfItem('f-rev-1', 'Rev1.pdf', true),
        pdfItem('f-act-1', 'Ativo1.pdf', true),
        docItem('f-doc-1', 'Nota.docx'),
      ],
    },
  });
  assert.equal(cardSingular.sections[0].widgets[0].text, '1 revers\u00edvel, 1 iniciado, 1 ignorado.');

  // Plural Drive selection summary: 2 revertible, 2 started, 2 skipped
  const hPlural = createHarness({
    initialProps: {
      OCR_UI_LANG: 'pt-BR',
      OCR_JOBS: JSON.stringify([
        { jobId: 'j-act-1', fileId: 'f-act-1', title: 'Ativo1.pdf', action: 'replace', status: 'queued' },
        { jobId: 'j-act-2', fileId: 'f-act-2', title: 'Ativo2.pdf', action: 'replace', status: 'queued' },
      ]),
    },
    driveFiles: {
      'f-rev-1': { id: 'f-rev-1', name: 'Rev1.pdf', mimeType: 'application/pdf', md5Checksum: 'm1', appProperties: { ocrPrevRev: 'r1', ocrMd5: 'm1' } },
      'f-rev-2': { id: 'f-rev-2', name: 'Rev2.pdf', mimeType: 'application/pdf', md5Checksum: 'm2', appProperties: { ocrPrevRev: 'r2', ocrMd5: 'm2' } },
      'f-act-1': { id: 'f-act-1', name: 'Ativo1.pdf', mimeType: 'application/pdf' },
      'f-act-2': { id: 'f-act-2', name: 'Ativo2.pdf', mimeType: 'application/pdf' },
    },
    onFetch(url) {
      if (url.includes('/jobs/batch-status')) {
        return [200, {
          jobs: {
            'j-act-1': { jobId: 'j-act-1', status: 'processing', pages_done: 1, pages_total: 2 },
            'j-act-2': { jobId: 'j-act-2', status: 'processing', pages_done: 1, pages_total: 2 },
          },
        }];
      }
      return [200, { languages: ['por', 'eng'], maxActiveJobs: 2 }];
    },
  });
  const cardPlural = hPlural.ctx.onDriveItemsSelected({
    drive: {
      selectedItems: [
        pdfItem('f-rev-1', 'Rev1.pdf', true),
        pdfItem('f-rev-2', 'Rev2.pdf', true),
        pdfItem('f-act-1', 'Ativo1.pdf', true),
        pdfItem('f-act-2', 'Ativo2.pdf', true),
        docItem('f-doc-1', 'Nota1.docx'),
        docItem('f-doc-2', 'Nota2.docx'),
      ],
    },
  });
  assert.equal(cardPlural.sections[0].widgets[0].text, '2 revers\u00edveis, 2 iniciados, 2 ignorados.');
});

test('queued job records truncate titles to MAX_TITLE_LEN and preserve timestamp semantics across startJob_, batch, and 404 fallback', () => {
  const longTitle = 'A'.repeat(150) + '.pdf';
  const expectedTitle = longTitle.slice(0, 120);

  // 1. startJob_ uses Date.now() and truncates title
  let clockSingle = 1_700_000_001_000;
  const hSingle = createHarness({
    Date: { now: () => ++clockSingle },
    onFetch(url) {
      if (url.endsWith('/jobs')) return [202, { jobId: 'single_1' }];
      throw new Error('Unexpected URL: ' + url);
    },
  });
  hSingle.ctx.startJob_({ id: 'F_SINGLE', title: longTitle }, 'replace', 'por');
  const singleSaved = JSON.parse(hSingle.propsStore.OCR_JOBS);
  assert.equal(singleSaved.length, 1);
  assert.deepEqual(singleSaved[0], {
    jobId: 'single_1',
    fileId: 'F_SINGLE',
    title: expectedTitle,
    action: 'replace',
    startedAt: 1_700_000_001_001,
  });

  // 2. /jobs/batch success path truncates title and shares one `now` timestamp across all accepted items
  let clockBatch = 1_700_000_002_000;
  const hBatch = createHarness({
    Date: { now: () => ++clockBatch },
    onFetch(url, params) {
      if (url.endsWith('/jobs/batch')) {
        const body = JSON.parse(params.payload);
        return [200, {
          results: body.items.map((it, idx) => ({ fileId: it.fileId, http: 202, jobId: `batch_${idx + 1}` })),
          queued: body.items.length,
        }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  const batchOut = hBatch.ctx.startJobsBatch_(
    [
      { id: 'F_B1', title: longTitle },
      { id: 'F_B2', title: '' },
    ],
    'flatten',
    'eng'
  );
  assert.equal(batchOut.started, 2);
  assert.equal(batchOut.newJobs.length, 2);
  assert.deepEqual(Object.assign({}, batchOut.newJobs[0]), {
    jobId: 'batch_1',
    fileId: 'F_B1',
    title: expectedTitle,
    action: 'flatten',
    startedAt: 1_700_000_002_001,
  });
  assert.deepEqual(Object.assign({}, batchOut.newJobs[1]), {
    jobId: 'batch_2',
    fileId: 'F_B2',
    title: '',
    action: 'flatten',
    startedAt: 1_700_000_002_001,
  });

  // 3. 404 serial fallback truncates title and uses per-item Date.now()
  let clockFallback = 1_700_000_003_000;
  let serialIdx = 0;
  const hFallback = createHarness({
    Date: { now: () => ++clockFallback },
    onFetch(url) {
      if (url.endsWith('/jobs/batch')) return [404, { error: 'not found' }];
      if (url.endsWith('/jobs')) {
        serialIdx++;
        return [202, { jobId: `fb_${serialIdx}` }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  const fbOut = hFallback.ctx.startJobsBatch_(
    [
      { id: 'F_FB1', title: longTitle },
      { id: 'F_FB2', title: longTitle },
    ],
    'revert',
    'por'
  );
  assert.equal(fbOut.started, 2);
  assert.equal(fbOut.newJobs.length, 2);
  assert.equal(fbOut.newJobs[0].title, expectedTitle);
  assert.equal(fbOut.newJobs[1].title, expectedTitle);
  // First Date.now() is captured at startJobsBatch_ entry (..3001), then per-item calls get ..3002 and ..3003
  assert.equal(fbOut.newJobs[0].startedAt, 1_700_000_003_002);
  assert.equal(fbOut.newJobs[1].startedAt, 1_700_000_003_003);
});

test('startJobsBatch_ preserves error-flag parity across per-item, 404 fallback, and top-level error branches', () => {
  const cases = [
    {
      name: '401 auth error leaves failed and lastError untouched',
      httpCode: 401,
      body: { error: 'unauthorized' },
      expectFlags: {
        authFailed: true,
        rateLimited: false,
        queueFull: false,
        staleLanguage: false,
        activeLimit: false,
      },
      expectEmptyLastError: true,
      expectFailed: { perItem: 0, fallback: 0, topLevel: 0 },
    },
    {
      name: '429 active_limit sets rateLimited and activeLimit',
      httpCode: 429,
      body: { error: 'active_limit', error_details: { active: 2, max_active: 2 } },
      expectFlags: {
        authFailed: false,
        rateLimited: true,
        queueFull: false,
        staleLanguage: false,
        activeLimit: true,
      },
      expectLastErrorMatch: /Active job limit reached/,
      expectFailed: { perItem: 2, fallback: 2, topLevel: 2 },
    },
    {
      name: '503 queue_full sets queueFull',
      httpCode: 503,
      body: { error: 'queue_full' },
      expectFlags: {
        authFailed: false,
        rateLimited: false,
        queueFull: true,
        staleLanguage: false,
        activeLimit: false,
      },
      expectLastErrorMatch: /server queue is full/i,
      expectFailed: { perItem: 2, fallback: 2, topLevel: 2 },
    },
    {
      name: '400 unsupported language sets staleLanguage',
      httpCode: 400,
      body: { error: 'unsupported language' },
      expectFlags: {
        authFailed: false,
        rateLimited: false,
        queueFull: false,
        staleLanguage: true,
        activeLimit: false,
      },
      expectLastErrorMatch: /language/i,
      expectFailed: { perItem: 2, fallback: 2, topLevel: 2 },
    },
  ];

  const twoItems = [
    { id: 'F1', title: 'One.pdf' },
    { id: 'F2', title: 'Two.pdf' },
  ];

  for (const tc of cases) {
    // 1. Per-item /jobs/batch error branch
    const hPerItem = createHarness({
      onFetch(url, params) {
        if (url.endsWith('/jobs/batch')) {
          const items = JSON.parse(params.payload).items;
          return [200, {
            results: items.map((it) => Object.assign({ fileId: it.fileId, http: tc.httpCode }, tc.body)),
            queued: 0,
          }];
        }
        throw new Error('Unexpected URL: ' + url);
      },
    });
    const outPerItem = hPerItem.ctx.startJobsBatch_(twoItems, 'replace', 'por');

    // 2. 404 serial fallback error branch
    const hFallback = createHarness({
      onFetch(url) {
        if (url.endsWith('/jobs/batch')) return [404, { error: 'not found' }];
        if (url.endsWith('/jobs')) return [tc.httpCode, tc.body];
        throw new Error('Unexpected URL: ' + url);
      },
    });
    const outFallback = hFallback.ctx.startJobsBatch_(twoItems, 'replace', 'por');

    // 3. Top-level /jobs/batch non-200/404 error branch
    const hTopLevel = createHarness({
      onFetch(url) {
        if (url.endsWith('/jobs/batch')) return [tc.httpCode, tc.body];
        throw new Error('Unexpected URL: ' + url);
      },
    });
    const outTopLevel = hTopLevel.ctx.startJobsBatch_(twoItems, 'replace', 'por');

    for (const [branch, out] of [
      ['perItem', outPerItem],
      ['fallback', outFallback],
      ['topLevel', outTopLevel],
    ]) {
      for (const [flag, expected] of Object.entries(tc.expectFlags)) {
        assert.equal(out[flag], expected, `${tc.name} [${branch}] ${flag}`);
      }
      assert.equal(out.failed, tc.expectFailed[branch], `${tc.name} [${branch}] failed`);
      if (tc.expectEmptyLastError) {
        assert.equal(out.lastError, '', `${tc.name} [${branch}] lastError should remain empty`);
      } else {
        assert.match(out.lastError, tc.expectLastErrorMatch, `${tc.name} [${branch}] lastError`);
      }
    }
  }
});


test('Shortcut without permission requests file scope on shortcutId, then resolves and auto-starts target PDF', () => {
  let batchSubmitted = [];
  const h = createHarness({
    onDriveFetch(req) {
      const url = req.url || '';
      if (url.indexOf('/drive/v3/files/shortcut_1?') !== -1) {
        return [200, {
          id: 'shortcut_1',
          name: 'Scan.pdf',
          mimeType: 'application/vnd.google-apps.shortcut',
          shortcutDetails: { targetId: 'real_pdf_1', targetMimeType: 'application/pdf' },
        }];
      }
      if (url.indexOf('/drive/v3/files/real_pdf_1?') !== -1) {
        return [200, {
          id: 'real_pdf_1',
          name: 'Real Scan.pdf',
          mimeType: 'application/pdf',
          md5Checksum: 'abc',
          appProperties: {},
        }];
      }
      throw new Error('Unexpected Drive URL: ' + url);
    },
    onFetch(url, params) {
      if (url.endsWith('/jobs/batch')) {
        const items = JSON.parse(params.payload).items;
        batchSubmitted = items.slice();
        return [200, {
          results: items.map((it) => ({ fileId: it.fileId, http: 202, jobId: 'job_' + it.fileId })),
        }];
      }
      if (url.endsWith('/health')) return [200, { languages: ['por', 'eng'], max_active_jobs: 2 }];
      throw new Error('Unexpected URL: ' + url);
    },
  });

  // Step 1: ungranted shortcut is eligible for Start OCR and requests scope on shortcut_1.
  const ungranted = [{
    id: 'shortcut_1',
    title: 'Scan.pdf',
    mimeType: 'application/vnd.google-apps.shortcut',
    addonHasFileScopePermission: false,
  }];
  const startRes = h.ctx.onOcrStart({ drive: { selectedItems: ungranted } });
  assert.deepEqual(startRes.requestedFileScopes, ['shortcut_1']);

  // Step 2: once granted, onDriveItemsSelected resolves shortcut_1 -> real_pdf_1 and starts OCR on real_pdf_1.
  const granted = [{
    id: 'shortcut_1',
    title: 'Scan.pdf',
    mimeType: 'application/vnd.google-apps.shortcut',
    addonHasFileScopePermission: true,
  }];
  h.ctx.onDriveItemsSelected({ drive: { selectedItems: granted } });
  assert.equal(batchSubmitted.length, 1);
  assert.equal(batchSubmitted[0].fileId, 'real_pdf_1');
  assert.equal(batchSubmitted[0].action, 'replace');
});

test('Shortcut actions resolve target PDF for replace, revert, flatten, inaccessible target, non-PDF, and dedupe', () => {
  let submitted = [];
  const h = createHarness({
    onDriveFetch(req) {
      const url = req.url || '';
      if (url.indexOf('/drive/v3/files/sc_ok?') !== -1) {
        return [200, {
          id: 'sc_ok',
          name: 'OkShortcut.pdf',
          mimeType: 'application/vnd.google-apps.shortcut',
          shortcutDetails: { targetId: 'pdf_ok', targetMimeType: 'application/pdf' },
        }];
      }
      if (url.indexOf('/drive/v3/files/pdf_ok?') !== -1) {
        return [200, {
          id: 'pdf_ok',
          name: 'OkReal.pdf',
          mimeType: 'application/pdf',
          md5Checksum: 'm1',
          appProperties: { ocrPrevRev: 'rev1', ocrMd5: 'm1' },
        }];
      }
      if (url.indexOf('/drive/v3/files/sc_denied?') !== -1) {
        return [200, {
          id: 'sc_denied',
          name: 'Denied.pdf',
          mimeType: 'application/vnd.google-apps.shortcut',
          shortcutDetails: { targetId: 'pdf_denied', targetMimeType: 'application/pdf' },
        }];
      }
      if (url.indexOf('/drive/v3/files/pdf_denied?') !== -1) {
        return [404, {}];
      }
      if (url.indexOf('/drive/v3/files/sc_doc?') !== -1) {
        return [200, {
          id: 'sc_doc',
          name: 'DocShortcut',
          mimeType: 'application/vnd.google-apps.shortcut',
          shortcutDetails: { targetId: 'doc_1', targetMimeType: 'application/vnd.google-apps.document' },
        }];
      }
      throw new Error('Unexpected Drive URL: ' + url);
    },
    onFetch(url, params) {
      if (url.endsWith('/jobs/batch')) {
        const items = JSON.parse(params.payload).items;
        submitted = items.slice();
        return [200, {
          results: items.map((it) => ({ fileId: it.fileId, http: 202, jobId: 'job_' + it.fileId })),
        }];
      }
      if (url.endsWith('/health')) return [200, { languages: ['por', 'eng'], max_active_jobs: 2 }];
      throw new Error('Unexpected URL: ' + url);
    },
  });

  // Accessible revertible shortcut resolves targetId and supports revert and flatten.
  const scOk = [{ id: 'sc_ok', title: 'OkShortcut.pdf', mimeType: 'application/vnd.google-apps.shortcut', addonHasFileScopePermission: true }];
  h.ctx.onOcrRevert({ drive: { selectedItems: scOk } });
  assert.deepEqual(submitted.map((x) => [x.fileId, x.action]), [['pdf_ok', 'revert']]);

  delete h.propsStore.OCR_JOBS;
  h.ctx.resetStorageCaches_();
  submitted = [];
  h.ctx.onOcrFlatten({ drive: { selectedItems: scOk } });
  assert.deepEqual(submitted.map((x) => [x.fileId, x.action]), [['pdf_ok', 'flatten']]);

  delete h.propsStore.OCR_JOBS;
  h.ctx.resetStorageCaches_();
  // Shortcut whose target returns 404 queues targetId as recovery and requests scope for pdf_denied.
  const scDenied = [{ id: 'sc_denied', title: 'Denied.pdf', mimeType: 'application/vnd.google-apps.shortcut', addonHasFileScopePermission: true }];
  const deniedRes = h.ctx.onOcrStart({ drive: { selectedItems: scDenied } });
  assert.deepEqual(deniedRes.requestedFileScopes, ['pdf_denied']);
  const pending = JSON.parse(h.propsStore.OCR_PENDING);
  assert.deepEqual(pending.ids, ['pdf_denied']);
  assert.equal(pending.entries[0].source, 'recovery');

  // Non-PDF shortcut is classified as not_pdf and skipped.
  delete h.propsStore.OCR_JOBS;
  h.ctx.resetStorageCaches_();
  submitted = [];
  const scDoc = [{ id: 'sc_doc', title: 'DocShortcut', mimeType: 'application/vnd.google-apps.shortcut', addonHasFileScopePermission: true }];
  const docRes = h.ctx.onOcrStart({ drive: { selectedItems: scDoc } });
  assert.equal(submitted.length, 0);
  assert.match(docRes.notification.text, /skip/i);

  // Selecting both the real PDF and a shortcut to the same PDF deduplicates to 1 job for pdf_ok.
  delete h.propsStore.OCR_JOBS;
  h.ctx.resetStorageCaches_();
  submitted = [];
  const both = [
    { id: 'pdf_ok', title: 'OkReal.pdf', mimeType: 'application/pdf', addonHasFileScopePermission: true },
    { id: 'sc_ok', title: 'OkShortcut.pdf', mimeType: 'application/vnd.google-apps.shortcut', addonHasFileScopePermission: true },
  ];
  h.ctx.onOcrFlatten({ drive: { selectedItems: both } });
  assert.deepEqual(submitted.map((x) => x.fileId), ['pdf_ok']);
});

test('Batched recovery verification uses 1 fetchAll wave for direct PDFs and 2 waves for shortcuts with 0 serial Drive GETs', () => {
  for (const count of [1, 5, 10]) {
    const driveFiles = {};
    const entries = [];
    for (let i = 1; i <= count; i++) {
      const id = `dir_${i}`;
      entries.push({ id, title: `Direct_${i}.pdf`, source: 'recovery' });
      driveFiles[id] = { id, name: `Direct_${i}.pdf`, mimeType: 'application/pdf', md5Checksum: `m${i}`, appProperties: {} };
    }
    const h = createHarness({
      driveFiles,
      initialProps: {
        OCR_PENDING: JSON.stringify({ ids: entries.map((e) => e.id), entries, action: 'replace', lang: 'por+eng', t: 1700000000000 }),
      },
    });
    h.ctx.onHomepage();
    const serialDriveGets = h.stats.fetchCalls.filter((c) => c.url.includes('/drive/v3/files/'));
    assert.equal(serialDriveGets.length, 0, `expected 0 serial Drive GETs for ${count} direct recovery PDFs`);
    assert.equal(h.stats.fetchAllCalls, 1, `expected 1 fetchAll wave for ${count} direct recovery PDFs`);
    assert.deepEqual(h.stats.fetchAllBatchSizes, [count]);
    const batchCalls = h.stats.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch'));
    assert.equal(batchCalls.length, 1);
    assert.deepEqual(
      JSON.parse(batchCalls[0].params.payload).items.map((it) => it.fileId),
      entries.map((e) => e.id)
    );
    assert.equal(h.propsStore.OCR_PENDING, undefined);
  }

  for (const count of [1, 5, 10]) {
    const driveFiles = {};
    const entries = [];
    const expectedTargetIds = [];
    for (let i = 1; i <= count; i++) {
      const scId = `sc_${i}`;
      const tgtId = `tgt_${i}`;
      entries.push({ id: scId, title: `Shortcut_${i}.pdf`, source: 'recovery' });
      expectedTargetIds.push(tgtId);
      driveFiles[scId] = {
        id: scId,
        name: `Shortcut_${i}.pdf`,
        mimeType: 'application/vnd.google-apps.shortcut',
        shortcutDetails: { targetId: tgtId, targetMimeType: 'application/pdf' },
      };
      driveFiles[tgtId] = {
        id: tgtId,
        name: `Target_${i}.pdf`,
        mimeType: 'application/pdf',
        md5Checksum: `t${i}`,
        appProperties: {},
      };
    }
    const h = createHarness({
      driveFiles,
      initialProps: {
        OCR_PENDING: JSON.stringify({ ids: entries.map((e) => e.id), entries, action: 'replace', lang: 'por+eng', t: 1700000000000 }),
      },
    });
    h.ctx.onHomepage();
    const serialDriveGets = h.stats.fetchCalls.filter((c) => c.url.includes('/drive/v3/files/'));
    assert.equal(serialDriveGets.length, 0, `expected 0 serial Drive GETs for ${count} shortcut recovery entries`);
    assert.equal(h.stats.fetchAllCalls, 2, `expected 2 fetchAll waves for ${count} shortcut recovery entries`);
    assert.deepEqual(h.stats.fetchAllBatchSizes, [count, count]);
    const batchCalls = h.stats.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch'));
    assert.equal(batchCalls.length, 1);
    assert.deepEqual(
      JSON.parse(batchCalls[0].params.payload).items.map((it) => it.fileId),
      expectedTargetIds
    );
    assert.equal(h.propsStore.OCR_PENDING, undefined);
  }
});

test('Batched recovery handles mixed queue, 401 short-circuit before Wave 2, 403/404 retention, non-PDF skipping, and fetchAll exceptions', () => {
  // 1. Mixed queue: direct PDF, PDF shortcut, 403 denied, 404 denied, non-PDF doc, non-PDF shortcut
  const mixedEntries = [
    { id: 'rec_pdf', title: 'Direct.pdf', source: 'recovery' },
    { id: 'rec_sc_pdf', title: 'Shortcut.pdf', source: 'recovery' },
    { id: 'rec_403', title: 'Forbidden.pdf', source: 'recovery' },
    { id: 'rec_404', title: 'Missing.pdf', source: 'recovery' },
    { id: 'rec_doc', title: 'Notes.docx', source: 'recovery' },
    { id: 'rec_sc_doc', title: 'DocShortcut', source: 'recovery' },
  ];
  const hMixed = createHarness({
    initialProps: {
      OCR_PENDING: JSON.stringify({ ids: mixedEntries.map((e) => e.id), entries: mixedEntries, action: 'replace', lang: 'por+eng', t: 1700000000000 }),
    },
    onDriveFetch(req) {
      const url = req.url || '';
      if (url.includes('/rec_pdf?')) return [200, { id: 'rec_pdf', name: 'Direct.pdf', mimeType: 'application/pdf', md5Checksum: 'm1', appProperties: {} }];
      if (url.includes('/rec_sc_pdf?')) return [200, { id: 'rec_sc_pdf', name: 'Shortcut.pdf', mimeType: 'application/vnd.google-apps.shortcut', shortcutDetails: { targetId: 'tgt_pdf', targetMimeType: 'application/pdf' } }];
      if (url.includes('/tgt_pdf?')) return [200, { id: 'tgt_pdf', name: 'Resolved.pdf', mimeType: 'application/pdf', md5Checksum: 'm2', appProperties: {} }];
      if (url.includes('/rec_403?')) return [403, {}];
      if (url.includes('/rec_404?')) return [404, {}];
      if (url.includes('/rec_doc?')) return [200, { id: 'rec_doc', name: 'Notes.docx', mimeType: 'application/vnd.google-apps.document' }];
      if (url.includes('/rec_sc_doc?')) return [200, { id: 'rec_sc_doc', name: 'DocShortcut', mimeType: 'application/vnd.google-apps.shortcut', shortcutDetails: { targetId: 'tgt_doc', targetMimeType: 'application/vnd.google-apps.document' } }];
      throw new Error('Unexpected Drive URL: ' + url);
    },
  });
  const mixedCards = hMixed.ctx.onHomepage();
  assert.equal(hMixed.stats.fetchCalls.filter((c) => c.url.includes('/drive/v3/files/')).length, 0);
  assert.equal(hMixed.stats.fetchAllCalls, 2);
  assert.deepEqual(hMixed.stats.fetchAllBatchSizes, [6, 1], 'Wave 2 should only query the 1 PDF shortcut target');
  const mixedBatch = hMixed.stats.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch'));
  assert.equal(mixedBatch.length, 1);
  assert.deepEqual(
    JSON.parse(mixedBatch[0].params.payload).items.map((it) => it.fileId),
    ['rec_pdf', 'tgt_pdf']
  );
  const remainingMixed = JSON.parse(hMixed.propsStore.OCR_PENDING);
  assert.deepEqual(remainingMixed.ids, ['rec_403', 'rec_404']);
  const mixedTexts = allParagraphTexts(mixedCards[0]);
  assert.ok(mixedTexts.some((t) => t.includes('OCR started: Direct.pdf')));
  assert.ok(mixedTexts.some((t) => t.includes('OCR started: Resolved.pdf')));
  assert.ok(mixedTexts.some((t) => /Forbidden\.pdf.*not granted yet/i.test(t)));
  assert.ok(mixedTexts.some((t) => /Missing\.pdf.*not granted yet/i.test(t)));
  assert.ok(mixedTexts.some((t) => /Notes\.docx.*not a PDF/i.test(t)));
  assert.ok(mixedTexts.some((t) => /DocShortcut.*not a PDF/i.test(t)));

  // 2. Wave 1 HTTP 401 aborts before Wave 2 and renders re-authorization card
  const authEntries = [
    { id: 'sc_before_401', title: 'Shortcut.pdf', source: 'recovery' },
    { id: 'expired_401', title: 'Expired.pdf', source: 'recovery' },
  ];
  const h401 = createHarness({
    initialProps: {
      OCR_PENDING: JSON.stringify({ ids: authEntries.map((e) => e.id), entries: authEntries, action: 'replace', lang: 'por+eng', t: 1700000000000 }),
    },
    onDriveFetch(req) {
      const url = req.url || '';
      if (url.includes('/sc_before_401?')) {
        return [200, { id: 'sc_before_401', name: 'Shortcut.pdf', mimeType: 'application/vnd.google-apps.shortcut', shortcutDetails: { targetId: 'never_fetched', targetMimeType: 'application/pdf' } }];
      }
      if (url.includes('/expired_401?')) return [401, {}];
      throw new Error('Wave 2 should not run after Wave 1 401: ' + url);
    },
  });
  const authCards = h401.ctx.onHomepage();
  assert.equal(h401.stats.fetchAllCalls, 1, 'must abort before Wave 2 when any Wave 1 response returns 401');
  assert.equal(h401.stats.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch')).length, 0);
  assert.equal(h401.propsStore.OCR_PENDING, undefined);
  assert.equal(authCards[0].header.title, 'Re-authorization required');

  // 3. UrlFetchApp.fetchAll() exception fallback retains entries and records clean failure notice
  const errEntries = [
    { id: 'err_1', title: 'Err1.pdf', source: 'recovery' },
    { id: 'err_2', title: 'Err2.pdf', source: 'recovery' },
  ];
  const hThrow = createHarness({
    initialProps: {
      OCR_PENDING: JSON.stringify({ ids: errEntries.map((e) => e.id), entries: errEntries, action: 'replace', lang: 'por+eng', t: 1700000000000 }),
    },
    onFetchAll() {
      throw new Error('DNS timeout');
    },
  });
  const errCards = hThrow.ctx.onHomepage();
  assert.equal(hThrow.stats.fetchAllCalls, 1);
  assert.equal(hThrow.stats.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch')).length, 0);
  assert.deepEqual(JSON.parse(hThrow.propsStore.OCR_PENDING).ids, ['err_1', 'err_2']);
  assert.ok(allParagraphTexts(errCards[0]).some((t) => t.includes('DNS timeout')));

  // 4. fetchRecoveryItemsBatch_ handles null entries and preserves isOurResult checks on resolved shortcuts
  const hWrap = createHarness({
    driveFiles: {
      our_sc: { id: 'our_sc', name: 'OurSc.pdf', mimeType: 'application/vnd.google-apps.shortcut', shortcutDetails: { targetId: 'our_tgt', targetMimeType: 'application/pdf' } },
      our_tgt: { id: 'our_tgt', name: 'OurTarget.pdf', mimeType: 'application/pdf', md5Checksum: 'abc123', appProperties: { ocrPrevRev: 'r1', ocrMd5: 'abc123' } },
    },
  });
  const nullLookup = hWrap.ctx.fetchRecoveryItemsBatch_([null], 'tok')[0];
  assert.equal(nullLookup.status, 'denied');
  assert.equal(nullLookup.code, 404);
  assert.equal(hWrap.stats.fetchAllCalls, 0);

  const scLookup = hWrap.ctx.fetchRecoveryItemsBatch_([{ id: 'our_sc', title: 'OurSc.pdf' }], 'tok')[0];
  assert.equal(scLookup.status, 'ok');
  assert.equal(scLookup.item.id, 'our_tgt');
  assert.equal(scLookup.item.title, 'OurTarget.pdf');
  assert.equal(scLookup.isOurResult, true);
  assert.equal(hWrap.stats.fetchAllCalls, 2);
  assert.equal(hWrap.stats.fetchCalls.filter((c) => c.url.includes('/drive/v3/files/')).length, 0);
});

test('Shortcut resolution HTTP 401 renders re-authorization card across selection, refresh, and language-change entry points in en and pt-BR', () => {
  const locales = [
    { uiLang: 'en', expectedTitle: 'Re-authorization required' },
    { uiLang: 'pt-BR', expectedTitle: 'Reautorização necessária' },
  ];
  const waves = ['wave1', 'wave2'];

  for (const loc of locales) {
    for (const wave of waves) {
      const h = createHarness({
        initialProps: { OCR_UI_LANG: loc.uiLang },
        onDriveFetch(req) {
          const url = req.url || '';
          if (url.indexOf('/drive/v3/files/sc_401?') !== -1) {
            if (wave === 'wave1') return [401, { error: 'unauthorized' }];
            return [200, {
              id: 'sc_401',
              name: 'AuthExpired.pdf',
              mimeType: 'application/vnd.google-apps.shortcut',
              shortcutDetails: { targetId: 'pdf_401', targetMimeType: 'application/pdf' },
            }];
          }
          if (url.indexOf('/drive/v3/files/pdf_401?') !== -1) {
            return [401, { error: 'unauthorized' }];
          }
          throw new Error('Unexpected Drive URL: ' + url);
        },
      });
      const selected = [{
        id: 'sc_401',
        title: 'AuthExpired.pdf',
        mimeType: 'application/vnd.google-apps.shortcut',
        addonHasFileScopePermission: true,
      }];

      // 1. Selection entry point
      const selCard = h.ctx.onDriveItemsSelected({ drive: { selectedItems: selected } });
      assert.equal(selCard.header.title, loc.expectedTitle, `${loc.uiLang} ${wave} onDriveItemsSelected`);

      // 2. Refresh entry point
      const refreshRes = h.ctx.onOcrDriveRefresh({ drive: { selectedItems: selected } });
      assert.equal(refreshRes.navigation.op, 'updateCard');
      assert.equal(refreshRes.navigation.card.header.title, loc.expectedTitle, `${loc.uiLang} ${wave} onOcrDriveRefresh`);

      // 3. UI language change entry point
      const uiLangRes = h.ctx.onUiLangChange({
        drive: { selectedItems: selected },
        commonEventObject: { formInputs: { ui_lang: { stringInputs: { value: [loc.uiLang] } } } },
      });
      assert.equal(uiLangRes.navigation.op, 'updateCard');
      assert.equal(uiLangRes.navigation.card.header.title, loc.expectedTitle, `${loc.uiLang} ${wave} onUiLangChange`);

      // 4. OCR language empty-reset entry point
      const ocrLangRes = h.ctx.onOcrLangChange({
        drive: { selectedItems: selected },
        commonEventObject: { formInputs: { ocr_langs: { stringInputs: { value: [] } } } },
      });
      assert.equal(ocrLangRes.navigation.op, 'updateCard');
      assert.equal(ocrLangRes.navigation.card.header.title, loc.expectedTitle, `${loc.uiLang} ${wave} onOcrLangChange`);
    }
  }
});

test('Wave 1 and Wave 2 transport errors, HTTP 429, and HTTP 5xx render lookup-error rows and refresh banner without non-PDF skips or false permission prompts in en and pt-BR', () => {
  const locales = [
    {
      uiLang: 'en',
      rowLabel: 'Temporary Drive error (refresh to retry)',
      summaryOne: '1 temporary Drive error.',
      summaryTwo: '2 temporary Drive errors.',
      bannerOne: /Could not check 1 Drive shortcut due to a temporary Drive error/,
      bannerTwo: /Could not check 2 Drive shortcuts due to a temporary Drive error/,
      refreshText: 'Refresh',
      notPdfLabel: 'Not a PDF (skipped)',
      needsPermLabel: 'Needs permission',
    },
    {
      uiLang: 'pt-BR',
      rowLabel: 'Erro temporário no Drive (atualize para tentar novamente)',
      summaryOne: '1 erro temporário no Drive.',
      summaryTwo: '2 erros temporários no Drive.',
      bannerOne: /Não foi possível verificar 1 atalho do Drive devido a um erro temporário no Drive/,
      bannerTwo: /Não foi possível verificar 2 atalhos do Drive devido a um erro temporário no Drive/,
      refreshText: 'Atualizar',
      notPdfLabel: 'Não é um PDF (ignorado)',
      needsPermLabel: 'Precisa de permissão',
    },
  ];

  const failureModes = [
    { name: 'wave1_throw', failWave1: 'throw' },
    { name: 'wave1_429', failWave1: [429, { error: 'rate_limited' }] },
    { name: 'wave1_503', failWave1: [503, { error: 'unavailable' }] },
    { name: 'wave2_throw', failWave2: 'throw' },
    { name: 'wave2_429', failWave2: [429, { error: 'rate_limited' }] },
    { name: 'wave2_500', failWave2: [500, { error: 'internal' }] },
  ];

  for (const loc of locales) {
    for (const mode of failureModes) {
      let submitted = [];
      const h = createHarness({
        initialProps: { OCR_UI_LANG: loc.uiLang },
        onDriveFetch(req) {
          const url = req.url || '';
          if (url.indexOf('/drive/v3/files/sc_err_') !== -1) {
            if (mode.failWave1 === 'throw') throw new Error('Network error');
            if (Array.isArray(mode.failWave1)) return mode.failWave1;
            const targetId = url.indexOf('sc_err_1') !== -1 ? 'pdf_err_1' : 'pdf_err_2';
            return [200, {
              id: url.indexOf('sc_err_1') !== -1 ? 'sc_err_1' : 'sc_err_2',
              name: 'Scan.pdf',
              mimeType: 'application/vnd.google-apps.shortcut',
              shortcutDetails: { targetId, targetMimeType: 'application/pdf' },
            }];
          }
          if (url.indexOf('/drive/v3/files/pdf_err_') !== -1) {
            if (mode.failWave2 === 'throw') throw new Error('Timeout');
            if (Array.isArray(mode.failWave2)) return mode.failWave2;
          }
          throw new Error('Unexpected Drive URL: ' + url);
        },
        onFetch(url, params) {
          if (url.endsWith('/jobs/batch')) {
            submitted = JSON.parse(params.payload).items.slice();
            return [200, { results: [] }];
          }
          if (url.endsWith('/health')) return [200, { languages: ['por', 'eng'], max_active_jobs: 2 }];
          throw new Error('Unexpected URL: ' + url);
        },
      });

      const oneShortcut = [{
        id: 'sc_err_1',
        title: 'Report.pdf',
        mimeType: 'application/vnd.google-apps.shortcut',
        addonHasFileScopePermission: true,
      }];

      const card1 = h.ctx.onDriveItemsSelected({ drive: { selectedItems: oneShortcut } });
      // Verify no <font> tags emitted
      const allTexts = card1.sections.flatMap((s) => s.widgets).map((w) => w.text || '').join('\n');
      assert.equal(/<font/i.test(allTexts), false, `${loc.uiLang} ${mode.name} must not emit <font> tags`);

      // Top refresh banner section is rendered first with Refresh button -> onOcrDriveRefresh
      const bannerSection = card1.sections[0];
      assert.match(bannerSection.widgets[0].text, loc.bannerOne, `${loc.uiLang} ${mode.name} banner`);
      const refreshBtn = bannerSection.widgets.find((w) => w.type === 'TextButton' && w.action && w.action.functionName === 'onOcrDriveRefresh');
      assert.ok(refreshBtn, `${loc.uiLang} ${mode.name} expected onOcrDriveRefresh button`);
      assert.equal(refreshBtn.text, loc.refreshText);

      // Summary section shows lookup error summary and row label, never non-PDF or needs permission
      const summarySection = card1.sections[1];
      assert.equal(summarySection.widgets[0].text, loc.summaryOne, `${loc.uiLang} ${mode.name} summary`);
      const row = summarySection.widgets.find((w) => w.type === 'DecoratedText');
      assert.equal(row.bottomLabel, loc.rowLabel, `${loc.uiLang} ${mode.name} row label`);
      assert.notEqual(row.bottomLabel, loc.notPdfLabel);
      assert.notEqual(row.bottomLabel, loc.needsPermLabel);

      // No Start OCR / Flatten / Revert / Grant access buttons
      const allButtons = card1.sections.flatMap((s) => s.widgets).filter((w) => w.type === 'TextButton');
      assert.equal(allButtons.some((b) => ['onOcrStart', 'onOcrFlatten', 'onOcrRevert', 'onOcrContinue'].includes(b.action && b.action.functionName)), false);

      // Lookup-error items are never submitted or queued for access across replace, flatten, revert
      for (const fnName of ['onOcrStart', 'onOcrFlatten', 'onOcrRevert']) {
        const res = h.ctx[fnName]({ drive: { selectedItems: oneShortcut } });
        assert.equal(submitted.length, 0, `${loc.uiLang} ${mode.name} ${fnName} must not submit`);
        assert.equal(res.requestedFileScopes, undefined, `${loc.uiLang} ${mode.name} ${fnName} must not requestFileScope`);
        assert.equal(h.propsStore.OCR_PENDING, undefined, `${loc.uiLang} ${mode.name} ${fnName} must not queue pending`);
      }

      // Pluralization check with 2 failing shortcuts
      const twoShortcuts = [
        oneShortcut[0],
        {
          id: 'sc_err_2',
          title: 'Report2.pdf',
          mimeType: 'application/vnd.google-apps.shortcut',
          addonHasFileScopePermission: true,
        },
      ];
      const card2 = h.ctx.onDriveItemsSelected({ drive: { selectedItems: twoShortcuts } });
      assert.match(card2.sections[0].widgets[0].text, loc.bannerTwo, `${loc.uiLang} ${mode.name} plural banner`);
      assert.equal(card2.sections[1].widgets[0].text, loc.summaryTwo, `${loc.uiLang} ${mode.name} plural summary`);
    }
  }
});

test('Selecting shortcuts with an active pending queue invokes shortcut resolution only once per selection event', () => {
  const now = 1700000000000;
  let wave1Calls = 0;
  let wave2Calls = 0;
  const h = createHarness({
    nowMs: now,
    initialProps: {
      OCR_PENDING: JSON.stringify({
        ids: ['sc_once'],
        entries: [{ id: 'sc_once', title: 'Once.pdf', source: 'selection' }],
        action: 'replace',
        lang: 'por+eng',
        t: now - 1000,
      }),
    },
    onDriveFetch(req) {
      const url = req.url || '';
      if (url.indexOf('/drive/v3/files/sc_once?') !== -1) {
        wave1Calls++;
        return [200, {
          id: 'sc_once',
          name: 'Once.pdf',
          mimeType: 'application/vnd.google-apps.shortcut',
          shortcutDetails: { targetId: 'pdf_once', targetMimeType: 'application/pdf' },
        }];
      }
      if (url.indexOf('/drive/v3/files/pdf_once?') !== -1) {
        wave2Calls++;
        return [200, {
          id: 'pdf_once',
          name: 'OnceReal.pdf',
          mimeType: 'application/pdf',
          md5Checksum: 'm1',
          appProperties: {},
        }];
      }
      throw new Error('Unexpected Drive URL: ' + url);
    },
    onFetch(url, params) {
      if (url.endsWith('/jobs/batch')) {
        const items = JSON.parse(params.payload).items;
        return [200, {
          results: items.map((it) => ({ fileId: it.fileId, http: 202, jobId: 'job_' + it.fileId })),
        }];
      }
      if (url.endsWith('/health')) return [200, { languages: ['por', 'eng'], max_active_jobs: 2 }];
      throw new Error('Unexpected URL: ' + url);
    },
  });

  h.ctx.onDriveItemsSelected({
    drive: {
      selectedItems: [{
        id: 'sc_once',
        title: 'Once.pdf',
        mimeType: 'application/vnd.google-apps.shortcut',
        addonHasFileScopePermission: true,
      }],
    },
  });

  assert.equal(wave1Calls, 1, 'Wave 1 should run once per selection event');
  assert.equal(wave2Calls, 1, 'Wave 2 should run once per selection event');
  assert.equal(h.stats.fetchAllCalls, 2, 'Total Drive fetchAll waves should be 2 (1 Wave 1 + 1 Wave 2)');
});

test('Granting access to a shortcut whose target PDF is ungranted explains the second permission grant before the button in en and pt-BR', () => {
  const locales = [
    {
      uiLang: 'en',
      expectedNotice: /Access to the shortcut for TargetDoc\.pdf was granted.*separate access to the target PDF/i,
      expectedButton: 'Grant access to next PDF (1 left)',
    },
    {
      uiLang: 'pt-BR',
      expectedNotice: /acesso ao atalho de TargetDoc\.pdf foi concedido.*acesso separado ao PDF de destino/i,
      expectedButton: 'Conceder acesso ao próximo PDF (1 restantes)',
    },
  ];

  for (const loc of locales) {
    const now = 1700000000000;
    let wave1Calls = 0;
    let wave2Calls = 0;
    const h = createHarness({
      nowMs: now,
      initialProps: {
        OCR_UI_LANG: loc.uiLang,
        OCR_PENDING: JSON.stringify({
          ids: ['sc_two_step'],
          entries: [{ id: 'sc_two_step', title: 'TargetDoc.pdf', source: 'selection' }],
          action: 'replace',
          lang: 'por+eng',
          t: now - 1000,
        }),
      },
      onDriveFetch(req) {
        const url = req.url || '';
        if (url.indexOf('/drive/v3/files/sc_two_step?') !== -1) {
          wave1Calls++;
          return [200, {
            id: 'sc_two_step',
            name: 'TargetDoc.pdf',
            mimeType: 'application/vnd.google-apps.shortcut',
            shortcutDetails: { targetId: 'pdf_two_step', targetMimeType: 'application/pdf' },
          }];
        }
        if (url.indexOf('/drive/v3/files/pdf_two_step?') !== -1) {
          wave2Calls++;
          return [404, {}];
        }
        throw new Error('Unexpected Drive URL: ' + url);
      },
      onFetch(url) {
        if (url.endsWith('/health')) return [200, { languages: ['por', 'eng'], max_active_jobs: 2 }];
        throw new Error('Unexpected URL: ' + url);
      },
    });

    const card = h.ctx.onDriveItemsSelected({
      drive: {
        selectedItems: [{
          id: 'sc_two_step',
          title: 'TargetDoc.pdf',
          mimeType: 'application/vnd.google-apps.shortcut',
          addonHasFileScopePermission: true,
        }],
      },
    });

    // Resolution ran only once even though pending queue was active and swapped IDs
    assert.equal(wave1Calls, 1, `${loc.uiLang} wave1Calls`);
    assert.equal(wave2Calls, 1, `${loc.uiLang} wave2Calls`);

    // PROP_PENDING remains backward compatible and now queues target PDF as recovery
    const savedPending = JSON.parse(h.propsStore.OCR_PENDING);
    assert.deepEqual(savedPending.ids, ['pdf_two_step']);
    assert.equal(savedPending.entries.length, 1);
    assert.equal(savedPending.entries[0].id, 'pdf_two_step');
    assert.equal(savedPending.entries[0].title, 'TargetDoc.pdf');
    assert.equal(savedPending.entries[0].source, 'recovery');

    // Localized explanation appears before the second permission button
    const flatWidgets = card.sections.flatMap((s) => s.widgets);
    const noticeIdx = flatWidgets.findIndex((w) => w.type === 'TextParagraph' && loc.expectedNotice.test(w.text));
    const grantBtnIdx = flatWidgets.findIndex((w) => w.type === 'TextButton' && w.action && w.action.functionName === 'onOcrContinue');
    assert.ok(noticeIdx !== -1, `${loc.uiLang} expected localized shortcut target notice`);
    assert.ok(grantBtnIdx !== -1, `${loc.uiLang} expected Grant access to next PDF button`);
    assert.ok(noticeIdx < grantBtnIdx, `${loc.uiLang} notice should appear before the second permission button`);
    assert.equal(flatWidgets[grantBtnIdx].text, loc.expectedButton);
  }
});

test('Plain-language errors omit raw HTTP codes, server restart details, and PDF jargon in en and pt-BR', () => {
  for (const lang of ['en', 'pt-BR']) {
    const h = createHarness({
      initialProps: {
        OCR_UI_LANG: lang,
        OCR_JOBS: JSON.stringify([
          { jobId: 'j_act', fileId: 'f1', title: 'Scan.pdf', action: 'replace', startedAt: 1700000000000 },
        ]),
      },
      onFetch(url) {
        if (url.endsWith('/jobs/status')) {
          return { getResponseCode: () => 502, getContentText: () => 'Bad Gateway' };
        }
        throw new Error('Unexpected URL: ' + url);
      },
    });

    // 1. Refresh HTTP error banner avoids raw HTTP code
    const sync = h.ctx.syncActiveJobs_(h.ctx.loadJobs_());
    assert.ok(sync.banner, `${lang}: expected refresh error banner`);
    assert.doesNotMatch(sync.banner, /HTTP\s*\d+/i);

    // 2. Submission HTTP 500 error avoids raw HTTP code
    const httpErr = h.ctx.classifySubmissionHttpError_(500, {});
    assert.equal(httpErr.kind, 'server_error');
    assert.doesNotMatch(httpErr.message, /HTTP\s*\d+/i);

    // 3. overlay_unavailable avoids re-encoding jargon and names the searchable copy action
    const ovErr = h.ctx.formatJobError_('overlay_unavailable');
    assert.doesNotMatch(ovErr.detail, /re-encoding|recodificar/i);
    if (lang === 'en') {
      assert.match(ovErr.detail, /Create searchable copy/);
    } else {
      assert.match(ovErr.detail, /Criar cópia pesquisável/);
    }

    // 4. status_expired_detail avoids 1-hour / server restart internals
    const expHtml = h.ctx.formatRecentJobHtml_({ title: 'Old.pdf', status: 'expired' });
    assert.doesNotMatch(expHtml, /1 hour|1 hora|restart|reinicialização/i);
  }
});

test('Rolling 24-hour daily quota notices are consistent in en and pt-BR', () => {
  for (const lang of ['en', 'pt-BR']) {
    const h = createHarness({ initialProps: { OCR_UI_LANG: lang } });
    const detailed = h.ctx.formatQuotaError_({
      error_code: 'daily_limit',
      error_details: { used: 50, max_daily: 50 },
    });
    const fallback = h.ctx.formatQuotaError_({ error_code: 'daily_limit' });

    for (const msg of [detailed, fallback]) {
      assert.match(msg, /24 horas|24 hours/);
      assert.doesNotMatch(msg, /tomorrow|amanhã|in 24 hours|em 24 horas/i);
    }
    assert.match(detailed, /50/);
  }
});

test('Concurrency notice counts only immediately runnable files when under capacity and hides when all files need permission', () => {
  const health = () => ({
    getResponseCode: () => 200,
    getContentText: () => JSON.stringify({ ok: true, languages: ['por', 'eng'], max_active_jobs: 2 }),
  });

  // 1. All 4 files need_access while under capacity (1 of 2 active) -> runnableStart is 0 -> concurrency notice is hidden
  const hAllLocked = createHarness({
    onHealth: health,
    initialProps: {
      OCR_JOBS: JSON.stringify([
        { jobId: 'j1', fileId: 'other1', title: 'Other1.pdf', action: 'replace', startedAt: 1700000000000 },
      ]),
    },
  });
  const lockedSel = [
    pdfItem('l1', 'L1.pdf', false),
    pdfItem('l2', 'L2.pdf', false),
    pdfItem('l3', 'L3.pdf', false),
    pdfItem('l4', 'L4.pdf', false),
  ];
  const lockedCard = hAllLocked.ctx.onDriveItemsSelected({ drive: { selectedItems: lockedSel } });
  const lockedParas = allParagraphTexts(lockedCard);
  assert.equal(lockedParas.some((t) => /can run at once/i.test(t)), false, 'concurrency notice must be hidden when 0 files are runnable and slots are available');

  // 2. Mixed 2 ready + 3 need_access with 0 active -> runnableStart (2) <= max_active_jobs (2) -> no concurrency notice
  const hMixedFit = createHarness({ onHealth: health });
  const mixedFitSel = [
    pdfItem('r1', 'R1.pdf', true),
    pdfItem('r2', 'R2.pdf', true),
    pdfItem('l1', 'L1.pdf', false),
    pdfItem('l2', 'L2.pdf', false),
    pdfItem('l3', 'L3.pdf', false),
  ];
  const mixedFitCard = hMixedFit.ctx.onDriveItemsSelected({ drive: { selectedItems: mixedFitSel } });
  assert.equal(allParagraphTexts(mixedFitCard).some((t) => /can run at once/i.test(t)), false);
  const startBtnFit = mixedFitCard.sections[2].widgets.find((w) => w.type === 'TextButton' && w.action.functionName === 'onOcrStart');
  assert.equal(startBtnFit.text, 'Start OCR (5)');

  // 3. Mixed 3 ready + 2 need_access with 0 active -> notice counts only 3 runnable files and avoids meta-UI phrasing
  const hMixedOver = createHarness({ onHealth: health });
  const mixedOverSel = [
    pdfItem('r1', 'R1.pdf', true),
    pdfItem('r2', 'R2.pdf', true),
    pdfItem('r3', 'R3.pdf', true),
    pdfItem('l1', 'L1.pdf', false),
    pdfItem('l2', 'L2.pdf', false),
  ];
  const mixedOverCard = hMixedOver.ctx.onDriveItemsSelected({ drive: { selectedItems: mixedOverSel } });
  const noticeEn = allParagraphTexts(mixedOverCard).find((t) => /can run at once/i.test(t));
  assert.ok(noticeEn, 'expected concurrency notice when 3 runnable files exceed max_active_jobs=2');
  assert.match(noticeEn, /Starting 3 files will start 2 now/);
  assert.doesNotMatch(noticeEn, /report an active job limit notice/i);

  // 4. pt-BR concurrency notices also avoid meta-UI phrasing
  const hPt = createHarness({ initialProps: { OCR_UI_LANG: 'pt-BR' } });
  const ptNone = hPt.ctx.formatConcurrencyNotice_(4, 0, 2);
  const ptSome = hPt.ctx.formatConcurrencyNotice_(3, 1, 2);
  assert.doesNotMatch(ptNone, /aviso de limite de tarefas ativas/i);
  assert.doesNotMatch(ptSome, /aviso de limite de tarefas ativas/i);
});

test('pt-BR batch summaries and row failure notes use grammatical gender agreement for replace, flatten, revert, and legacy fallback', () => {
  const h = createHarness({
    initialProps: {
      OCR_UI_LANG: 'pt-BR',
      OCR_JOBS: JSON.stringify([
        { jobId: 'j_rep', fileId: 'f_rep', title: 'Rep.pdf', action: 'replace', status: 'error', error: 'invalid_pdf' },
        { jobId: 'j_flat', fileId: 'f_flat', title: 'Flat.pdf', action: 'flatten', status: 'error', error: 'invalid_pdf' },
        { jobId: 'j_rev', fileId: 'f_rev', title: 'Rev.pdf', action: 'revert', status: 'error', error: 'replace_failed' },
        { jobId: 'j_leg', fileId: 'f_leg', title: 'Legacy.pdf', action: 'legacy_unknown', status: 'error', error: 'invalid_pdf' },
        { jobId: 'j_miss', fileId: 'f_miss', title: 'Missing.pdf', status: 'error', error: 'invalid_pdf' },
      ]),
    },
  });

  // Batch summaries: singular and plural for replace, flatten, revert, and unknown/missing fallback
  assert.equal(h.ctx.formatBatchSummary_('replace', { started: 1 }), 'OCR iniciado para 1 PDF.');
  assert.equal(h.ctx.formatBatchSummary_('replace', { started: 2 }), 'OCR iniciado para 2 PDFs.');
  assert.equal(h.ctx.formatBatchSummary_('flatten', { started: 1 }), 'Cópia pesquisável iniciada para 1 PDF.');
  assert.equal(h.ctx.formatBatchSummary_('flatten', { started: 3 }), 'Cópia pesquisável iniciada para 3 PDFs.');
  assert.equal(h.ctx.formatBatchSummary_('revert', { started: 1 }), 'Reversão iniciada para 1 PDF.');
  assert.equal(h.ctx.formatBatchSummary_('revert', { started: 2 }), 'Reversão iniciada para 2 PDFs.');
  assert.equal(h.ctx.formatBatchSummary_(undefined, { started: 1 }), 'OCR iniciado para 1 PDF.');
  assert.equal(h.ctx.formatBatchSummary_('unknown_action', { started: 2 }), 'OCR iniciado para 2 PDFs.');

  // Row failure notes on Drive card
  const card = h.ctx.onDriveItemsSelected({
    drive: {
      selectedItems: [
        pdfItem('f_rep', 'Rep.pdf', true),
        pdfItem('f_flat', 'Flat.pdf', true),
        pdfItem('f_rev', 'Rev.pdf', true),
        pdfItem('f_leg', 'Legacy.pdf', true),
        pdfItem('f_miss', 'Missing.pdf', true),
      ],
    },
  });
  const rows = card.sections[0].widgets.filter((w) => w.type === 'DecoratedText');
  assert.equal(rows[0].bottomLabel, 'Último OCR falhou: PDF inválido');
  assert.equal(rows[1].bottomLabel, 'Última cópia pesquisável falhou: PDF inválido');
  assert.equal(rows[2].bottomLabel, 'Última reversão falhou: Falha ao substituir');
  assert.equal(rows[3].bottomLabel, 'Último OCR falhou: PDF inválido');
  assert.equal(rows[4].bottomLabel, 'Último OCR falhou: PDF inválido');
});
test('buildStatusCard_ renders Open link and direct-open copy for created_elsewhere with result_id, and omits link without result_id', () => {
  for (const [locale, expectedWithLink, expectedFallback] of [
    ['en', /Open it directly below/i, /Check My Drive/i],
    ['pt-BR', /Abra o arquivo diretamente abaixo/i, /Verifique o Meu Drive/i],
  ]) {
    const h = createHarness();
    h.propsStore.OCR_UI_LANG = locale;
    h.propsStore.OCR_JOBS = JSON.stringify([
      {
        jobId: 'j_ce_with_id',
        fileId: 'SRC_1',
        title: 'ScanWithId.pdf',
        action: 'flatten',
        status: 'error',
        error: 'created_elsewhere',
        result_id: 'COPY_FILE_42',
        finishedAt: Date.now() - 30_000,
      },
      {
        jobId: 'j_ce_no_id',
        fileId: 'SRC_2',
        title: 'ScanNoId.pdf',
        action: 'flatten',
        status: 'error',
        error: 'created_elsewhere',
        finishedAt: Date.now() - 10_000,
      },
    ]);
    const card = h.ctx.buildStatusCard_();
    const recentSection = card.sections.find((s) => s.widgets.some((w) => w.type === 'TextParagraph' && /ScanWithId\.pdf/.test(w.text)));
    assert.ok(recentSection, `expected recent jobs section for ${locale}`);

    const withIdParagraph = recentSection.widgets.find((w) => w.type === 'TextParagraph' && /ScanWithId\.pdf/.test(w.text));
    assert.match(withIdParagraph.text, expectedWithLink, `expected direct-open copy for ${locale}`);

    const noIdParagraph = recentSection.widgets.find((w) => w.type === 'TextParagraph' && /ScanNoId\.pdf/.test(w.text));
    assert.match(noIdParagraph.text, expectedFallback, `expected fallback copy for ${locale}`);

    const openButtons = recentSection.widgets.filter((w) => w.type === 'TextButton' && w.openLink);
    assert.equal(openButtons.length, 1, `expected exactly one Open link button for ${locale}`);
    assert.equal(openButtons[0].openLink.url, 'https://drive.google.com/file/d/COPY_FILE_42/view');
    assert.match(openButtons[0].text, /ScanWithId/);
  }
});

test('buildDriveCard_ demotes primary Start OCR and promoted Flatten buttons to TEXT when activeJobCount >= maxActiveJobs', () => {
  const now = Date.now();
  const makeTwoActiveJobs = () => [
    { jobId: 'act_1', fileId: 'OTHER_1', title: 'Other1.pdf', action: 'replace', startedAt: now - 5_000 },
    { jobId: 'act_2', fileId: 'OTHER_2', title: 'Other2.pdf', action: 'replace', startedAt: now - 4_000 },
  ];

  // 1. Start OCR demoted to TEXT at full capacity (2 of 2)
  const hStartFull = createHarness();
  hStartFull.scriptCache.set('OCR_SERVER_HEALTH', JSON.stringify({ languages: ['por', 'eng'], maxActiveJobs: 2 }));
  hStartFull.propsStore.OCR_JOBS = JSON.stringify(makeTwoActiveJobs());
  const startFullCard = hStartFull.ctx.buildDriveCard_([
    { id: 'NEW_1', title: 'New.pdf', mimeType: 'application/pdf', addonHasFileScopePermission: false },
  ]);
  const startFullButtons = startFullCard.sections.flatMap((s) => s.widgets).filter((w) => w.type === 'TextButton');
  const startBtnFull = startFullButtons.find((b) => b.action && b.action.functionName === 'onOcrStart');
  assert.ok(startBtnFull);
  assert.equal(startBtnFull.style, 'TEXT');
  const fullTexts = startFullCard.sections.flatMap((s) => s.widgets).filter((w) => w.type === 'TextParagraph').map((w) => w.text).join('\n');
  assert.match(fullTexts, /Up to 2 PDFs can run at once \(2 already running\)\. Wait for a running job to finish before starting another\./);

  // 2. Promoted Flatten demoted to TEXT at full capacity (2 of 2)
  const hFlatFull = createHarness({
    onDriveFetch() {
      return [200, { id: 'FLAT_1', name: 'Already.pdf', mimeType: 'application/pdf', md5Checksum: 'm1', appProperties: {} }];
    },
  });
  hFlatFull.scriptCache.set('OCR_SERVER_HEALTH', JSON.stringify({ languages: ['por', 'eng'], maxActiveJobs: 2 }));
  hFlatFull.propsStore.OCR_JOBS = JSON.stringify([
    ...makeTwoActiveJobs(),
    { jobId: 'err_1', fileId: 'FLAT_1', title: 'Already.pdf', action: 'replace', status: 'error', error: 'already_searchable', finishedAt: now - 10_000 },
  ]);
  const flatFullCard = hFlatFull.ctx.buildDriveCard_([
    { id: 'FLAT_1', title: 'Already.pdf', mimeType: 'application/pdf', addonHasFileScopePermission: true },
  ]);
  const flatBtnFull = flatFullCard.sections.flatMap((s) => s.widgets).find((w) => w.type === 'TextButton' && w.action && w.action.functionName === 'onOcrFlatten');
  assert.ok(flatBtnFull);
  assert.equal(flatBtnFull.style, 'TEXT');

  // 3. Under capacity (1 of 2): Start OCR stays FILLED
  const hUnder = createHarness();
  hUnder.scriptCache.set('OCR_SERVER_HEALTH', JSON.stringify({ languages: ['por', 'eng'], maxActiveJobs: 2 }));
  hUnder.propsStore.OCR_JOBS = JSON.stringify([makeTwoActiveJobs()[0]]);
  const underCard = hUnder.ctx.buildDriveCard_([
    { id: 'NEW_1', title: 'New.pdf', mimeType: 'application/pdf', addonHasFileScopePermission: false },
  ]);
  const startBtnUnder = underCard.sections.flatMap((s) => s.widgets).find((w) => w.type === 'TextButton' && w.action && w.action.functionName === 'onOcrStart');
  assert.ok(startBtnUnder);
  assert.equal(startBtnUnder.style, 'FILLED');
});

test('runAction_ gates requestFileScope when active capacity is full and unblocks after syncActiveJobs_ clears finished jobs', () => {
  const now = Date.now();
  const ungrantedItem = { id: 'UNGRANTED_1', title: 'Locked.pdf', mimeType: 'application/pdf', addonHasFileScopePermission: false };

  // 1. Active slots still full after syncActiveJobs_: skip requestFileScope, do not save pending, push status card with active-limit notice
  let statusPollsFull = 0;
  const hFull = createHarness({
    onFetch(url) {
      if (url.endsWith('/jobs/status')) {
        statusPollsFull++;
        return [200, {
          jobs: {
            act_1: { status: 'running', stage: 'ocr', pages_done: 1, pages_total: 4 },
            act_2: { status: 'queued', action: 'replace', queue_pos: 1 },
          },
        }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  hFull.scriptCache.set('OCR_SERVER_HEALTH', JSON.stringify({ languages: ['por', 'eng'], maxActiveJobs: 2 }));
  hFull.propsStore.OCR_JOBS = JSON.stringify([
    { jobId: 'act_1', fileId: 'OTHER_1', title: 'Other1.pdf', action: 'replace', startedAt: now - 5_000 },
    { jobId: 'act_2', fileId: 'OTHER_2', title: 'Other2.pdf', action: 'replace', startedAt: now - 4_000 },
  ]);
  const resFull = hFull.ctx.onOcrStart({ drive: { selectedItems: [ungrantedItem] } });
  assert.equal(statusPollsFull, 1, 'should sync once and reuse synced state in buildStatusCard_');
  assert.equal(resFull.requestedFileScopes, undefined, 'must not trigger requestFileScope when full');
  assert.equal(hFull.propsStore.OCR_PENDING, undefined, 'must not save pending queue when blocked on capacity');
  assert.ok(resFull.navigation && resFull.navigation.op === 'pushCard' && resFull.navigation.card, 'should push status card');
  assert.equal(resFull.navigation.card.header.title, 'OCR status');
  const noticeText = resFull.navigation.card.sections[0].widgets[0].text;
  assert.match(noticeText, /Active job limit reached \(2 of 2 running\)/);

  // 2. Local cache looked full (2 of 2), but syncActiveJobs_ sees 1 finished -> proceed to requestFileScope
  let statusPollsStale = 0;
  const hStale = createHarness({
    onFetch(url) {
      if (url.endsWith('/jobs/status')) {
        statusPollsStale++;
        return [200, {
          jobs: {
            act_1: { status: 'done', action: 'replace', result_id: 'OTHER_1', pages: 3, run_s: 4.2 },
            act_2: { status: 'running', stage: 'ocr', pages_done: 1, pages_total: 4 },
          },
        }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  hStale.scriptCache.set('OCR_SERVER_HEALTH', JSON.stringify({ languages: ['por', 'eng'], maxActiveJobs: 2 }));
  hStale.propsStore.OCR_JOBS = JSON.stringify([
    { jobId: 'act_1', fileId: 'OTHER_1', title: 'Other1.pdf', action: 'replace', startedAt: now - 15_000 },
    { jobId: 'act_2', fileId: 'OTHER_2', title: 'Other2.pdf', action: 'replace', startedAt: now - 4_000 },
  ]);
  const resStale = hStale.ctx.onOcrStart({ drive: { selectedItems: [ungrantedItem] } });
  assert.equal(statusPollsStale, 1);
  assert.deepEqual(resStale.requestedFileScopes, ['UNGRANTED_1']);
  const savedPending = JSON.parse(hStale.propsStore.OCR_PENDING);
  assert.deepEqual(savedPending.ids, ['UNGRANTED_1']);

  // 3. Mixed batch (1 eligible + 1 need_access) fills the last slot (1 prior + 1 started = 2): skips requestFileScope and pushes status card with notice
  let polledIds = null;
  const hMixed = createHarness({
    onDriveFetch() {
      return [200, { id: 'GRANTED_1', name: 'Ready.pdf', mimeType: 'application/pdf', md5Checksum: 'm1', appProperties: {} }];
    },
    onFetch(url, params) {
      if (url.endsWith('/jobs/batch')) {
        return [200, { results: [{ fileId: 'GRANTED_1', http: 202, jobId: 'new_2' }], queued: 1 }];
      }
      if (url.endsWith('/jobs/status')) {
        polledIds = JSON.parse(params.payload).jobIds;
        return [200, { jobs: { act_1: { status: 'running', stage: 'ocr', pages_done: 1, pages_total: 2 } } }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  hMixed.scriptCache.set('OCR_SERVER_HEALTH', JSON.stringify({ languages: ['por', 'eng'], maxActiveJobs: 2 }));
  hMixed.propsStore.OCR_JOBS = JSON.stringify([
    { jobId: 'act_1', fileId: 'OTHER_1', title: 'Other1.pdf', action: 'replace', startedAt: now - 5_000 },
  ]);
  const resMixed = hMixed.ctx.onOcrStart({
    drive: {
      selectedItems: [
        { id: 'GRANTED_1', title: 'Ready.pdf', mimeType: 'application/pdf', addonHasFileScopePermission: true },
        ungrantedItem,
      ],
    },
  });
  assert.deepEqual(polledIds, ['act_1'], 'should poll only prior active job and skip newly created job');
  assert.equal(resMixed.requestedFileScopes, undefined);
  assert.equal(hMixed.propsStore.OCR_PENDING, undefined);
  assert.ok(resMixed.navigation && resMixed.navigation.op === 'pushCard' && resMixed.navigation.card);
  assert.match(resMixed.navigation.card.sections[0].widgets[0].text, /Active job limit reached \(2 of 2 running\)/);
});

test('getUiLang_ memoizes OCR_UI_LANG per execution across card renders, onUiLangChange, explicit lang overrides, and resetUiLangCache_', () => {
  function countUiLangGets(h) {
    return h.stats.propGetKeys.filter((k) => k === 'OCR_UI_LANG').length;
  }
  function makePdfs(n) {
    return Array.from({ length: n }, (_, i) => pdfItem('f' + i, 'Scan_' + i + '.pdf', true));
  }
  function makeFailedJobs(n, now) {
    return Array.from({ length: n }, (_, i) => ({
      jobId: 'j-err-' + i,
      fileId: 'f' + i,
      title: 'Scan_' + i + '.pdf',
      action: 'replace',
      status: 'error',
      error: 'already_searchable',
      finishedAt: now - 60000,
    }));
  }
  function makeStatusJobs(n, now) {
    return Array.from({ length: n }, (_, i) => ({
      jobId: 'j-done-' + i,
      fileId: 'f' + i,
      title: 'Doc_' + i + '.pdf',
      action: 'replace',
      status: 'done',
      pages: 4,
      run_s: 12,
      result_id: 'f' + i,
      finishedAt: now - 60000,
    }));
  }

  // Homepage (0 jobs): at most 1 OCR_UI_LANG read
  const hHome = createHarness({ initialProps: { OCR_UI_LANG: 'pt-BR' } });
  const homeCard = hHome.ctx.buildHomepageCard_();
  assert.equal(homeCard.header.title, 'OCR para Drive');
  assert.equal(countUiLangGets(hHome), 1);

  // Drive card (1, 5, 10 ready PDFs): at most 1 OCR_UI_LANG read each
  for (const count of [1, 5, 10]) {
    const hDrive = createHarness({ initialProps: { OCR_UI_LANG: 'en' } });
    const card = hDrive.ctx.buildDriveCard_(makePdfs(count));
    assert.equal(card.header.title, 'OCR for Drive');
    assert.equal(countUiLangGets(hDrive), 1, `expected 1 OCR_UI_LANG read for ${count} ready PDFs`);
  }

  // Drive card (10 failed jobs): at most 1 OCR_UI_LANG read
  const now = 1700000000000;
  const hDriveFailed = createHarness({
    nowMs: now,
    initialProps: {
      OCR_UI_LANG: 'pt-BR',
      OCR_JOBS: JSON.stringify(makeFailedJobs(10, now)),
    },
  });
  const failedCard = hDriveFailed.ctx.buildDriveCard_(makePdfs(10));
  assert.equal(failedCard.header.title, 'OCR para Drive');
  assert.equal(countUiLangGets(hDriveFailed), 1);

  // Status card (1, 5, 10 jobs): at most 1 OCR_UI_LANG read each
  for (const count of [1, 5, 10]) {
    const hStatus = createHarness({
      nowMs: now,
      initialProps: {
        OCR_UI_LANG: 'pt-BR',
        OCR_JOBS: JSON.stringify(makeStatusJobs(count, now)),
      },
    });
    const statusCard = hStatus.ctx.buildStatusCard_();
    assert.equal(statusCard.header.title, 'Status do OCR');
    assert.equal(countUiLangGets(hStatus), 1, `expected 1 OCR_UI_LANG read for ${count} status jobs`);
  }

  // onUiLangChange updates OCR_UI_LANG and cache in place: 0 OCR_UI_LANG reads after setUiLang_()
  const hSwitch = createHarness({ initialProps: { OCR_UI_LANG: 'en' } });
  const toPt = hSwitch.ctx.onUiLangChange({
    commonEventObject: { formInputs: { ui_lang: { stringInputs: { value: ['pt-BR'] } } } },
  });
  assert.equal(hSwitch.propsStore.OCR_UI_LANG, 'pt-BR');
  assert.equal(toPt.navigation.card.header.title, 'OCR para Drive');
  assert.equal(countUiLangGets(hSwitch), 0);

  const toEn = hSwitch.ctx.onUiLangChange({
    commonEventObject: { formInputs: { ui_lang: { stringInputs: { value: ['en'] } } } },
  });
  assert.equal(hSwitch.propsStore.OCR_UI_LANG, 'en');
  assert.equal(toEn.navigation.card.header.title, 'OCR for Drive');
  assert.equal(countUiLangGets(hSwitch), 0);

  // Explicit lang overrides bypass getUiLang_() with 0 OCR_UI_LANG reads
  const hExplicit = createHarness({ initialProps: { OCR_UI_LANG: 'en' } });
  assert.equal(hExplicit.ctx.msg_('pt-BR').app_title, 'OCR para Drive');
  assert.equal(hExplicit.ctx.t_('app_title', null, 'pt-BR'), 'OCR para Drive');
  assert.equal(hExplicit.ctx.plural_(2, 'activity_active_one', 'activity_active_other', null, 'pt-BR'), '2 tarefas ativas');
  assert.equal(hExplicit.ctx.getLangName_('por', 'pt-BR'), 'Português');
  assert.equal(hExplicit.ctx.getActionLabel_('flatten', 'pt-BR'), 'Cópia pesquisável');
  assert.equal(countUiLangGets(hExplicit), 0);

  // resetUiLangCache_() clears cached value so direct propsStore mutation is re-read
  const hReset = createHarness({ initialProps: { OCR_UI_LANG: 'en' } });
  assert.equal(hReset.ctx.getUiLang_(), 'en');
  assert.equal(countUiLangGets(hReset), 1);
  hReset.propsStore.OCR_UI_LANG = 'pt-BR';
  assert.equal(hReset.ctx.getUiLang_(), 'en');
  assert.equal(countUiLangGets(hReset), 1);
  hReset.ctx.resetUiLangCache_();
  assert.equal(hReset.ctx.getUiLang_(), 'pt-BR');
  assert.equal(countUiLangGets(hReset), 2);
});

test('isOurResultMeta_ validates OCR ownership metadata across match, mismatch, missing fields, and null input', () => {
  const { ctx } = createHarness();
  assert.equal(
    ctx.isOurResultMeta_({
      md5Checksum: 'md5_match',
      appProperties: { ocrPrevRev: 'rev_1', ocrMd5: 'md5_match' },
    }),
    true
  );
  assert.equal(
    ctx.isOurResultMeta_({
      md5Checksum: 'md5_edited',
      appProperties: { ocrPrevRev: 'rev_1', ocrMd5: 'md5_match' },
    }),
    false
  );
  assert.equal(
    ctx.isOurResultMeta_({
      md5Checksum: 'md5_match',
      appProperties: { ocrMd5: 'md5_match' },
    }),
    false
  );
  assert.equal(
    ctx.isOurResultMeta_({
      md5Checksum: 'md5_match',
      appProperties: { ocrPrevRev: 'rev_1' },
    }),
    false
  );
  assert.equal(
    ctx.isOurResultMeta_({
      md5Checksum: '',
      appProperties: { ocrPrevRev: 'rev_1', ocrMd5: '' },
    }),
    false
  );
  assert.equal(ctx.isOurResultMeta_({ md5Checksum: 'md5_match' }), false);
  assert.equal(ctx.isOurResultMeta_({}), false);
  assert.equal(ctx.isOurResultMeta_(null), false);
  assert.equal(ctx.isOurResultMeta_(undefined), false);
});

test('resolveOurResults_ handles dual prefetch precedence, shouldFetch=false, startedIds, syncUnreachable, and sparse items', () => {
  const fetchedIds = [];
  const { ctx, stats } = createHarness({
    forbidSerialDriveGet: true,
    onDriveFetch(req) {
      const m = req.url.match(/\/drive\/v3\/files\/([^?]+)/);
      const id = m ? decodeURIComponent(m[1]) : '';
      fetchedIds.push(id);
      if (id === 'pdf_fetch_true' || id === 'pdf_active_replace') {
        return [200, { md5Checksum: 'm1', appProperties: { ocrPrevRev: 'r1', ocrMd5: 'm1' } }];
      }
      return [200, { md5Checksum: 'm0', appProperties: {} }];
    },
  });

  const basePrefetch = { pdf_shared: false, pdf_base_only: true };
  const overridePrefetch = { pdf_shared: true, pdf_override_only: false };
  const items = [
    null,
    undefined,
    { id: 'pdf_shared', mimeType: 'application/pdf', addonHasFileScopePermission: true },
    { id: 'pdf_started', mimeType: 'application/pdf', addonHasFileScopePermission: true },
    { id: 'pdf_no_perm', mimeType: 'application/pdf', addonHasFileScopePermission: false },
    { id: 'doc_1', mimeType: 'application/vnd.google-apps.document', addonHasFileScopePermission: true },
    { id: 'pdf_fetch_true', mimeType: 'application/pdf', addonHasFileScopePermission: true },
    { id: 'pdf_fetch_true', mimeType: 'application/pdf', addonHasFileScopePermission: true },
    { id: 'pdf_active_replace', mimeType: 'application/pdf', addonHasFileScopePermission: true },
    { id: 'pdf_active_revert', mimeType: 'application/pdf', addonHasFileScopePermission: true },
  ];
  const activeFiles = {
    pdf_active_replace: { replace: true },
    pdf_active_revert: { revert: true },
  };

  // 1. shouldFetch: false (flatten) merges prefetched maps in order without calling UrlFetchApp.fetchAll or mutating inputs.
  const flatRes = ctx.resolveOurResults_(items, activeFiles, {
    prefetched: [basePrefetch, null, overridePrefetch],
    shouldFetch: false,
  });
  assert.equal(stats.fetchAllCalls, 0);
  assert.deepEqual(Object.assign({}, flatRes), {
    pdf_shared: true,
    pdf_base_only: true,
    pdf_override_only: false,
  });
  flatRes.pdf_mutated = true;
  assert.equal(Object.prototype.hasOwnProperty.call(basePrefetch, 'pdf_mutated'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(overridePrefetch, 'pdf_mutated'), false);
  assert.equal(basePrefetch.pdf_shared, false);

  // 2. syncUnreachable: false excludes startedIds, active replace, active revert, non-PDF, unpermitted, and prefetched IDs.
  fetchedIds.length = 0;
  const normalRes = ctx.resolveOurResults_(items, activeFiles, {
    prefetched: [basePrefetch, overridePrefetch],
    startedIds: { pdf_started: 'replace' },
    syncUnreachable: false,
  });
  assert.equal(stats.fetchAllCalls, 1);
  assert.deepEqual(fetchedIds, ['pdf_fetch_true']);
  assert.deepEqual(Object.assign({}, normalRes), {
    pdf_shared: true,
    pdf_base_only: true,
    pdf_override_only: false,
    pdf_fetch_true: true,
  });

  // 3. syncUnreachable: true fetches active replace alongside eligible PDFs, while still excluding active revert and startedIds.
  fetchedIds.length = 0;
  const unreachableRes = ctx.resolveOurResults_(items, activeFiles, {
    prefetched: [basePrefetch, overridePrefetch],
    startedIds: { pdf_started: 'replace' },
    syncUnreachable: true,
  });
  assert.equal(stats.fetchAllCalls, 2);
  assert.deepEqual(fetchedIds, ['pdf_fetch_true', 'pdf_active_replace']);
  assert.deepEqual(Object.assign({}, unreachableRes), {
    pdf_shared: true,
    pdf_base_only: true,
    pdf_override_only: false,
    pdf_fetch_true: true,
    pdf_active_replace: true,
  });
});

test('onDriveItemsSelected, onOcrContinue, and runAction_ reuse resolvedSelection in <=2 fetchAll waves for 10 shortcuts', () => {
  function buildShortcutFixture(count) {
    const items = [];
    const driveFiles = {};
    const pendingEntries = [];
    for (let i = 1; i <= count; i++) {
      const scId = `sc_${i}`;
      const pdfId = `pdf_${i}`;
      items.push({
        id: scId,
        title: `Shortcut_${i}.pdf`,
        mimeType: 'application/vnd.google-apps.shortcut',
        addonHasFileScopePermission: true,
      });
      driveFiles[scId] = {
        id: scId,
        name: `Shortcut_${i}.pdf`,
        mimeType: 'application/vnd.google-apps.shortcut',
        shortcutDetails: { targetId: pdfId, targetMimeType: 'application/pdf' },
      };
      driveFiles[pdfId] = {
        id: pdfId,
        name: `Target_${i}.pdf`,
        mimeType: 'application/pdf',
        md5Checksum: `md5_${i}`,
        appProperties: {},
      };
      pendingEntries.push({ id: scId, title: `Shortcut_${i}.pdf`, source: 'selection' });
    }
    return {
      items,
      driveFiles,
      pendingJson: JSON.stringify({
        entries: pendingEntries,
        action: 'replace',
        lang: 'por+eng',
        t: 1700000000000,
      }),
    };
  }

  // 1. onDriveItemsSelected with pending queue and 10 granted shortcuts -> 2 waves, 20 Drive GETs
  const f1 = buildShortcutFixture(10);
  let submitted1 = [];
  const h1 = createHarness({
    initialProps: { OCR_PENDING: f1.pendingJson },
    driveFiles: f1.driveFiles,
    onFetch(url, params) {
      if (url.endsWith('/jobs/batch')) {
        const batchItems = JSON.parse(params.payload).items;
        submitted1 = batchItems.slice();
        return [200, {
          results: batchItems.map((it) => ({ fileId: it.fileId, http: 202, jobId: 'job_' + it.fileId })),
        }];
      }
      if (url.endsWith('/health')) return [200, { languages: ['por', 'eng'], max_active_jobs: 2 }];
      throw new Error('Unexpected URL: ' + url);
    },
  });
  h1.ctx.onDriveItemsSelected({ drive: { selectedItems: f1.items } });
  assert.equal(h1.stats.fetchAllCalls, 2, 'onDriveItemsSelected must issue exactly 2 fetchAll waves');
  assert.deepEqual(h1.stats.fetchAllBatchSizes, [10, 10], 'onDriveItemsSelected must issue 20 Drive v3 GETs');
  assert.equal(submitted1.length, 10);
  assert.equal(h1.propsStore.OCR_PENDING, undefined);

  // 2. onOcrContinue draining queue with 10 granted shortcuts -> 2 waves, 20 Drive GETs
  const f2 = buildShortcutFixture(10);
  let submitted2 = [];
  const h2 = createHarness({
    initialProps: { OCR_PENDING: f2.pendingJson },
    driveFiles: f2.driveFiles,
    onFetch(url, params) {
      if (url.endsWith('/jobs/batch')) {
        const batchItems = JSON.parse(params.payload).items;
        submitted2 = batchItems.slice();
        return [200, {
          results: batchItems.map((it) => ({ fileId: it.fileId, http: 202, jobId: 'job_' + it.fileId })),
        }];
      }
      if (url.endsWith('/health')) return [200, { languages: ['por', 'eng'], max_active_jobs: 2 }];
      throw new Error('Unexpected URL: ' + url);
    },
  });
  const contRes = h2.ctx.onOcrContinue({ drive: { selectedItems: f2.items } });
  assert.equal(contRes.navigation.op, 'updateCard');
  assert.equal(h2.stats.fetchAllCalls, 2, 'onOcrContinue must issue exactly 2 fetchAll waves');
  assert.deepEqual(h2.stats.fetchAllBatchSizes, [10, 10], 'onOcrContinue must issue 20 Drive v3 GETs');
  assert.equal(submitted2.length, 10);
  assert.equal(h2.propsStore.OCR_PENDING, undefined);

  // 3. runAction_ on batch start failure with 10 granted shortcuts -> 2 waves, 20 Drive GETs
  const f3 = buildShortcutFixture(10);
  const h3 = createHarness({
    driveFiles: f3.driveFiles,
    onFetch(url) {
      if (url.endsWith('/jobs/batch')) return [503, { error: 'queue_full' }];
      if (url.endsWith('/health')) return [200, { languages: ['por', 'eng'], max_active_jobs: 2 }];
      throw new Error('Unexpected URL: ' + url);
    },
  });
  const failRes = h3.ctx.onOcrStart({ drive: { selectedItems: f3.items } });
  assert.equal(failRes.navigation.op, 'updateCard');
  assert.equal(h3.stats.fetchAllCalls, 2, 'runAction_ batch failure must issue exactly 2 fetchAll waves');
  assert.deepEqual(h3.stats.fetchAllBatchSizes, [10, 10], 'runAction_ batch failure must issue 20 Drive v3 GETs');
  assert.match(failRes.navigation.card.sections[0].widgets[0].text, /queue is full/i);
});

test('buildDriveCard_ and renderCurrentCard_ fall back to resolveSelectedItems_ when resolvedSelection is omitted or null, and preserve 401 reauth', () => {
  const shortcutItem = {
    id: 'sc_fb',
    title: 'Fallback.pdf',
    mimeType: 'application/vnd.google-apps.shortcut',
    addonHasFileScopePermission: true,
  };
  const driveFiles = {
    sc_fb: {
      id: 'sc_fb',
      name: 'Fallback.pdf',
      mimeType: 'application/vnd.google-apps.shortcut',
      shortcutDetails: { targetId: 'pdf_fb', targetMimeType: 'application/pdf' },
    },
    pdf_fb: {
      id: 'pdf_fb',
      name: 'TargetFallback.pdf',
      mimeType: 'application/pdf',
      md5Checksum: 'm_fb',
      appProperties: {},
    },
  };

  // Early return from reconcilePendingQueue_ sets resolvedSelection to null
  const hEarly = createHarness({ driveFiles });
  const recEmpty = hEarly.ctx.reconcilePendingQueue_([shortcutItem]);
  assert.equal(recEmpty.resolvedSelection, null);
  assert.equal(hEarly.stats.fetchAllCalls, 0);

  // buildDriveCard_ without resolvedSelection resolves once (2 waves: Wave 1 batches shortcut + cold /health, Wave 2 resolves target)
  hEarly.ctx.buildDriveCard_([shortcutItem]);
  assert.equal(hEarly.stats.fetchAllCalls, 2);
  assert.deepEqual(hEarly.stats.fetchAllBatchSizes, [2, 1]);

  // renderCurrentCard_ with explicit null resolvedSelection resolves once (2 waves: Wave 1 batches shortcut + cold /health, Wave 2 resolves target)
  const hRender = createHarness({ driveFiles });
  hRender.ctx.renderCurrentCard_([shortcutItem], [], {}, [], 'replace', null, null);
  assert.equal(hRender.stats.fetchAllCalls, 2);
  assert.deepEqual(hRender.stats.fetchAllBatchSizes, [2, 1]);

  // 401 auth failure in resolveSelectedItems_ returns reauth card before buildDriveCard_
  const pendingJson = JSON.stringify({
    entries: [{ id: 'sc_fb', title: 'Fallback.pdf', source: 'selection' }],
    action: 'replace',
    lang: 'por+eng',
    t: 1700000000000,
  });
  const hAuthSelect = createHarness({
    initialProps: { OCR_PENDING: pendingJson },
    onDriveFetch() { return [401, { error: 'unauthorized' }]; },
  });
  const authSelectCard = hAuthSelect.ctx.onDriveItemsSelected({ drive: { selectedItems: [shortcutItem] } });
  assert.equal(hAuthSelect.stats.fetchAllCalls, 1);
  assert.equal(authSelectCard.header.title, hAuthSelect.ctx.t_('reauth_title'));

  const hAuthCont = createHarness({
    initialProps: { OCR_PENDING: pendingJson },
    onDriveFetch() { return [401, { error: 'unauthorized' }]; },
  });
  const authContRes = hAuthCont.ctx.onOcrContinue({ drive: { selectedItems: [shortcutItem] } });
  assert.equal(authContRes.navigation.op, 'pushCard');
  assert.equal(authContRes.navigation.card.header.title, hAuthCont.ctx.t_('reauth_title'));
  assert.equal(hAuthCont.stats.fetchAllCalls, 1);

  const hAuthStart = createHarness({
    onDriveFetch() { return [401, { error: 'unauthorized' }]; },
  });
  const authStartRes = hAuthStart.ctx.onOcrStart({ drive: { selectedItems: [shortcutItem] } });
  assert.equal(authStartRes.navigation.op, 'pushCard');
  assert.equal(authStartRes.navigation.card.header.title, hAuthStart.ctx.t_('reauth_title'));
  assert.equal(hAuthStart.stats.fetchAllCalls, 1);
});

test('buildDriveCard_ batches Drive metadata, POST /jobs/status, and cold GET /health into 1 wave without shortcuts and 2 waves with shortcuts', () => {
  const now = 1_700_000_000_000;
  const FakeDate = { now: () => now };

  // Case 1: No shortcuts -> 1 fetchAll wave total (2 Drive metadata GETs + 1 POST /jobs/status + 1 cold GET /health = 4 requests), 0 serial fetchCalls
  const hDirect = createHarness({
    forbidSerialDriveGet: true,
    Date: FakeDate,
    ocrUrl: 'https://ocr.example.test',
    initialProps: {
      OCR_JOBS: JSON.stringify([
        { jobId: 'job_active_1', fileId: 'pdf_1', title: 'One.pdf', action: 'replace', startedAt: now - 5000 },
      ]),
    },
    driveFiles: {
      pdf_1: { md5Checksum: 'm1', appProperties: { ocrPrevRev: 'rev1', ocrMd5: 'm1' } },
      pdf_2: { md5Checksum: 'm2', appProperties: {} },
    },
    onHealth() {
      return [200, { ok: true, languages: ['por', 'eng', 'fra'], max_active_jobs: 4 }];
    },
    onFetch(url) {
      if (url.endsWith('/jobs/status')) {
        return [200, { jobs: { job_active_1: { status: 'done', action: 'replace', pages: 2, run_s: 1.5 } } }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  const cardDirect = hDirect.ctx.buildDriveCard_([
    pdfItem('pdf_1', 'One.pdf', true),
    pdfItem('pdf_2', 'Two.pdf', true),
  ]);
  assert.equal(hDirect.stats.fetchAllCalls, 1, 'no-shortcut buildDriveCard_ must complete in 1 fetchAll wave');
  assert.deepEqual(hDirect.stats.fetchAllBatchSizes, [4]);
  assert.equal(hDirect.stats.fetchCalls.length, 0, 'no serial fetch calls expected');
  assert.equal(hDirect.stats.tokenCalls, 1, 'must reuse a single OAuth token');
  const directRows = cardDirect.sections[0].widgets.filter((w) => w.type === 'DecoratedText');
  assert.equal(directRows[0].bottomLabel, 'OCR done, can be reverted');
  assert.equal(directRows[1].bottomLabel, 'Ready');

  // Case 2: With a granted shortcut + direct PDF + active job + cold /health -> 2 fetchAll waves total
  const hShortcut = createHarness({
    forbidSerialDriveGet: true,
    Date: FakeDate,
    ocrUrl: 'https://ocr.example.test',
    initialProps: {
      OCR_JOBS: JSON.stringify([
        { jobId: 'job_sc_1', fileId: 'pdf_target', title: 'Target.pdf', action: 'replace', startedAt: now - 5000 },
      ]),
    },
    driveFiles: {
      sc_1: {
        id: 'sc_1',
        name: 'Shortcut.pdf',
        mimeType: 'application/vnd.google-apps.shortcut',
        shortcutDetails: { targetId: 'pdf_target', targetMimeType: 'application/pdf' },
      },
      pdf_target: {
        id: 'pdf_target',
        name: 'Target.pdf',
        mimeType: 'application/pdf',
        md5Checksum: 'mt',
        appProperties: { ocrPrevRev: 'r1', ocrMd5: 'mt' },
      },
      pdf_plain: { md5Checksum: 'mp', appProperties: {} },
    },
    onHealth() {
      return [200, { ok: true, languages: ['por', 'eng'], max_active_jobs: 3 }];
    },
    onFetch(url) {
      if (url.endsWith('/jobs/status')) {
        return [200, { jobs: { job_sc_1: { status: 'done', action: 'replace', pages: 1, run_s: 1.0 } } }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  const cardShortcut = hShortcut.ctx.buildDriveCard_([
    { id: 'sc_1', title: 'Shortcut.pdf', mimeType: 'application/vnd.google-apps.shortcut', addonHasFileScopePermission: true },
    pdfItem('pdf_plain', 'Plain.pdf', true),
  ]);
  assert.equal(hShortcut.stats.fetchAllCalls, 2, 'shortcut buildDriveCard_ must complete in 2 fetchAll waves');
  // Wave 1: 1 shortcut + 1 direct PDF ourResults + 1 POST /jobs/status + 1 cold GET /health = 4; Wave 2: 1 target lookup
  assert.deepEqual(hShortcut.stats.fetchAllBatchSizes, [4, 1]);
  assert.equal(hShortcut.stats.fetchCalls.length, 0);
  const scRows = cardShortcut.sections[0].widgets.filter((w) => w.type === 'DecoratedText');
  assert.equal(scRows[0].bottomLabel, 'OCR done, can be reverted');
  assert.equal(scRows[1].bottomLabel, 'Ready');
});

test('runAction_ batches metadata with POST /jobs/status and issues 0 duplicate status polls when returning status or Drive cards', () => {
  const now = 1_700_000_000_000;
  const FakeDate = { now: () => now };

  // Case 1: Transition to buildStatusCard_ with active job on selected file + another active job on unrelated file
  let statusPolls1 = 0;
  const hStatus = createHarness({
    forbidSerialDriveGet: true,
    Date: FakeDate,
    ocrUrl: 'https://ocr.example.test',
    initialProps: {
      OCR_JOBS: JSON.stringify([
        { jobId: 'job_finishing', fileId: 'f1', title: 'One.pdf', action: 'replace', startedAt: now - 5000 },
        { jobId: 'job_other', fileId: 'f_other', title: 'Other.pdf', action: 'replace', startedAt: now - 4000 },
      ]),
    },
    driveFiles: {
      f1: { md5Checksum: 'm1', appProperties: {} },
      f2: { md5Checksum: 'm2', appProperties: {} },
    },
    onFetch(url, params) {
      if (url.endsWith('/jobs/status')) {
        statusPolls1++;
        return [200, {
          jobs: {
            job_finishing: { status: 'error', action: 'replace', error: 'ocr_timeout' },
            job_other: { status: 'running', stage: 'ocr', pages_done: 1, pages_total: 2, run_s: 5 },
          },
        }];
      }
      if (url.endsWith('/jobs/batch')) {
        const body = JSON.parse(params.payload);
        return [200, {
          results: body.items.map((it, idx) => ({ fileId: it.fileId, http: 202, status: 'queued', jobId: `new_${idx + 1}` })),
          queued: body.items.length,
        }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  const statusResp = hStatus.ctx.onOcrStart({
    drive: { selectedItems: [pdfItem('f1', 'One.pdf', true), pdfItem('f2', 'Two.pdf', true)] },
  });
  assert.equal(statusResp.navigation.op, 'pushCard');
  assert.equal(statusPolls1, 1, 'runAction_ -> buildStatusCard_ must issue at most 1 POST /jobs/status');
  // Wave 1 batched 2 Drive metadata GETs + 1 POST /jobs/status = 3 requests in 1 fetchAll call
  assert.equal(hStatus.stats.fetchAllCalls, 1);
  assert.deepEqual(hStatus.stats.fetchAllBatchSizes, [3]);
  // Only 1 serial fetch call: POST /jobs/batch
  assert.equal(hStatus.stats.fetchCalls.length, 1);
  assert.ok(hStatus.stats.fetchCalls[0].url.endsWith('/jobs/batch'));
  const statusTexts = allParagraphTexts(statusResp.navigation.card);
  assert.ok(statusTexts.some((t) => t.includes('<b>One.pdf</b><br>Queued \u00b7 OCR')));
  assert.ok(statusTexts.some((t) => t.includes('<b>Other.pdf</b><br>OCR page 1 of 2 (50%) \u00b7 5 s')));

  // Case 2: Transition to buildDriveCard_ on 503 failure with active job -> still at most 1 POST /jobs/status
  let statusPolls2 = 0;
  const hDrive = createHarness({
    forbidSerialDriveGet: true,
    Date: FakeDate,
    ocrUrl: 'https://ocr.example.test',
    initialProps: {
      OCR_JOBS: JSON.stringify([
        { jobId: 'job_finishing_2', fileId: 'f1', title: 'One.pdf', action: 'replace', startedAt: now - 5000 },
      ]),
    },
    driveFiles: {
      f1: { md5Checksum: 'm1', appProperties: {} },
    },
    onFetch(url) {
      if (url.endsWith('/jobs/status')) {
        statusPolls2++;
        return [200, { jobs: { job_finishing_2: { status: 'error', action: 'replace', error: 'ocr_timeout' } } }];
      }
      if (url.endsWith('/jobs/batch')) {
        return [503, { error: 'queue_full' }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  const driveResp = hDrive.ctx.onOcrStart({
    drive: { selectedItems: [pdfItem('f1', 'One.pdf', true)] },
  });
  assert.equal(driveResp.navigation.op, 'updateCard');
  assert.equal(statusPolls2, 1, 'runAction_ -> buildDriveCard_ must issue at most 1 POST /jobs/status');
  assert.equal(hDrive.stats.fetchAllCalls, 1);
  assert.deepEqual(hDrive.stats.fetchAllBatchSizes, [2]);
  assert.equal(hDrive.stats.fetchCalls.filter((c) => c.url.endsWith('/jobs/status')).length, 0);
});

test('reconcilePendingQueue_ combines disjoint selected permittedIds and recoveryEntries into 1 Drive fetchAll wave', () => {
  const now = 1_700_000_000_000;
  const FakeDate = { now: () => now };
  const pendingPayload = {
    entries: [
      { id: 'sel_1', title: 'Selected1.pdf', source: 'selection' },
      { id: 'sel_2', title: 'Selected2.pdf', source: 'selection' },
      { id: 'rec_1', title: 'Recovery1.pdf', source: 'recovery' },
      { id: 'rec_2', title: 'Recovery2.pdf', source: 'recovery' },
    ],
    action: 'replace',
    lang: 'por+eng',
    t: now,
  };
  let submittedIds = [];
  const h = createHarness({
    forbidSerialDriveGet: true,
    Date: FakeDate,
    ocrUrl: 'https://ocr.example.test',
    initialProps: { OCR_PENDING: JSON.stringify(pendingPayload) },
    driveFiles: {
      sel_1: { md5Checksum: 'ms1', appProperties: {} },
      sel_2: { md5Checksum: 'ms2', appProperties: {} },
      rec_1: { id: 'rec_1', name: 'Recovery1.pdf', mimeType: 'application/pdf', md5Checksum: 'mr1', appProperties: {} },
      rec_2: { id: 'rec_2', name: 'Recovery2.pdf', mimeType: 'application/pdf', md5Checksum: 'mr2', appProperties: {} },
    },
    onFetch(url, params) {
      if (url.endsWith('/jobs/batch')) {
        const body = JSON.parse(params.payload);
        submittedIds = body.items.map((it) => it.fileId);
        return [200, {
          results: body.items.map((it, idx) => ({ fileId: it.fileId, http: 202, status: 'queued', jobId: `comb_${idx + 1}` })),
          queued: body.items.length,
        }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  const rec = h.ctx.reconcilePendingQueue_([
    pdfItem('sel_1', 'Selected1.pdf', true),
    pdfItem('sel_2', 'Selected2.pdf', true),
  ]);
  assert.equal(h.stats.driveGetCalls, 0);
  assert.equal(h.stats.fetchAllCalls, 1, 'selected and recovery Drive lookups must run in 1 combined fetchAll wave');
  assert.deepEqual(h.stats.fetchAllBatchSizes, [4]);
  assert.deepEqual(submittedIds, ['sel_1', 'sel_2', 'rec_1', 'rec_2']);
  assert.equal(rec.counts.started, 4);
  assert.equal(h.propsStore.OCR_PENDING, undefined);
});

test('syncActiveJobs_ 404 fallback polls up to MAX_JOBS (10) endpoints in 1 fetchAll wave with 0 serial GETs', () => {
  const now = 1_700_000_000_000;
  const FakeDate = { now: () => now };
  const initialJobs = Array.from({ length: 10 }, (_, idx) => ({
    jobId: `legacy_job_${idx + 1}`,
    fileId: `file_${idx + 1}`,
    title: `Doc ${idx + 1}.pdf`,
    action: 'replace',
    startedAt: now - 5000,
  }));

  const h = createHarness({
    Date: FakeDate,
    ocrUrl: 'https://ocr.example.test',
    initialProps: { OCR_JOBS: JSON.stringify(initialJobs) },
    onFetch(url) {
      if (url.endsWith('/jobs/status')) return [404, { error: 'not found' }];
      const m = url.match(/\/jobs\/(legacy_job_\d+)$/);
      if (m) {
        const num = Number(m[1].split('_').pop());
        if (num <= 5) return [200, { status: 'done', action: 'replace', pages: num, run_s: 2.0 }];
        if (num <= 8) return [200, { status: 'running', stage: 'ocr', pages_done: 1, pages_total: 2, run_s: 3.0 }];
        return [404, { error: 'expired' }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  const sync = h.ctx.syncActiveJobs_();
  assert.equal(h.stats.fetchCalls.length, 1, 'only POST /jobs/status should use serial fetch');
  assert.ok(h.stats.fetchCalls[0].url.endsWith('/jobs/status'));
  assert.equal(h.stats.fetchAllCalls, 1, 'all 10 legacy /jobs/{id} polls must run in 1 fetchAll wave');
  assert.deepEqual(h.stats.fetchAllBatchSizes, [10]);

  const saved = JSON.parse(h.propsStore.OCR_JOBS);
  assert.equal(saved.filter((j) => j.status === 'done').length, 5);
  assert.equal(saved.filter((j) => j.status === 'expired').length, 2);
  assert.equal(Object.keys(sync.liveStates).length, 3);
  assert.equal(sync.unreachable, false);
});

test('mixed-host transport failure isolates unreachable OCR server so Drive v3 metadata still loads', () => {
  const now = 1_700_000_000_000;
  const FakeDate = { now: () => now };
  const batchUrls = [];

  const h = createHarness({
    forbidSerialDriveGet: true,
    Date: FakeDate,
    ocrUrl: 'https://ocr.example.test',
    initialProps: {
      OCR_JOBS: JSON.stringify([
        { jobId: 'job_unreach_1', fileId: 'f_rev', title: 'Revertible.pdf', action: 'replace', startedAt: now - 5000 },
      ]),
    },
    onFetchAll(reqs) {
      batchUrls.push(reqs.map((r) => r.url));
      if (reqs.some((r) => String(r.url).includes('ocr.example.test'))) {
        throw new Error('Address unavailable: https://ocr.example.test/jobs/status');
      }
      return reqs.map((req) => {
        if (String(req.url).includes('f_rev')) {
          return {
            getResponseCode() { return 200; },
            getContentText() { return JSON.stringify({ md5Checksum: 'm_rev', appProperties: { ocrPrevRev: 'rev1', ocrMd5: 'm_rev' } }); },
          };
        }
        return {
          getResponseCode() { return 200; },
          getContentText() { return JSON.stringify({ md5Checksum: 'm_new', appProperties: {} }); },
        };
      });
    },
  });

  const card = h.ctx.buildDriveCard_([
    pdfItem('f_rev', 'Revertible.pdf', true),
    pdfItem('f_new', 'Fresh.pdf', true),
  ]);

  // 1 mixed-host batch (throws) -> 2 host-separated retries (Drive succeeds, OCR throws)
  assert.equal(h.stats.fetchAllCalls, 3);
  assert.equal(batchUrls[0].length, 4, 'initial mixed-host batch contains 2 Drive + 2 OCR requests');
  assert.ok(batchUrls[1].every((u) => u.includes('/drive/v3/files/')), 'Drive-only retry contains only Drive requests');
  assert.ok(batchUrls[2].every((u) => u.includes('ocr.example.test')), 'OCR-only retry contains only OCR requests');

  // Drive v3 metadata still loaded despite OCR transport failure
  const texts = allParagraphTexts(card);
  assert.ok(texts.some((t) => t.includes(h.ctx.t_('banner_server_unreachable'))), 'must display server unreachable banner');
  const rows = card.sections[1].widgets.filter((w) => w.type === 'DecoratedText');
  assert.equal(rows[0].bottomLabel, 'OCR done, can be reverted');
  assert.equal(rows[1].bottomLabel, 'Ready');
});

test('appsscript.json defines universalActions for Language and settings, Help, and Privacy without adding OAuth scopes', () => {
  const manifestPath = path.join(__dirname, 'appsscript.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.deepEqual(manifest.oauthScopes, [
    'https://www.googleapis.com/auth/drive.addons.metadata.readonly',
    'https://www.googleapis.com/auth/drive.file',
    'https://www.googleapis.com/auth/script.external_request',
  ]);
  assert.deepEqual(manifest.addOns.common.universalActions, [
    { label: 'Language and settings', runFunction: 'onOpenSettings' },
    { label: 'Help', runFunction: 'onOpenHelp' },
    { label: 'Privacy', runFunction: 'onOpenPrivacy' },
  ]);
});

test('onOpenSettings returns buildSettingsCard_ with active UI language, OCR defaults, and language-aware Help/Privacy links', () => {
  const hEn = createHarness();
  const resEn = hEn.ctx.onOpenSettings({});
  assert.equal(resEn.type, 'UniversalActionResponse');
  assert.equal(resEn.cards.length, 1);
  const cardEn = resEn.cards[0];
  assert.equal(cardEn.header.title, 'Language and settings');
  assert.match(cardEn.header.subtitle, /^Version /);

  const widgetsEn = cardEn.sections.flatMap((s) => s.widgets);
  const uiInputEn = widgetsEn.find((w) => w.type === 'SelectionInput' && w.fieldName === 'ui_lang');
  assert.ok(uiInputEn, 'expected ui_lang selector on settings card');
  assert.equal(uiInputEn.inputType, 'DROPDOWN');
  assert.equal(uiInputEn.action.functionName, 'onUiLangChange');
  assert.deepEqual(
    uiInputEn.items.map((it) => ({ value: it.value, selected: it.selected })),
    [
      { value: 'en', selected: true },
      { value: 'pt-BR', selected: false },
    ],
  );

  const ocrInputEn = widgetsEn.find((w) => w.type === 'SelectionInput' && w.fieldName === 'ocr_lang');
  assert.ok(ocrInputEn, 'expected ocr_lang checkboxes on settings card');
  assert.equal(ocrInputEn.inputType, 'CHECK_BOX');
  assert.equal(ocrInputEn.action.functionName, 'onOcrLangChange');

  const linkButtonsEn = widgetsEn.filter((w) => w.type === 'TextButton' && w.openLink);
  assert.deepEqual(
    linkButtonsEn.map((b) => ({ text: b.text, url: b.openLink.url })),
    [
      { text: 'Help', url: 'https://luascfl.github.io/drive-ocr-addon/index.html' },
      { text: 'Privacy policy', url: 'https://luascfl.github.io/drive-ocr-addon/privacy.html' },
    ],
  );

  const hPt = createHarness({ initialProps: { OCR_UI_LANG: 'pt-BR' } });
  const resPt = hPt.ctx.onOpenSettings({});
  assert.equal(resPt.type, 'UniversalActionResponse');
  const cardPt = resPt.cards[0];
  assert.equal(cardPt.header.title, 'Idioma e configurações');
  const widgetsPt = cardPt.sections.flatMap((s) => s.widgets);
  const uiInputPt = widgetsPt.find((w) => w.type === 'SelectionInput' && w.fieldName === 'ui_lang');
  assert.deepEqual(
    uiInputPt.items.map((it) => ({ value: it.value, selected: it.selected })),
    [
      { value: 'en', selected: false },
      { value: 'pt-BR', selected: true },
    ],
  );
  const linkButtonsPt = widgetsPt.filter((w) => w.type === 'TextButton' && w.openLink);
  assert.deepEqual(
    linkButtonsPt.map((b) => ({ text: b.text, url: b.openLink.url })),
    [
      { text: 'Ajuda', url: 'https://luascfl.github.io/drive-ocr-addon/index.html?lang=pt-BR' },
      { text: 'Política de privacidade', url: 'https://luascfl.github.io/drive-ocr-addon/privacy.html?lang=pt-BR' },
    ],
  );
});

test('onUiLangChange pops card stack to root and re-renders active Drive selection card without losing selected files', () => {
  const h = createHarness();
  const selected = [pdfItem('pdf-sel-1', 'Scan.pdf', true)];

  const resPt = h.ctx.onUiLangChange({
    drive: { selectedItems: selected },
    commonEventObject: { formInputs: { ui_lang: { stringInputs: { value: ['pt-BR'] } } } },
  });
  assert.equal(h.propsStore.OCR_UI_LANG, 'pt-BR');
  assert.equal(resPt.navigation.poppedToRoot, true);
  assert.deepEqual(resPt.navigation.ops, ['popToRoot', 'updateCard']);
  assert.equal(resPt.navigation.op, 'updateCard');
  assert.equal(resPt.navigation.card.header.title, 'OCR para Drive');
  assert.equal(resPt.navigation.card.sections[0].header, 'Arquivos selecionados (1)');
  const startBtnPt = resPt.navigation.card.sections
    .flatMap((s) => s.widgets)
    .find((w) => w.type === 'TextButton' && w.action && w.action.functionName === 'onOcrStart');
  assert.equal(startBtnPt.text, 'Iniciar OCR (1)');

  const resEn = h.ctx.onUiLangChange({
    drive: { selectedItems: selected },
    commonEventObject: { formInputs: { ui_lang: { stringInputs: { value: ['en'] } } } },
  });
  assert.equal(h.propsStore.OCR_UI_LANG, 'en');
  assert.equal(resEn.navigation.poppedToRoot, true);
  assert.deepEqual(resEn.navigation.ops, ['popToRoot', 'updateCard']);
  assert.equal(resEn.navigation.card.header.title, 'OCR for Drive');
  assert.equal(resEn.navigation.card.sections[0].header, 'Selected files (1)');
});

test('onOpenHelp and onOpenPrivacy return language-aware UniversalActionResponse openLink and respect custom OCR_DOCS_URL', () => {
  const hEn = createHarness();
  const helpEn = hEn.ctx.onOpenHelp();
  const privEn = hEn.ctx.onOpenPrivacy();
  assert.equal(helpEn.type, 'UniversalActionResponse');
  assert.equal(helpEn.openLink.url, 'https://luascfl.github.io/drive-ocr-addon/index.html');
  assert.equal(privEn.type, 'UniversalActionResponse');
  assert.equal(privEn.openLink.url, 'https://luascfl.github.io/drive-ocr-addon/privacy.html');

  const hPt = createHarness({ initialProps: { OCR_UI_LANG: 'pt-BR' } });
  assert.equal(hPt.ctx.onOpenHelp().openLink.url, 'https://luascfl.github.io/drive-ocr-addon/index.html?lang=pt-BR');
  assert.equal(hPt.ctx.onOpenPrivacy().openLink.url, 'https://luascfl.github.io/drive-ocr-addon/privacy.html?lang=pt-BR');

  // Custom self-hosted docs URL with trailing slashes
  hPt.ctx.OCR_DOCS_URL = 'https://docs.example.test/ocr///';
  assert.equal(hPt.ctx.onOpenHelp().openLink.url, 'https://docs.example.test/ocr/index.html?lang=pt-BR');
  assert.equal(hPt.ctx.onOpenPrivacy().openLink.url, 'https://docs.example.test/ocr/privacy.html?lang=pt-BR');

  hEn.ctx.OCR_DOCS_URL = 'https://docs.example.test/ocr/';
  assert.equal(hEn.ctx.onOpenHelp().openLink.url, 'https://docs.example.test/ocr/index.html');
  assert.equal(hEn.ctx.onOpenPrivacy().openLink.url, 'https://docs.example.test/ocr/privacy.html');
});

test('buildDriveCard_ and buildStatusCard_ stay free of extra UI language settings sections', () => {
  const h = createHarness();
  const driveCard = h.ctx.buildDriveCard_([pdfItem('pdf-1', 'Doc.pdf', true)]);
  const driveUiInputs = driveCard.sections
    .flatMap((s) => s.widgets)
    .filter((w) => w.type === 'SelectionInput' && w.fieldName === 'ui_lang');
  assert.equal(driveUiInputs.length, 0);

  const statusCard = h.ctx.buildStatusCard_();
  const statusUiInputs = statusCard.sections
    .flatMap((s) => s.widgets)
    .filter((w) => w.type === 'SelectionInput' && w.fieldName === 'ui_lang');
  assert.equal(statusUiInputs.length, 0);
});

test('buildDriveCard_ shows concurrency notice and demotes btn_grant_next to TEXT at capacity when all ungranted PDFs are queued', () => {
  const now = Date.now();
  const twoActiveJobs = [
    { jobId: 'act_1', fileId: 'OTHER_1', title: 'Other1.pdf', action: 'replace', startedAt: now - 5_000 },
    { jobId: 'act_2', fileId: 'OTHER_2', title: 'Other2.pdf', action: 'replace', startedAt: now - 4_000 },
  ];
  const queuedItem = pdfItem('QUEUED_1', 'Queued.pdf', false);

  // 1. At capacity (2 of 2) with all ungranted PDFs in remainingQueue (primaryTotalCount === 0)
  for (const [uiLang, expectedNotice] of [
    ['en', /Up to 2 PDFs can run at once \(2 already running\)\. Wait for a running job to finish before starting another\./],
    ['pt-BR', /Até 2 PDFs podem rodar ao mesmo tempo \(2 já em execução\)\. Aguarde uma tarefa em execução terminar antes de iniciar outra\./],
  ]) {
    const hFull = createHarness({
      initialProps: {
        OCR_UI_LANG: uiLang,
        OCR_JOBS: JSON.stringify(twoActiveJobs),
      },
    });
    hFull.scriptCache.set('OCR_SERVER_HEALTH', JSON.stringify({ languages: ['por', 'eng'], maxActiveJobs: 2 }));
    const card = hFull.ctx.buildDriveCard_([queuedItem], [], {}, ['QUEUED_1'], 'replace');
    const grantBtn = card.sections.flatMap((s) => s.widgets).find((w) => w.type === 'TextButton' && w.action && w.action.functionName === 'onOcrContinue');
    assert.ok(grantBtn, `expected btn_grant_next in ${uiLang}`);
    assert.equal(grantBtn.style, 'TEXT', `btn_grant_next must be TEXT at capacity in ${uiLang}`);
    const texts = card.sections.flatMap((s) => s.widgets).filter((w) => w.type === 'TextParagraph').map((w) => w.text).join('\n');
    assert.match(texts, expectedNotice, `expected concurrency notice at capacity in ${uiLang}`);
  }

  // 2. Under capacity (1 of 2): btn_grant_next stays FILLED and concurrency notice stays hidden
  const hUnder = createHarness({
    initialProps: { OCR_JOBS: JSON.stringify([twoActiveJobs[0]]) },
  });
  hUnder.scriptCache.set('OCR_SERVER_HEALTH', JSON.stringify({ languages: ['por', 'eng'], maxActiveJobs: 2 }));
  const underCard = hUnder.ctx.buildDriveCard_([queuedItem], [], {}, ['QUEUED_1'], 'replace');
  const grantBtnUnder = underCard.sections.flatMap((s) => s.widgets).find((w) => w.type === 'TextButton' && w.action && w.action.functionName === 'onOcrContinue');
  assert.ok(grantBtnUnder);
  assert.equal(grantBtnUnder.style, 'FILLED');
  const underTexts = underCard.sections.flatMap((s) => s.widgets).filter((w) => w.type === 'TextParagraph').map((w) => w.text).join('\n');
  assert.equal(/can run at once/i.test(underTexts), false);
});

test('buildHomepageCard_ shows concurrency notice and demotes btn_grant_next to TEXT at capacity when remainingQueue is non-empty', () => {
  const now = Date.now();
  const twoActiveJobs = [
    { jobId: 'act_1', fileId: 'OTHER_1', title: 'Other1.pdf', action: 'replace', startedAt: now - 5_000 },
    { jobId: 'act_2', fileId: 'OTHER_2', title: 'Other2.pdf', action: 'replace', startedAt: now - 4_000 },
  ];

  // 1. At capacity (2 of 2) with pending queue -> concurrency notice shown + btn_grant_next is TEXT
  const hFull = createHarness({
    initialProps: { OCR_JOBS: JSON.stringify(twoActiveJobs) },
  });
  hFull.scriptCache.set('OCR_SERVER_HEALTH', JSON.stringify({ languages: ['por', 'eng'], maxActiveJobs: 2 }));
  const fullCard = hFull.ctx.buildHomepageCard_([], ['QUEUED_1', 'QUEUED_2']);
  const noticeWidgets = fullCard.sections[0].widgets;
  const grantBtnFull = noticeWidgets.find((w) => w.type === 'TextButton' && w.action && w.action.functionName === 'onOcrContinue');
  assert.ok(grantBtnFull);
  assert.equal(grantBtnFull.style, 'TEXT');
  const noticeTexts = noticeWidgets.filter((w) => w.type === 'TextParagraph').map((w) => w.text).join('\n');
  assert.match(noticeTexts, /Up to 2 PDFs can run at once \(2 already running\)\. Wait for a running job to finish before starting another\./);

  // 2. Under capacity (1 of 2) with pending queue -> no concurrency notice + btn_grant_next stays FILLED
  const hUnder = createHarness({
    initialProps: { OCR_JOBS: JSON.stringify([twoActiveJobs[0]]) },
  });
  hUnder.scriptCache.set('OCR_SERVER_HEALTH', JSON.stringify({ languages: ['por', 'eng'], maxActiveJobs: 2 }));
  const underCard = hUnder.ctx.buildHomepageCard_([], ['QUEUED_1']);
  const grantBtnUnder = underCard.sections[0].widgets.find((w) => w.type === 'TextButton' && w.action && w.action.functionName === 'onOcrContinue');
  assert.ok(grantBtnUnder);
  assert.equal(grantBtnUnder.style, 'FILLED');
  const underTexts = underCard.sections[0].widgets.filter((w) => w.type === 'TextParagraph').map((w) => w.text).join('\n');
  assert.equal(/can run at once/i.test(underTexts), false);

  // 3. Empty remainingQueue at capacity -> does not render concurrency notice or add extra /health calls beyond buildLangSection_
  let healthCalls = 0;
  const hEmpty = createHarness({
    initialProps: { OCR_JOBS: JSON.stringify(twoActiveJobs) },
    onHealth() {
      healthCalls++;
      return {
        getResponseCode() { return 200; },
        getContentText() { return JSON.stringify({ ok: true, languages: ['por', 'eng'], max_active_jobs: 2 }); },
      };
    },
  });
  const emptyCard = hEmpty.ctx.buildHomepageCard_([], []);
  assert.equal(healthCalls, 1);
  const emptyTexts = emptyCard.sections.flatMap((s) => s.widgets).filter((w) => w.type === 'TextParagraph').map((w) => w.text).join('\n');
  assert.equal(/can run at once/i.test(emptyTexts), false);
});

test('onOcrContinue blocks requestFileScope at capacity, preserves PROP_PENDING, and recovers when syncActiveJobs_ opens a slot', () => {
  const now = Date.now();
  const ungrantedItem = pdfItem('QUEUED_1', 'Queued.pdf', false);
  const initialPending = {
    ids: ['QUEUED_1'],
    entries: [{ id: 'QUEUED_1', title: 'Queued.pdf', source: 'selection' }],
    action: 'replace',
    lang: 'por+eng',
    t: now,
  };
  const twoActiveJobs = [
    { jobId: 'act_1', fileId: 'OTHER_1', title: 'Other1.pdf', action: 'replace', startedAt: now - 5_000 },
    { jobId: 'act_2', fileId: 'OTHER_2', title: 'Other2.pdf', action: 'replace', startedAt: now - 4_000 },
  ];

  // 1. At capacity (2 of 2 still running after sync) on Drive card -> no requestFileScope, PROP_PENDING preserved, push status card
  let statusPollsFull = 0;
  const hFull = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify(twoActiveJobs),
      OCR_PENDING: JSON.stringify(initialPending),
    },
    onFetch(url) {
      if (url.endsWith('/jobs/status')) {
        statusPollsFull++;
        return [200, {
          jobs: {
            act_1: { status: 'running', stage: 'ocr', pages_done: 1, pages_total: 4 },
            act_2: { status: 'queued', action: 'replace', queue_pos: 1 },
          },
        }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  hFull.scriptCache.set('OCR_SERVER_HEALTH', JSON.stringify({ languages: ['por', 'eng'], maxActiveJobs: 2 }));
  const resFull = hFull.ctx.onOcrContinue({ drive: { selectedItems: [ungrantedItem] } });
  assert.equal(statusPollsFull, 1, 'should sync active jobs once and reuse sync in buildStatusCard_');
  assert.equal(resFull.requestedFileScopes, undefined, 'must not call requestFileScope at capacity');
  assert.ok(hFull.propsStore.OCR_PENDING, 'PROP_PENDING must remain intact');
  assert.deepEqual(JSON.parse(hFull.propsStore.OCR_PENDING).ids, ['QUEUED_1']);
  assert.match(resFull.notification.text, /Active job limit reached \(2 of 2 running\)/);
  assert.ok(resFull.navigation && resFull.navigation.op === 'pushCard' && resFull.navigation.card);
  assert.equal(resFull.navigation.card.header.title, 'OCR status');
  assert.match(resFull.navigation.card.sections[0].widgets[0].text, /Active job limit reached \(2 of 2 running\)/);

  // 2. At capacity on Homepage (no selectedItems) -> blocks requestFileScope, keeps source unchanged in PROP_PENDING
  let statusPollsHome = 0;
  const hHomeFull = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify(twoActiveJobs),
      OCR_PENDING: JSON.stringify(initialPending),
    },
    onFetch(url) {
      if (url.endsWith('/jobs/status')) {
        statusPollsHome++;
        return [200, {
          jobs: {
            act_1: { status: 'running', stage: 'ocr', pages_done: 2, pages_total: 4 },
            act_2: { status: 'running', stage: 'ocr', pages_done: 1, pages_total: 4 },
          },
        }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  hHomeFull.scriptCache.set('OCR_SERVER_HEALTH', JSON.stringify({ languages: ['por', 'eng'], maxActiveJobs: 2 }));
  const resHomeFull = hHomeFull.ctx.onOcrContinue({});
  assert.equal(statusPollsHome, 1);
  assert.equal(resHomeFull.requestedFileScopes, undefined);
  assert.equal(JSON.parse(hHomeFull.propsStore.OCR_PENDING).entries[0].source, 'selection');
  assert.equal(resHomeFull.navigation.op, 'pushCard');
  assert.equal(resHomeFull.navigation.card.header.title, 'OCR status');

  // 3. Local cache looked full (2 of 2), but syncActiveJobs_ discovers 1 finished -> proceeds to requestFileScope
  let statusPollsRecovered = 0;
  const hRecover = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify(twoActiveJobs),
      OCR_PENDING: JSON.stringify(initialPending),
    },
    onFetch(url) {
      if (url.endsWith('/jobs/status')) {
        statusPollsRecovered++;
        return [200, {
          jobs: {
            act_1: { status: 'done', action: 'replace', result_id: 'OTHER_1', pages: 3, run_s: 4.2 },
            act_2: { status: 'running', stage: 'ocr', pages_done: 1, pages_total: 4 },
          },
        }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  hRecover.scriptCache.set('OCR_SERVER_HEALTH', JSON.stringify({ languages: ['por', 'eng'], maxActiveJobs: 2 }));
  const resRecover = hRecover.ctx.onOcrContinue({});
  assert.equal(statusPollsRecovered, 1);
  assert.deepEqual(resRecover.requestedFileScopes, ['QUEUED_1']);
  assert.equal(JSON.parse(hRecover.propsStore.OCR_PENDING).entries[0].source, 'recovery');

  // 4. Under capacity (1 of 2) -> zero /jobs/status calls, proceeds directly to requestFileScope
  const hUnder = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([twoActiveJobs[0]]),
      OCR_PENDING: JSON.stringify(initialPending),
    },
    onFetch(url) {
      throw new Error('Unexpected network call under capacity: ' + url);
    },
  });
  hUnder.scriptCache.set('OCR_SERVER_HEALTH', JSON.stringify({ languages: ['por', 'eng'], maxActiveJobs: 2 }));
  const resUnder = hUnder.ctx.onOcrContinue({ drive: { selectedItems: [ungrantedItem] } });
  assert.deepEqual(resUnder.requestedFileScopes, ['QUEUED_1']);
});

test('reconcilePendingQueue_ retains HTTP 429 active_limit entries in PROP_PENDING instead of clearing queue', () => {
  const now = Date.now();
  const grantedItem = pdfItem('PDF_1', 'Race.pdf', true);
  const ungrantedItem = pdfItem('PDF_2', 'Waiting.pdf', false);
  const twoActiveJobs = [
    { jobId: 'act_1', fileId: 'OTHER_1', title: 'Other1.pdf', action: 'replace', startedAt: now - 5_000 },
    { jobId: 'act_2', fileId: 'OTHER_2', title: 'Other2.pdf', action: 'replace', startedAt: now - 4_000 },
  ];

  // 1. Per-item HTTP 429 active_limit during onDriveItemsSelected (single queued item) -> kept in PROP_PENDING, card shows error + TEXT btn_grant_next
  const hPerItem = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify(twoActiveJobs),
      OCR_PENDING: JSON.stringify({
        ids: ['PDF_1'],
        entries: [{ id: 'PDF_1', title: 'Race.pdf', source: 'selection' }],
        action: 'replace',
        lang: 'por+eng',
        t: now,
      }),
    },
    onDriveFetch() {
      return [200, { id: 'PDF_1', name: 'Race.pdf', mimeType: 'application/pdf', md5Checksum: 'm1', appProperties: {} }];
    },
    onFetch(url) {
      if (url.endsWith('/jobs/batch')) {
        return [200, {
          results: [
            { fileId: 'PDF_1', http: 429, status: 'error', error: 'active_limit', error_details: { active: 2, max_active: 2 } },
          ],
          queued: 0,
        }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  hPerItem.scriptCache.set('OCR_SERVER_HEALTH', JSON.stringify({ languages: ['por', 'eng'], maxActiveJobs: 2 }));
  const driveCard = hPerItem.ctx.onDriveItemsSelected({ drive: { selectedItems: [grantedItem] } });
  assert.ok(hPerItem.propsStore.OCR_PENDING, 'PROP_PENDING must not be cleared after HTTP 429 active_limit');
  assert.deepEqual(JSON.parse(hPerItem.propsStore.OCR_PENDING).ids, ['PDF_1']);
  const driveTexts = driveCard.sections.flatMap((s) => s.widgets).filter((w) => w.type === 'TextParagraph').map((w) => w.text).join('\n');
  assert.match(driveTexts, /Active job limit reached \(2 of 2 running\)/);
  assert.match(driveTexts, /Up to 2 PDFs can run at once \(2 already running\)/);
  const grantBtn = driveCard.sections.flatMap((s) => s.widgets).find((w) => w.type === 'TextButton' && w.action && w.action.functionName === 'onOcrContinue');
  assert.ok(grantBtn);
  assert.equal(grantBtn.style, 'TEXT');

  // 2. Top-level HTTP 429 active_limit with mixed eligible + ungranted -> retained eligible entry prepended before ungranted entry
  const hTopLevel = createHarness({
    initialProps: {
      OCR_PENDING: JSON.stringify({
        ids: ['PDF_1', 'PDF_2'],
        entries: [
          { id: 'PDF_1', title: 'Race.pdf', source: 'selection' },
          { id: 'PDF_2', title: 'Waiting.pdf', source: 'selection' },
        ],
        action: 'replace',
        lang: 'por+eng',
        t: now,
      }),
    },
    onDriveFetch() {
      return [200, { id: 'PDF_1', name: 'Race.pdf', mimeType: 'application/pdf', md5Checksum: 'm1', appProperties: {} }];
    },
    onFetch(url) {
      if (url.endsWith('/jobs/batch')) {
        return [429, { error: 'active_limit', error_details: { active: 2, max_active: 2 } }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  const recTop = hTopLevel.ctx.reconcilePendingQueue_([grantedItem, ungrantedItem]);
  assert.equal(recTop.activeLimit, true);
  assert.deepEqual(Array.from(recTop.remainingQueue), ['PDF_1', 'PDF_2']);
  assert.deepEqual(JSON.parse(hTopLevel.propsStore.OCR_PENDING).ids, ['PDF_1', 'PDF_2']);

  // 3. Cross-tab race in onOcrContinue (0 local active jobs, server returns 429 active_limit) -> keeps PROP_PENDING, skips requestFileScope, pushes status card
  const hCrossTab = createHarness({
    initialProps: {
      OCR_PENDING: JSON.stringify({
        ids: ['PDF_1'],
        entries: [{ id: 'PDF_1', title: 'Race.pdf', source: 'selection' }],
        action: 'replace',
        lang: 'por+eng',
        t: now,
      }),
    },
    onDriveFetch() {
      return [200, { id: 'PDF_1', name: 'Race.pdf', mimeType: 'application/pdf', md5Checksum: 'm1', appProperties: {} }];
    },
    onFetch(url) {
      if (url.endsWith('/jobs/batch')) {
        return [200, {
          results: [
            { fileId: 'PDF_1', http: 429, status: 'error', error: 'active_limit', error_details: { active: 2, max_active: 2 } },
          ],
          queued: 0,
        }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  const resCrossTab = hCrossTab.ctx.onOcrContinue({ drive: { selectedItems: [grantedItem] } });
  assert.equal(resCrossTab.requestedFileScopes, undefined, 'must not call requestFileScope after 429 active_limit');
  assert.deepEqual(JSON.parse(hCrossTab.propsStore.OCR_PENDING).ids, ['PDF_1']);
  assert.equal(resCrossTab.navigation.op, 'pushCard');
  assert.equal(resCrossTab.navigation.card.header.title, 'OCR status');
  assert.match(resCrossTab.navigation.card.sections[0].widgets[0].text, /Active job limit reached \(2 of 2 running\)/);
});

test('Storage helpers memoize per execution with at most 1 read per key in runAction_ and onDriveItemsSelected', () => {
  function countPropGets(h, key) {
    return h.stats.propGetKeys.filter((k) => k === key).length;
  }
  function countCacheGets(h, key) {
    return h.stats.cacheGetKeys.filter((k) => k === key).length;
  }

  // 1. onDriveItemsSelected with an active pending queue reads each storage key at most once
  const now = 1700000000000;
  const hSelect = createHarness({
    nowMs: now,
    initialProps: {
      OCR_UI_LANG: 'en',
      OCR_LANG: 'por+eng',
      OCR_JOBS: JSON.stringify([
        { jobId: 'j_old', fileId: 'f_old', title: 'Old.pdf', action: 'replace', status: 'done', finishedAt: now - 60000 },
      ]),
      OCR_PENDING: JSON.stringify({
        entries: [
          { id: 'f1', title: 'One.pdf', source: 'selection' },
          { id: 'f2', title: 'Two.pdf', source: 'selection' },
        ],
        action: 'replace',
        lang: 'por+eng',
        t: now,
      }),
    },
    driveFiles: {
      f1: { id: 'f1', name: 'One.pdf', mimeType: 'application/pdf', md5Checksum: 'm1', appProperties: {} },
    },
    onFetch(url, params) {
      if (url.endsWith('/jobs/batch')) {
        const items = JSON.parse(params.payload).items;
        return [200, { results: items.map((it) => ({ fileId: it.fileId, http: 202, jobId: 'job_' + it.fileId })) }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  hSelect.scriptCache.set('OCR_SERVER_HEALTH', JSON.stringify({ languages: ['por', 'eng', 'fra'], maxActiveJobs: 2 }));
  hSelect.ctx.onDriveItemsSelected({
    drive: {
      selectedItems: [
        pdfItem('f1', 'One.pdf', true),
        pdfItem('f2', 'Two.pdf', false),
      ],
    },
  });
  assert.ok(countPropGets(hSelect, 'OCR_JOBS') <= 1, 'OCR_JOBS should be read at most once in onDriveItemsSelected');
  assert.ok(countPropGets(hSelect, 'OCR_PENDING') <= 1, 'OCR_PENDING should be read at most once in onDriveItemsSelected');
  assert.ok(countPropGets(hSelect, 'OCR_LANG') <= 1, 'OCR_LANG should be read at most once in onDriveItemsSelected');
  assert.ok(countPropGets(hSelect, 'OCR_UI_LANG') <= 1, 'OCR_UI_LANG should be read at most once in onDriveItemsSelected');
  assert.ok(countCacheGets(hSelect, 'OCR_SERVER_HEALTH') <= 1, 'OCR_SERVER_HEALTH should be read at most once in onDriveItemsSelected');
  assert.equal(JSON.parse(hSelect.propsStore.OCR_JOBS).length, 2);

  // 2. runAction_ starting 1 permitted PDF + hitting active limit for 1 ungranted PDF -> buildStatusCard_
  //    Exercises getUserLang_, loadJobs_, appendJobs_ (loadJobs_+saveJobs_), loadJobs_, getMaxActiveJobs_, buildStatusCard_
  const hRun = createHarness({
    nowMs: now,
    initialProps: {
      OCR_UI_LANG: 'en',
      OCR_LANG: 'por+eng',
      OCR_JOBS: JSON.stringify([
        { jobId: 'j_act', fileId: 'f_other', title: 'Other.pdf', action: 'replace', startedAt: now - 1000 },
      ]),
    },
    driveFiles: {
      f_ok: { id: 'f_ok', name: 'Ok.pdf', mimeType: 'application/pdf', md5Checksum: 'm_ok', appProperties: {} },
    },
    onFetch(url, params) {
      if (url.endsWith('/jobs/batch')) {
        const items = JSON.parse(params.payload).items;
        return [200, { results: items.map((it) => ({ fileId: it.fileId, http: 202, jobId: 'job_' + it.fileId })) }];
      }
      if (url.endsWith('/jobs/status')) {
        return [200, { jobs: { j_act: { status: 'running', action: 'replace' } } }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  hRun.scriptCache.set('OCR_SERVER_HEALTH', JSON.stringify({ languages: ['por', 'eng'], maxActiveJobs: 2 }));
  const runRes = hRun.ctx.onOcrStart({
    drive: {
      selectedItems: [
        pdfItem('f_ok', 'Ok.pdf', true),
        pdfItem('f_need', 'Need.pdf', false),
      ],
    },
  });
  assert.equal(runRes.navigation.op, 'pushCard');
  assert.equal(countPropGets(hRun, 'OCR_JOBS'), 1, 'OCR_JOBS must be read exactly once across runAction_');
  assert.equal(countPropGets(hRun, 'OCR_LANG'), 1, 'OCR_LANG must be read exactly once across runAction_');
  assert.ok(countPropGets(hRun, 'OCR_PENDING') <= 1, 'OCR_PENDING must be read at most once across runAction_');
  assert.ok(countPropGets(hRun, 'OCR_UI_LANG') <= 1, 'OCR_UI_LANG must be read at most once across runAction_');
  assert.equal(countCacheGets(hRun, 'OCR_SERVER_HEALTH'), 1, 'OCR_SERVER_HEALTH must be read exactly once across runAction_');
  assert.equal(JSON.parse(hRun.propsStore.OCR_JOBS).length, 2);
});

test('Storage memoization supports write-through, mutation isolation, pending TTL expiration, unsupported_language invalidation, and resetStorageCaches_', () => {
  function countPropGets(h, key) {
    return h.stats.propGetKeys.filter((k) => k === key).length;
  }
  function countCacheGets(h, key) {
    return h.stats.cacheGetKeys.filter((k) => k === key).length;
  }

  // 1. loadJobs_ / saveJobs_: mutation isolation and write-through
  const hJobs = createHarness({
    initialProps: {
      OCR_JOBS: JSON.stringify([{ jobId: 'j1', fileId: 'f1', title: 'A.pdf', action: 'replace' }]),
    },
  });
  const loaded1 = hJobs.ctx.loadJobs_();
  assert.equal(countPropGets(hJobs, 'OCR_JOBS'), 1);
  // Mutate returned record without saving; subsequent loadJobs_() must not observe the mutation
  loaded1[0].status = 'error';
  loaded1.push({ jobId: 'unsaved', fileId: 'f2' });
  const loaded2 = hJobs.ctx.loadJobs_();
  assert.equal(countPropGets(hJobs, 'OCR_JOBS'), 1);
  assert.equal(loaded2.length, 1);
  assert.equal(loaded2[0].status, undefined);
  // Write-through updates cache and isolates against post-save mutations
  const toSave = [{ jobId: 'j2', fileId: 'f2', title: 'B.pdf', action: 'flatten' }];
  hJobs.ctx.saveJobs_(toSave);
  toSave[0].title = 'Mutated.pdf';
  const loaded3 = hJobs.ctx.loadJobs_();
  assert.equal(countPropGets(hJobs, 'OCR_JOBS'), 1);
  assert.equal(loaded3.length, 1);
  assert.equal(loaded3[0].jobId, 'j2');
  assert.equal(loaded3[0].title, 'B.pdf');

  // 2. getUserLang_ / setUserLang_ / onOcrLangChange write-through with 0 reads on reset re-render
  const hLang = createHarness({ initialProps: { OCR_LANG: 'fra' } });
  hLang.scriptCache.set('OCR_SERVER_HEALTH', JSON.stringify({ languages: ['por', 'eng', 'fra'], maxActiveJobs: 2 }));
  const saveLangRes = hLang.ctx.onOcrLangChange({
    commonEventObject: { formInputs: { ocr_lang: { stringInputs: { value: ['eng', 'fra'] } } } },
  });
  assert.ok(saveLangRes.notification);
  assert.equal(hLang.ctx.getUserLang_(), 'eng+fra');
  assert.equal(countPropGets(hLang, 'OCR_LANG'), 0);
  const resetLangRes = hLang.ctx.onOcrLangChange({
    commonEventObject: { formInputs: { ocr_lang: { stringInputs: { value: [] } } } },
  });
  assert.equal(resetLangRes.navigation.op, 'updateCard');
  assert.equal(hLang.propsStore.OCR_LANG, 'por+eng');
  assert.equal(hLang.ctx.getUserLang_(), 'por+eng');
  assert.equal(countPropGets(hLang, 'OCR_LANG'), 0);

  // 3. loadPending_ absent-key caching, write-through, mutation isolation, and TTL expiration on cached hits
  const now = 1700000000000;
  const hPend = createHarness({ nowMs: now });
  assert.equal(hPend.ctx.loadPending_(), null);
  assert.equal(hPend.ctx.loadPending_(), null);
  assert.equal(countPropGets(hPend, 'OCR_PENDING'), 1, 'absent OCR_PENDING should be read only once');

  hPend.ctx.savePending_([{ id: 'p1', title: 'P1.pdf', source: 'selection' }], 'replace', 'por+eng', 'Notice');
  const p1 = hPend.ctx.loadPending_();
  assert.equal(countPropGets(hPend, 'OCR_PENDING'), 1);
  assert.deepEqual(Array.from(p1.ids), ['p1']);
  assert.equal(p1.batchNotice, 'Notice');
  // Mutating returned pending object does not corrupt cached state
  p1.ids.push('mutated');
  p1.entries[0].title = 'Mutated';
  const p2 = hPend.ctx.loadPending_();
  assert.deepEqual(Array.from(p2.ids), ['p1']);
  assert.equal(p2.entries[0].title, 'P1.pdf');

  // Advance clock past PENDING_TTL_MS: cached hit must expire and delete OCR_PENDING
  hPend.advanceTime(hPend.ctx.PENDING_TTL_MS + 1);
  assert.equal(hPend.ctx.loadPending_(), null);
  assert.equal(hPend.propsStore.OCR_PENDING, undefined);
  assert.equal(countPropGets(hPend, 'OCR_PENDING'), 1);

  // clearPending_ writes through null so subsequent loadPending_() does not re-read
  hPend.ctx.savePending_(['p2'], 'flatten', 'eng');
  assert.deepEqual(Array.from(hPend.ctx.loadPending_().ids), ['p2']);
  hPend.ctx.clearPending_();
  assert.equal(hPend.ctx.loadPending_(), null);
  assert.equal(hPend.propsStore.OCR_PENDING, undefined);
  assert.equal(countPropGets(hPend, 'OCR_PENDING'), 1);

  // 4. getServerHealth_ memoization, clone isolation, and unsupported_language invalidation (even if ScriptCache.remove throws)
  let healthCalls = 0;
  const hHealth = createHarness({
    cacheRemoveThrows: true,
    onHealth() {
      healthCalls++;
      const payload = healthCalls === 1
        ? { languages: ['por', 'eng', 'fra'], max_active_jobs: 3 }
        : { languages: ['por', 'eng'], max_active_jobs: 4 };
      return {
        getResponseCode() { return 200; },
        getContentText() { return JSON.stringify(payload); },
      };
    },
  });
  const hh1 = hHealth.ctx.getServerHealth_();
  assert.equal(healthCalls, 1);
  assert.equal(countCacheGets(hHealth, 'OCR_SERVER_HEALTH'), 1);
  hh1.languages.push('mutated');
  hh1.maxActiveJobs = 99;
  const hh2 = hHealth.ctx.getServerHealth_();
  assert.equal(healthCalls, 1);
  assert.equal(countCacheGets(hHealth, 'OCR_SERVER_HEALTH'), 1);
  assert.deepEqual(Array.from(hh2.languages), ['por', 'eng', 'fra']);
  assert.equal(hh2.maxActiveJobs, 3);

  // unsupported_language clears serverHealthCache_ even when cache.remove throws
  const classified = hHealth.ctx.classifySubmissionHttpError_(400, { error_code: 'unsupported_language' });
  assert.equal(classified.isStaleLanguage, true);
  // Clear ScriptCache manually here since cacheRemoveThrows prevented ScriptCache deletion in this harness
  hHealth.scriptCache.delete('OCR_SERVER_HEALTH');
  const hh3 = hHealth.ctx.getServerHealth_();
  assert.equal(healthCalls, 2, 'unsupported_language must invalidate in-memory serverHealthCache_');
  assert.equal(countCacheGets(hHealth, 'OCR_SERVER_HEALTH'), 2);
  assert.deepEqual(Array.from(hh3.languages), ['por', 'eng']);
  assert.equal(hh3.maxActiveJobs, 4);

  // 5. resetStorageCaches_() clears all 5 storage caches so direct store mutations are re-read
  const hReset = createHarness({
    nowMs: now,
    initialProps: {
      OCR_UI_LANG: 'en',
      OCR_LANG: 'eng',
      OCR_JOBS: JSON.stringify([{ jobId: 'j0', fileId: 'f0', title: 'Zero.pdf' }]),
      OCR_PENDING: JSON.stringify({ ids: ['p0'], action: 'replace', lang: 'eng', t: now }),
    },
  });
  hReset.scriptCache.set('OCR_SERVER_HEALTH', JSON.stringify({ languages: ['eng'], maxActiveJobs: 2 }));
  assert.equal(hReset.ctx.getUiLang_(), 'en');
  assert.equal(hReset.ctx.getUserLang_(), 'eng');
  assert.equal(hReset.ctx.loadJobs_()[0].jobId, 'j0');
  assert.equal(hReset.ctx.loadPending_().ids[0], 'p0');
  assert.equal(hReset.ctx.getServerHealth_().maxActiveJobs, 2);

  hReset.propsStore.OCR_UI_LANG = 'pt-BR';
  hReset.propsStore.OCR_LANG = 'por+fra';
  hReset.propsStore.OCR_JOBS = JSON.stringify([{ jobId: 'j1', fileId: 'f1', title: 'One.pdf' }]);
  hReset.propsStore.OCR_PENDING = JSON.stringify({ ids: ['p1'], action: 'flatten', lang: 'por', t: now });
  hReset.scriptCache.set('OCR_SERVER_HEALTH', JSON.stringify({ languages: ['por', 'fra'], maxActiveJobs: 5 }));

  hReset.ctx.resetStorageCaches_();
  assert.equal(hReset.ctx.getUiLang_(), 'pt-BR');
  assert.equal(hReset.ctx.getUserLang_(), 'por+fra');
  assert.equal(hReset.ctx.loadJobs_()[0].jobId, 'j1');
  assert.equal(hReset.ctx.loadPending_().ids[0], 'p1');
  assert.equal(hReset.ctx.getServerHealth_().maxActiveJobs, 5);
  assert.equal(countPropGets(hReset, 'OCR_UI_LANG'), 2);
  assert.equal(countPropGets(hReset, 'OCR_LANG'), 2);
  assert.equal(countPropGets(hReset, 'OCR_JOBS'), 2);
  assert.equal(countPropGets(hReset, 'OCR_PENDING'), 2);
  assert.equal(countCacheGets(hReset, 'OCR_SERVER_HEALTH'), 2);
});

test('buildReauthCard_ renders primary FILLED permissions OpenLink above secondary Back to OCR status button in en and pt-BR', () => {
  const cases = [
    {
      lang: 'en',
      title: 'Re-authorization required',
      permsLabel: 'Manage Google permissions',
      backLabel: 'Back to OCR status',
    },
    {
      lang: 'pt-BR',
      title: 'Reautorização necessária',
      permsLabel: 'Gerenciar permissões do Google',
      backLabel: 'Voltar para o status do OCR',
    },
  ];

  for (const tc of cases) {
    const h = createHarness({ initialProps: { OCR_UI_LANG: tc.lang } });
    const card = h.ctx.buildReauthCard_();
    assert.equal(card.header.title, tc.title);
    assert.equal(card.sections.length, 1);
    const buttons = card.sections[0].widgets.filter((w) => w.type === 'TextButton');
    assert.equal(buttons.length, 2, `${tc.lang}: expected 2 buttons on reauth card`);

    assert.equal(buttons[0].text, tc.permsLabel);
    assert.equal(buttons[0].style, 'FILLED');
    assert.ok(buttons[0].openLink, `${tc.lang}: expected openLink on permissions button`);
    assert.equal(buttons[0].openLink.url, 'https://myaccount.google.com/permissions');
    assert.equal(buttons[0].action, null);

    assert.equal(buttons[1].text, tc.backLabel);
    assert.equal(buttons[1].style, 'TEXT');
    assert.equal(buttons[1].openLink, null);
    assert.equal(buttons[1].action.functionName, 'onOcrStatusRefresh');
  }
});

test('syncActiveJobs_ sets sticky authFailed on HTTP 401 and renders permissions OpenLink in Drive and Status banners only on 401', () => {
  const activeJob = { jobId: 'j_401', fileId: 'f_401', title: 'Locked.pdf', action: 'replace', startedAt: 1700000000000 };
  const activeJob2 = { jobId: 'j_500', fileId: 'f_500', title: 'Other.pdf', action: 'replace', startedAt: 1700000000000 };
  const locales = [
    { lang: 'en', permsLabel: 'Manage Google permissions', refreshDrive: 'Refresh status', refreshStatus: 'Refresh' },
    { lang: 'pt-BR', permsLabel: 'Gerenciar permissões do Google', refreshDrive: 'Atualizar status', refreshStatus: 'Atualizar' },
  ];

  for (const loc of locales) {
    // 1. /jobs/status HTTP 401 -> authFailed: true, permissions OpenLink rendered in Drive and Status cards
    const h401 = createHarness({
      initialProps: {
        OCR_UI_LANG: loc.lang,
        OCR_JOBS: JSON.stringify([activeJob]),
      },
      onFetch(url) {
        if (url.endsWith('/jobs/status')) return [401, { error: 'unauthorized' }];
        throw new Error('Unexpected URL: ' + url);
      },
    });
    const sync401 = h401.ctx.syncActiveJobs_(h401.ctx.loadJobs_());
    assert.equal(sync401.authFailed, true, `${loc.lang}: expected authFailed=true on /jobs/status 401`);
    assert.equal(sync401.unreachable, true);
    assert.equal(sync401.banner, h401.ctx.t_('banner_auth_expired'));

    const driveCard401 = h401.ctx.buildDriveCard_([pdfItem('f_401', 'Locked.pdf', true)]);
    const driveBannerBtns401 = driveCard401.sections[0].widgets.filter((w) => w.type === 'TextButton');
    assert.equal(driveBannerBtns401.length, 2, `${loc.lang}: Drive 401 banner should include permissions link and refresh`);
    assert.equal(driveBannerBtns401[0].text, loc.permsLabel);
    assert.equal(driveBannerBtns401[0].openLink.url, 'https://myaccount.google.com/permissions');
    assert.equal(driveBannerBtns401[1].text, loc.refreshDrive);
    assert.equal(driveBannerBtns401[1].action.functionName, 'onOcrDriveRefresh');

    const statusCard401 = h401.ctx.buildStatusCard_();
    const statusBannerBtns401 = statusCard401.sections[0].widgets.filter((w) => w.type === 'TextButton');
    assert.equal(statusBannerBtns401.length, 2, `${loc.lang}: Status 401 banner should include permissions link and refresh`);
    assert.equal(statusBannerBtns401[0].text, loc.permsLabel);
    assert.equal(statusBannerBtns401[0].openLink.url, 'https://myaccount.google.com/permissions');
    assert.equal(statusBannerBtns401[1].text, loc.refreshStatus);
    assert.equal(statusBannerBtns401[1].action.functionName, 'onOcrStatusRefresh');

    // 2. /jobs/<id> 404-fallback HTTP 401 stays sticky even when a later job returns HTTP 500
    const hFallback401 = createHarness({
      initialProps: {
        OCR_UI_LANG: loc.lang,
        OCR_JOBS: JSON.stringify([activeJob, activeJob2]),
      },
      onFetch(url) {
        if (url.endsWith('/jobs/status')) return [404, { error: 'not found' }];
        if (url.endsWith('/jobs/j_401')) return [401, { error: 'unauthorized' }];
        if (url.endsWith('/jobs/j_500')) return [500, { error: 'internal' }];
        throw new Error('Unexpected URL: ' + url);
      },
    });
    const syncFallback = hFallback401.ctx.syncActiveJobs_(hFallback401.ctx.loadJobs_());
    assert.equal(syncFallback.authFailed, true, `${loc.lang}: authFailed must stay sticky across /jobs/<id> fallback loop`);
    assert.ok(syncFallback.banner);

    const statusFallbackCard = hFallback401.ctx.buildStatusCard_();
    const fallbackPermsBtn = statusFallbackCard.sections[0].widgets.find((w) => w.type === 'TextButton' && w.openLink);
    assert.ok(fallbackPermsBtn, `${loc.lang}: expected permissions link on sticky fallback 401 banner`);
    assert.equal(fallbackPermsBtn.text, loc.permsLabel);
    assert.equal(fallbackPermsBtn.openLink.url, 'https://myaccount.google.com/permissions');

    // 3. Non-401 banner (HTTP 503) sets authFailed: false and omits permissions OpenLink
    const h503 = createHarness({
      initialProps: {
        OCR_UI_LANG: loc.lang,
        OCR_JOBS: JSON.stringify([activeJob]),
      },
      onFetch(url) {
        if (url.endsWith('/jobs/status')) return [503, { error: 'unavailable' }];
        throw new Error('Unexpected URL: ' + url);
      },
    });
    const sync503 = h503.ctx.syncActiveJobs_(h503.ctx.loadJobs_());
    assert.equal(sync503.authFailed, false, `${loc.lang}: expected authFailed=false on HTTP 503`);
    assert.equal(sync503.unreachable, true);

    const driveCard503 = h503.ctx.buildDriveCard_([pdfItem('f_401', 'Locked.pdf', true)]);
    const driveBannerBtns503 = driveCard503.sections[0].widgets.filter((w) => w.type === 'TextButton');
    assert.equal(driveBannerBtns503.length, 1, `${loc.lang}: Drive non-401 banner must omit permissions link`);
    assert.equal(driveBannerBtns503[0].openLink, null);
    assert.equal(driveBannerBtns503[0].action.functionName, 'onOcrDriveRefresh');

    const statusCard503 = h503.ctx.buildStatusCard_();
    const statusBannerBtns503 = statusCard503.sections[0].widgets.filter((w) => w.type === 'TextButton');
    assert.equal(statusBannerBtns503.length, 1, `${loc.lang}: Status non-401 banner must omit permissions link`);
    assert.equal(statusBannerBtns503[0].openLink, null);
    assert.equal(statusBannerBtns503[0].action.functionName, 'onOcrStatusRefresh');
  }

  // 4. Pre-synced opts without authFailed safely default to false in buildStatusCard_
  const hPreSynced = createHarness();
  const preSyncedCard = hPreSynced.ctx.buildStatusCard_(null, {
    jobs: [activeJob],
    liveStates: {},
    banner: 'Could not refresh job status right now. Click Refresh to try again.',
    unreachable: true,
    dirty: false,
  });
  const preSyncedBtns = preSyncedCard.sections[0].widgets.filter((w) => w.type === 'TextButton');
  assert.equal(preSyncedBtns.length, 1, 'pre-synced opts without authFailed must omit permissions link');
  assert.equal(preSyncedBtns[0].openLink, null);
  assert.equal(preSyncedBtns[0].action.functionName, 'onOcrStatusRefresh');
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
