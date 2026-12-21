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
  assert.ok(lines1.some((l) => l.includes('Cached.pdf') && l.includes('Done, file replaced') && l.includes('4 pages, 12 s')));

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

test('Unselected recovery grant performs 1 bounded Drive v3 lookup and auto-starts onDriveItemsSelected and onHomepage', () => {
  const { sandbox, stats, propsStore } = createHarness({
    onFetch(url, params) {
      if (url.startsWith('https://www.googleapis.com/drive/v3/files/REC_1')) {
        assert.equal(params.headers.Authorization, 'Bearer ya29.fake-token-for-tests');
        return [200, { id: 'REC_1', name: 'Recovered.pdf', mimeType: 'application/pdf', md5Checksum: 'm1', appProperties: {} }];
      }
      if (url.startsWith('https://www.googleapis.com/drive/v3/files/REC_2')) {
        assert.equal(params.headers.Authorization, 'Bearer ya29.fake-token-for-tests');
        return [200, { id: 'REC_2', name: 'HomeRecovered.pdf', mimeType: 'application/pdf', md5Checksum: 'm2', appProperties: {} }];
      }
      if (url === 'https://ocr.example.test/jobs/batch') {
        const body = JSON.parse(params.payload);
        return [200, {
          results: body.items.map((it) => ({ fileId: it.fileId, http: 202, status: 'queued', jobId: 'rec_job_' + it.fileId })),
          queued: body.items.length,
        }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  const prompt = sandbox.onOcrRecover({
    parameters: { fileId: 'REC_1', title: 'Recovered.pdf', action: 'grant', origAction: 'replace' },
  });
  assert.equal(prompt.requestFileScope, 'REC_1');

  const card = sandbox.onDriveItemsSelected({ drive: { selectedItems: makeItems(1) } });
  const driveCalls = stats.fetchCalls.filter((c) => c.url.includes('/drive/v3/files/REC_1'));
  assert.equal(driveCalls.length, 1);
  assert.equal(stats.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch')).length, 1);
  assert.equal(propsStore.get('OCR_PENDING'), undefined);
  assert.ok(allParagraphTexts(card).some((t) => t.includes('OCR started: Recovered.pdf')));

  // Also verify homepage-originated recovery grant
  sandbox.onOcrRecover({
    parameters: { fileId: 'REC_2', title: 'HomeRecovered.pdf', action: 'grant', origAction: 'flatten' },
  });
  const homeCards = sandbox.onHomepage();
  assert.equal(homeCards.length, 1);
  assert.equal(propsStore.get('OCR_PENDING'), undefined);
  assert.ok(allParagraphTexts(homeCards[0]).some((t) => t.includes('Flatten started: HomeRecovered.pdf')));
});

test('onOcrDriveRefresh and onOcrLangChange preserve active queues, and onOcrContinue clears stale buttons on completion', () => {
  const { sandbox, propsStore } = createHarness({
    onFetch(url, params) {
      if (url === 'https://ocr.example.test/jobs/batch') {
        const body = JSON.parse(params.payload);
        return [200, {
          results: body.items.map((it) => ({ fileId: it.fileId, http: 202, status: 'queued', jobId: 'job_cont_1' })),
          queued: body.items.length,
        }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  const items = makeItems(1, { addonHasFileScopePermission: false });
  const prompt = sandbox.onOcrStart({ drive: { selectedItems: items } });
  assert.equal(prompt.requestFileScope, 'FILE_ID_0001');

  const refreshed = sandbox.onOcrDriveRefresh({ drive: { selectedItems: items } });
  assert.ok(refreshed.navigation.updateCard);
  assert.ok(
    refreshed.navigation.updateCard.sections[1].widgets.some((w) => w.type === 'button' && w.action.functionName === 'onOcrContinue')
  );

  const reset = sandbox.onOcrLangChange({
    drive: { selectedItems: items },
    commonEventObject: { formInputs: { ocr_lang: { stringInputs: { value: [] } } } },
  });
  assert.ok(
    reset.navigation.updateCard.sections[1].widgets.some((w) => w.type === 'button' && w.action.functionName === 'onOcrContinue')
  );

  items[0].addonHasFileScopePermission = true;
  const finished = sandbox.onOcrContinue({ drive: { selectedItems: items } });
  assert.equal(propsStore.get('OCR_PENDING'), undefined);
  assert.equal(finished.notification.text, 'Started OCR for 1 PDF.');
  assert.ok(finished.navigation.updateCard);
  assert.equal(
    finished.navigation.updateCard.sections[1].widgets.some((w) => w.type === 'button' && w.action.functionName === 'onOcrContinue'),
    false
  );
});

test('runAction_ stops before requestFileScope on 429/503 and preserves batchNotice across permission dialog when eligible succeeds', () => {
  // 404 fallback hitting 503 skips requestFileScope
  const h503 = createHarness({
    onFetch(url) {
      if (url.endsWith('/jobs/batch')) return [404, { error: 'not found' }];
      if (url.endsWith('/jobs')) return [503, { error: 'queue full' }];
      throw new Error('Unexpected URL: ' + url);
    },
  });
  const mixed503 = [
    ...makeItems(1, { addonHasFileScopePermission: true }),
    { id: 'LOCKED_1', title: 'Locked.pdf', mimeType: 'application/pdf', addonHasFileScopePermission: false },
  ];
  const resp503 = h503.sandbox.onOcrStart({ drive: { selectedItems: mixed503 } });
  assert.equal(resp503.requestFileScope, undefined);
  assert.equal(h503.propsStore.get('OCR_PENDING'), undefined);
  assert.match(resp503.notification.text, /server queue is full/i);

  // Clean eligible batch saves batchNotice and displays it in onDriveItemsSelected
  const hOk = createHarness({
    onFetch(url, params) {
      if (url.endsWith('/jobs/batch')) {
        const items = JSON.parse(params.payload).items;
        return [200, { results: items.map((it, i) => ({ fileId: it.fileId, http: 202, jobId: `j_${i}` })), queued: items.length }];
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  const mixedOk = [
    ...makeItems(1, { addonHasFileScopePermission: true }),
    { id: 'LOCKED_2', title: 'Locked2.pdf', mimeType: 'application/pdf', addonHasFileScopePermission: false },
  ];
  const promptOk = hOk.sandbox.onOcrStart({ drive: { selectedItems: mixedOk } });
  assert.equal(promptOk.requestFileScope, 'LOCKED_2');
  assert.equal(JSON.parse(hOk.propsStore.get('OCR_PENDING')).batchNotice, 'Started OCR for 1 PDF.');

  mixedOk[1].addonHasFileScopePermission = true;
  const card = hOk.sandbox.onDriveItemsSelected({ drive: { selectedItems: mixedOk } });
  const texts = allParagraphTexts(card);
  assert.ok(texts.some((t) => t.includes('Started OCR for 1 PDF.')));
  assert.ok(texts.some((t) => t.includes('OCR started: Locked2.pdf')));
});

test('onDriveItemsSelected batches OCR_PENDING for K=10 PDFs into 1 fetchAll, 1 POST /jobs/batch, and 1 OCR_JOBS write', () => {
  const now = 1_700_000_000_000;
  const FakeDate = { now: () => now };
  const items = makeItems(10);
  let batchPayload = null;
  const { sandbox, stats, propsStore } = createHarness({
    Date: FakeDate,
    initialProps: {
      OCR_PENDING: JSON.stringify({ ids: items.map((it) => it.id), action: 'replace', lang: 'por+eng', t: now }),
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

  const card = sandbox.onDriveItemsSelected({ drive: { selectedItems: items } });
  assert.equal(stats.driveGetCalls, 0);
  assert.ok(stats.fetchAllCalls <= 1);
  assert.equal(stats.fetchAllCalls, 1);
  assert.deepEqual(stats.fetchAllBatchSizes, [10]);
  assert.equal(stats.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch')).length, 1);
  assert.equal(stats.fetchCalls.filter((c) => c.url.endsWith('/jobs')).length, 0);
  assert.equal(stats.propSetKeys.filter((k) => k === 'OCR_JOBS').length, 1);
  assert.equal(propsStore.get('OCR_PENDING'), undefined);

  assert.equal(batchPayload.items.length, 10);
  const savedJobs = JSON.parse(propsStore.get('OCR_JOBS'));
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
  const { sandbox, stats, propsStore } = createHarness({
    Date: FakeDate,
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

  const card = sandbox.onDriveItemsSelected({ drive: { selectedItems: items } });
  // 1 fetchAll wave total: buildDriveCard_ must reuse prefetched metadata for the 1 skipped + 7 failed items
  assert.equal(stats.fetchAllCalls, 1);
  assert.deepEqual(stats.fetchAllBatchSizes, [10]);
  assert.equal(stats.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch')).length, 1);
  assert.equal(stats.fetchCalls.filter((c) => c.url.endsWith('/jobs')).length, 0);
  assert.equal(stats.propSetKeys.filter((k) => k === 'OCR_JOBS').length, 1);
  assert.equal(JSON.parse(propsStore.get('OCR_JOBS')).length, 2);

  const paragraphs = allParagraphTexts(card);
  assert.ok(paragraphs.some((p) => p.includes('7 PDFs could not be started: The server queue is full. Try again in a minute.')));
  const rows = card.sections[0].widgets.filter((w) => w.type === 'decorated');
  assert.equal(rows[0].bottomLabel, 'OCR done, can be reverted');
  assert.equal(rows[1].bottomLabel, 'OCR started');
  assert.equal(rows[3].bottomLabel, 'Ready');
});

test('onOcrContinue batches OCR_PENDING for K=10 PDFs into 1 fetchAll, 1 POST /jobs/batch, and 1 OCR_JOBS write', () => {
  const now = 1_700_000_000_000;
  const FakeDate = { now: () => now };
  const items = makeItems(10);
  const { sandbox, stats, propsStore } = createHarness({
    Date: FakeDate,
    initialProps: {
      OCR_PENDING: JSON.stringify({ ids: items.map((it) => it.id), action: 'replace', lang: 'por+eng', t: now }),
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

  const resp = sandbox.onOcrContinue({ drive: { selectedItems: items } });
  assert.equal(stats.driveGetCalls, 0);
  assert.ok(stats.fetchAllCalls <= 1);
  assert.equal(stats.fetchAllCalls, 1);
  assert.equal(stats.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch')).length, 1);
  assert.equal(stats.fetchCalls.filter((c) => c.url.endsWith('/jobs')).length, 0);
  assert.equal(stats.propSetKeys.filter((k) => k === 'OCR_JOBS').length, 1);
  assert.equal(propsStore.get('OCR_PENDING'), undefined);
  assert.equal(JSON.parse(propsStore.get('OCR_JOBS')).length, 10);
  assert.equal(resp.notification.text, 'Started OCR for 10 PDFs.');
});

test('pending flatten action skips Drive metadata fetches in both onDriveItemsSelected and onOcrContinue', () => {
  const now = 1_700_000_000_000;
  const FakeDate = { now: () => now };
  const items = makeItems(10);

  for (const handlerName of ['onDriveItemsSelected', 'onOcrContinue']) {
    const { sandbox, stats, propsStore } = createHarness({
      Date: FakeDate,
      initialProps: {
        OCR_PENDING: JSON.stringify({ ids: items.map((it) => it.id), action: 'flatten', lang: 'por', t: now }),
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

    sandbox[handlerName]({ drive: { selectedItems: items } });
    assert.equal(stats.fetchAllCalls, 0, `${handlerName} should skip Drive metadata fetch for flatten`);
    assert.equal(stats.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch')).length, 1);
    assert.equal(stats.fetchCalls.filter((c) => c.url.endsWith('/jobs')).length, 0);
    assert.equal(stats.propSetKeys.filter((k) => k === 'OCR_JOBS').length, 1);
    assert.equal(JSON.parse(propsStore.get('OCR_JOBS')).length, 10);
  }
});

test('onOcrContinue handles HTTP 429 and HTTP 503 batch responses cleanly', () => {
  const now = 1_700_000_000_000;
  const FakeDate = { now: () => now };
  const items = makeItems(4);

  const h429 = createHarness({
    Date: FakeDate,
    initialProps: {
      OCR_PENDING: JSON.stringify({ ids: items.map((it) => it.id), action: 'replace', lang: 'por+eng', t: now }),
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
  const resp429 = h429.sandbox.onOcrContinue({ drive: { selectedItems: items } });
  assert.equal(h429.stats.fetchAllCalls, 1);
  assert.equal(h429.stats.fetchCalls.filter((c) => c.url.endsWith('/jobs/batch')).length, 1);
  assert.equal(h429.stats.propSetKeys.filter((k) => k === 'OCR_JOBS').length, 1);
  assert.equal(
    resp429.notification.text,
    'Started OCR for 2 PDFs. 2 failed (Active job limit reached (2 of 2 running). Wait for a job to finish before starting another.).'
  );

  const h503 = createHarness({
    Date: FakeDate,
    initialProps: {
      OCR_PENDING: JSON.stringify({ ids: items.map((it) => it.id), action: 'replace', lang: 'por+eng', t: now }),
    },
    onFetch(url) {
      if (url.endsWith('/jobs/batch')) return [503, { error: 'queue_full' }];
      throw new Error('Unexpected URL: ' + url);
    },
  });
  const resp503 = h503.sandbox.onOcrContinue({ drive: { selectedItems: items } });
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
    const { sandbox, stats, propsStore } = createHarness({
      Date: FakeDate,
      initialProps: {
        OCR_PENDING: JSON.stringify({ ids: items.map((it) => it.id), action: 'replace', lang: 'por+eng', t: now }),
      },
      onFetch(url) {
        if (url.endsWith('/jobs/batch')) return [404, { error: 'not found' }];
        serialCount++;
        if (serialCount <= 2) return [202, { jobId: `fallback_${serialCount}` }];
        return [failCode, failBody];
      },
    });

    const res = sandbox[handlerName]({ drive: { selectedItems: items } });
    // 1 batch attempt (404) + 2 accepted + 1 early-stop failure = 4 total submit calls (not 11)
    assert.equal(stats.fetchCalls.length, 4);
    assert.equal(stats.fetchAllCalls, 1);
    assert.equal(stats.propSetKeys.filter((k) => k === 'OCR_JOBS').length, 1);
    assert.equal(JSON.parse(propsStore.get('OCR_JOBS')).length, 2);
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
    Date: FakeDate,
    initialProps: {
      OCR_PENDING: JSON.stringify({ ids: items.map((it) => it.id), action: 'replace', lang: 'por+eng', t: now }),
    },
    onFetch(url) {
      if (url.endsWith('/jobs/batch')) return [401, { error: 'unauthorized' }];
      throw new Error('Unexpected URL: ' + url);
    },
  });
  const reauthCard = hDirect.sandbox.onDriveItemsSelected({ drive: { selectedItems: items } });
  assert.equal(hDirect.propsStore.get('OCR_PENDING'), undefined);
  assert.equal(reauthCard.header.title, 'Re-authorization required');
  assert.ok(allParagraphTexts(reauthCard).some((p) => p.includes('authorization for OCR for Drive has expired')));

  // 404 fallback accepts 2 jobs then hits 401 in onOcrContinue -> preserves the 2 accepted jobs & clears OCR_PENDING
  let serialCount = 0;
  const hFallback = createHarness({
    Date: FakeDate,
    initialProps: {
      OCR_PENDING: JSON.stringify({ ids: items.map((it) => it.id), action: 'replace', lang: 'por+eng', t: now }),
    },
    onFetch(url) {
      if (url.endsWith('/jobs/batch')) return [404, { error: 'not found' }];
      serialCount++;
      if (serialCount <= 2) return [202, { jobId: `pre_401_${serialCount}` }];
      return [401, { error: 'unauthorized' }];
    },
  });
  const contResp = hFallback.sandbox.onOcrContinue({ drive: { selectedItems: items } });
  assert.equal(hFallback.stats.fetchCalls.length, 4);
  assert.equal(hFallback.propsStore.get('OCR_PENDING'), undefined);
  assert.equal(hFallback.stats.propSetKeys.filter((k) => k === 'OCR_JOBS').length, 1);
  assert.deepEqual(
    JSON.parse(hFallback.propsStore.get('OCR_JOBS')).map((j) => j.jobId),
    ['pre_401_1', 'pre_401_2']
  );
  assert.ok(contResp.navigation && contResp.navigation.pushCard);
  assert.equal(contResp.navigation.pushCard.header.title, 'Re-authorization required');
  assert.ok(allParagraphTexts(contResp.navigation.pushCard).some((p) => p.includes('authorization for OCR for Drive has expired')));
});
