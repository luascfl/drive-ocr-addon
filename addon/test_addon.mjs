import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const CODE_PATH = path.resolve(import.meta.dirname, 'Code.gs');
const CODE_SRC = fs.readFileSync(CODE_PATH, 'utf8');

function createHarness(options = {}) {
  const propsStore = new Map(Object.entries(options.initialProps || {}));
  const scriptCache = new Map();
  const stats = {
    driveGetCalls: 0,
    fetchAllCalls: 0,
    fetchAllBatchSizes: [],
    fetchCalls: [],
    tokenCalls: 0,
    propGets: 0,
    propSets: 0,
    propSetKeys: [],
  };

  function makeCardBuilder() {
    const card = { header: null, sections: [], fixedFooter: null };
    return {
      setHeader(h) { card.header = h; return this; },
      addSection(s) { card.sections.push(s); return this; },
      setFixedFooter(f) { card.fixedFooter = f; return this; },
      build() { return card; },
    };
  }

  function makeSection() {
    const section = { header: null, collapsible: false, numUncollapsibleWidgets: null, widgets: [] };
    return {
      get header() { return section.header; },
      get collapsible() { return section.collapsible; },
      get numUncollapsibleWidgets() { return section.numUncollapsibleWidgets; },
      get widgets() { return section.widgets; },
      setHeader(h) { section.header = h; return this; },
      setCollapsible(c) { section.collapsible = !!c; return this; },
      setNumUncollapsibleWidgets(n) { section.numUncollapsibleWidgets = n; return this; },
      addWidget(w) { section.widgets.push(w); return this; },
    };
  }

  const CardService = {
    TextButtonStyle: { TEXT: 'TEXT', FILLED: 'FILLED' },
    SelectionInputType: { CHECK_BOX: 'CHECK_BOX' },
    newCardBuilder: makeCardBuilder,
    newCardHeader() {
      const h = {};
      return {
        setTitle(t) { h.title = t; return this; },
        setSubtitle(s) { h.subtitle = s; return this; },
        get title() { return h.title; },
        get subtitle() { return h.subtitle; },
        _data: h,
      };
    },
    newCardSection: makeSection,
    newFixedFooter() {
      const f = { primaryButton: null, secondaryButton: null };
      return {
        setPrimaryButton(b) { f.primaryButton = b; return this; },
        setSecondaryButton(b) { f.secondaryButton = b; return this; },
        get primaryButton() { return f.primaryButton; },
        get secondaryButton() { return f.secondaryButton; },
      };
    },
    newSelectionInput() {
      const s = { type: 'selection', inputType: null, title: '', fieldName: '', action: null, items: [] };
      return {
        setType(t) { s.inputType = t; return this; },
        setTitle(t) { s.title = t; return this; },
        setFieldName(f) { s.fieldName = f; return this; },
        setOnChangeAction(a) { s.action = a; return this; },
        addItem(text, value, selected) { s.items.push({ text, value, selected: !!selected }); return this; },
        get type() { return s.type; },
        get items() { return s.items; },
      };
    },
    newDecoratedText() {
      const w = { type: 'decorated', text: '', bottomLabel: '', wrapText: false };
      return {
        setText(t) { w.text = t; return this; },
        setBottomLabel(l) { w.bottomLabel = l; return this; },
        setWrapText(b) { w.wrapText = !!b; return this; },
        get type() { return w.type; },
        get text() { return w.text; },
        get bottomLabel() { return w.bottomLabel; },
      };
    },
    newTextParagraph() {
      const w = { type: 'paragraph', text: '' };
      return { setText(t) { w.text = t; return w; } };
    },
    newTextButton() {
      const w = { type: 'button', text: '', style: 'TEXT', action: null, openLink: null };
      return {
        setText(t) { w.text = t; return this; },
        setTextButtonStyle(s) { w.style = s; return this; },
        setOnClickAction(a) { w.action = a; return w; },
        setOpenLink(l) { w.openLink = l; return w; },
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
      const l = {};
      return { setUrl(u) { l.url = u; return l; } };
    },
    newNotification() {
      const n = {};
      return { setText(t) { n.text = t; return n; } };
    },
    newActionResponseBuilder() {
      const r = {};
      return {
        setNotification(n) { r.notification = n; return this; },
        setNavigation(nav) { r.navigation = nav; return this; },
        build() { return r; },
      };
    },
    newNavigation() {
      const nav = {};
      return {
        pushCard(c) { nav.pushCard = c; return nav; },
        updateCard(c) { nav.updateCard = c; return nav; },
      };
    },
    newDriveItemsSelectedActionResponseBuilder() {
      const r = {};
      return {
        requestFileScope(id) { r.requestFileScope = id; return this; },
        build() { return r; },
      };
    },
  };

  const userProps = {
    getProperty(k) { stats.propGets++; return propsStore.has(k) ? propsStore.get(k) : null; },
    setProperty(k, v) { stats.propSets++; stats.propSetKeys.push(k); propsStore.set(k, String(v)); },
    deleteProperty(k) { propsStore.delete(k); },
  };

  const PropertiesService = {
    getUserProperties() { return userProps; },
  };

  const CacheService = {
    getScriptCache() {
      return {
        get(k) { return scriptCache.has(k) ? scriptCache.get(k) : null; },
        put(k, v) { scriptCache.set(k, String(v)); },
      };
    },
  };

  const ScriptApp = {
    getOAuthToken() { stats.tokenCalls++; return 'ya29.fake-token-for-tests'; },
  };

  const Drive = {
    Files: {
      get() {
        stats.driveGetCalls++;
        throw new Error('Serial Drive.Files.get should not be called');
      },
    },
  };

  const makeResponse = (code, body) => ({
    getResponseCode: () => code,
    getContentText: () => (typeof body === 'string' ? body : JSON.stringify(body)),
  });

  const UrlFetchApp = {
    fetchAll(reqs) {
      stats.fetchAllCalls++;
      stats.fetchAllBatchSizes.push(reqs.length);
      return reqs.map((req) => {
        if (options.onDriveFetch) return makeResponse(...options.onDriveFetch(req));
        return makeResponse(200, { md5Checksum: 'abc', appProperties: {} });
      });
    },
    fetch(url, params) {
      if (url.endsWith('/health')) {
        return makeResponse(200, { ok: true, languages: ['por', 'eng', 'ara', 'heb'] });
      }
      stats.fetchCalls.push({ url, params });
      if (options.onFetch) {
        const res = options.onFetch(url, params);
        if (res instanceof Error) throw res;
        return makeResponse(...res);
      }
      return makeResponse(500, { error: 'unhandled' });
    },
  };

  const sandbox = {
    CardService,
    CacheService,
    PropertiesService,
    ScriptApp,
    Drive,
    UrlFetchApp,
    Logger: { log() {} },
    Date: options.Date || Date,
  };
  vm.createContext(sandbox);
  vm.runInContext(CODE_SRC.replace('__OCR_URL__', 'https://ocr.example.test'), sandbox);
  return { sandbox, stats, propsStore };
}

function makeItems(count, overrides = {}) {
  return Array.from({ length: count }, (_, i) => ({
    id: `FILE_ID_${String(i + 1).padStart(4, '0')}`,
    title: `Doc ${i + 1}.pdf`,
    mimeType: 'application/pdf',
    addonHasFileScopePermission: true,
    ...overrides,
  }));
}

function allParagraphTexts(card) {
  return card.sections.flatMap((s) => s.widgets.filter((w) => w.type === 'paragraph').map((w) => w.text));
}

test('onDriveItemsSelected uses 1 parallel fetchAll call and 1 token for 10 permitted PDFs', () => {
  const { sandbox, stats } = createHarness({
    onDriveFetch(req) {
      assert.match(req.url, /fields=md5Checksum,appProperties&supportsAllDrives=true$/);
      assert.equal(req.headers.Authorization, 'Bearer ya29.fake-token-for-tests');
      if (req.url.includes('FILE_ID_0002') || req.url.includes('FILE_ID_0005')) {
        return [200, { md5Checksum: 'm1', appProperties: { ocrPrevRev: 'rev1', ocrMd5: 'm1' } }];
      }
      return [200, { md5Checksum: 'm0', appProperties: {} }];
    },
  });

  const card = sandbox.onDriveItemsSelected({ drive: { selectedItems: makeItems(12) } });
  assert.equal(stats.driveGetCalls, 0);
  assert.equal(stats.fetchAllCalls, 1);
  assert.deepEqual(stats.fetchAllBatchSizes, [10]);
  assert.equal(stats.tokenCalls, 1);

  const rows = card.sections[0].widgets.filter((w) => w.type === 'decorated');
  assert.equal(rows.length, 10);
  assert.equal(rows[0].text, 'Doc 1.pdf');
  assert.equal(rows[0].bottomLabel, 'Ready');
  assert.equal(rows[1].text, 'Doc 2.pdf');
  assert.equal(rows[1].bottomLabel, 'OCR done, can be reverted');
  assert.equal(rows[4].text, 'Doc 5.pdf');
  assert.equal(rows[4].bottomLabel, 'OCR done, can be reverted');

  const actionButtons = card.sections[1].widgets.filter((w) => w.type === 'button').map((w) => w.text);
  assert.deepEqual(actionButtons, ['Start OCR (8)', 'Revert OCR (2)']);
  assert.equal(card.fixedFooter.primaryButton.text, 'View OCR status');
});

test('runAction_ slices >10 selections to 10, sends 1 POST /jobs/batch, and writes PROP_JOBS once', () => {
  let receivedPayload = null;
  const { sandbox, stats, propsStore } = createHarness({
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

  const resp = sandbox.onOcrStart({ drive: { selectedItems: makeItems(15) } });
  assert.equal(receivedPayload.items.length, 10);
  // 1 POST /jobs/batch + 1 POST /jobs/status when pushing status card
  assert.equal(stats.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch')).length, 1);
  assert.equal(stats.fetchCalls.filter((c) => c.url.endsWith('/jobs')).length, 0);
  assert.equal(stats.propSetKeys.filter((k) => k === 'OCR_JOBS').length, 1);

  const savedJobs = JSON.parse(propsStore.get('OCR_JOBS'));
  assert.equal(savedJobs.length, 2);
  assert.equal(savedJobs[0].jobId, 'job_1');
  assert.equal(savedJobs[1].jobId, 'job_2');
  assert.equal(resp.notification.text, 'Started OCR for 2 PDFs. 8 failed (Usage limit reached. Try again later.).');
});

test('runAction_ revert uses 1 parallel fetchAll wave + 1 batch submit and skips ungranted PDFs', () => {
  const { sandbox, stats, propsStore } = createHarness({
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
  const resp = sandbox.onOcrRevert({ drive: { selectedItems: items } });
  assert.equal(stats.fetchAllCalls, 1);
  assert.equal(stats.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch')).length, 1);
  assert.equal(resp.requestFileScope, undefined);
  assert.equal(propsStore.get('OCR_PENDING'), undefined);
  assert.equal(JSON.parse(propsStore.get('OCR_JOBS')).length, 1);
  assert.equal(resp.notification.text, 'Started Revert for 1 PDF. 2 skipped.');
});

test('runAction_ 404 fallback stops early on HTTP 429 and still writes PROP_JOBS once', () => {
  let serialCount = 0;
  const { sandbox, stats, propsStore } = createHarness({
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

  const resp = sandbox.onOcrStart({ drive: { selectedItems: makeItems(10) } });
  // 1 batch attempt (404) + 2 successes + 1 HTTP 429 early exit = 4 submit calls (not 11)
  const submitCalls = stats.fetchCalls.filter((c) => !c.url.endsWith('/jobs/status'));
  assert.equal(submitCalls.length, 4);
  assert.equal(stats.propSetKeys.filter((k) => k === 'OCR_JOBS').length, 1);
  assert.equal(JSON.parse(propsStore.get('OCR_JOBS')).length, 2);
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
  const { sandbox, stats, propsStore } = createHarness({
    Date: FakeDate,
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
  const card1 = sandbox.buildStatusCard_();
  assert.deepEqual(polledIds, ['job_act_1', 'job_act_2']);
  assert.equal(stats.fetchCalls.length, 1);
  assert.equal(stats.tokenCalls, 1);
  assert.equal(stats.propSetKeys.filter((k) => k === 'OCR_JOBS').length, 1);

  const lines1 = allParagraphTexts(card1);
  assert.ok(lines1.some((l) => l.includes('Active1.pdf') && l.includes('Done, file replaced') && l.includes('rotated 90\u00b0') && l.includes('1 page split')));
  assert.ok(lines1.some((l) => l.includes('Old.pdf') && l.includes('Expired')));
  assert.ok(lines1.some((l) => l.includes('Cached.pdf') && l.includes('Done, file replaced') && l.includes('4 pages, 12.3 s')));

  // Second refresh: all jobs are now terminal/expired -> 0 HTTP calls, 0 token calls, 0 property writes
  const prevFetch = stats.fetchCalls.length;
  const prevToken = stats.tokenCalls;
  const prevSets = stats.propSets;
  const card2 = sandbox.buildStatusCard_();
  assert.equal(stats.fetchCalls.length, prevFetch);
  assert.equal(stats.tokenCalls, prevToken);
  assert.equal(stats.propSets, prevSets);
  assert.deepEqual(allParagraphTexts(card2), lines1);

  // Verify stored JSON stays well below Apps Script 9 KB property limit
  assert.ok(propsStore.get('OCR_JOBS').length < 2000);
});

test('buildStatusCard_ 404 fallback polls legacy GET /jobs/<id> and caches terminal states', () => {
  const now = 1_700_000_000_000;
  const FakeDate = { now: () => now };
  const initialJobs = [
    { jobId: 'job_legacy_1', title: 'Leg1.pdf', action: 'replace', startedAt: now - 10_000 },
    { jobId: 'job_legacy_2', title: 'Leg2.pdf', action: 'replace', startedAt: now - 10_000 },
  ];
  const { sandbox, stats, propsStore } = createHarness({
    Date: FakeDate,
    initialProps: { OCR_JOBS: JSON.stringify(initialJobs) },
    onFetch(url) {
      if (url.endsWith('/jobs/status')) return [404, { error: 'not found' }];
      if (url.endsWith('/jobs/job_legacy_1')) return [200, { status: 'done', action: 'replace', pages: 1, run_s: 3.1, result_id: 'R1' }];
      return [404, { error: 'unknown or expired job' }];
    },
  });

  sandbox.buildStatusCard_();
  // 1 batch attempt (404) + 2 legacy GETs
  assert.equal(stats.fetchCalls.length, 3);
  const saved = JSON.parse(propsStore.get('OCR_JOBS'));
  assert.equal(saved[0].status, 'done');
  assert.equal(saved[1].status, 'expired');

  // Next refresh makes 0 requests because both are cached terminal states
  sandbox.buildStatusCard_();
  assert.equal(stats.fetchCalls.length, 3);
});

test('buildStatusCard_ network or 503 error does not mark active jobs expired in PROP_JOBS', () => {
  const now = 1_700_000_000_000;
  const FakeDate = { now: () => now };
  const initialJobs = [{ jobId: 'job_live_1', title: 'Live.pdf', action: 'replace', startedAt: now - 5_000 }];
  const { sandbox, stats, propsStore } = createHarness({
    Date: FakeDate,
    initialProps: { OCR_JOBS: JSON.stringify(initialJobs) },
    onFetch() { return [503, { error: 'unavailable' }]; },
  });

  const card = sandbox.buildStatusCard_();
  const lines = allParagraphTexts(card);
  assert.ok(lines.some((l) => l.includes('temporarily unavailable')));
  assert.equal(stats.propSetKeys.filter((k) => k === 'OCR_JOBS').length, 0);
  assert.equal(JSON.parse(propsStore.get('OCR_JOBS'))[0].status, undefined);
});
