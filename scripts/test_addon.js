#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const CODE_PATH = path.resolve(__dirname, '..', 'addon', 'Code.gs');
const CODE_SRC = fs.readFileSync(CODE_PATH, 'utf8');

function createHarness(options = {}) {
  const userProps = new Map(Object.entries(options.initialProps || {}));
  const recordedParagraphs = [];
  const recordedNotifications = [];
  const fetchHandler = options.fetchHandler || ((url, params) => {
    if (params && params.method === 'post' && url.endsWith('/jobs/batch')) {
      const body = JSON.parse(params.payload || '{}');
      const items = body.items || [];
      return {
        getResponseCode: () => 200,
        getContentText: () => JSON.stringify({
          results: items.map((it, i) => ({
            fileId: it.fileId,
            http: 202,
            status: 'queued',
            jobId: 'job-' + (i + 1),
          })),
        }),
      };
    }
    return {
      getResponseCode: () => 202,
      getContentText: () => JSON.stringify({ jobId: 'job-1' }),
    };
  });

  const CardService = {
    TextButtonStyle: { TEXT: 'TEXT', FILLED: 'FILLED' },
    SelectionInputType: { CHECK_BOX: 'CHECK_BOX' },
    newSelectionInput() {
      const s = { type: 'SelectionInput', items: [] };
      return {
        setType(t) { s.inputType = t; return this; },
        setTitle(t) { s.title = t; return this; },
        setFieldName(f) { s.fieldName = f; return this; },
        setOnChangeAction(a) { s.action = a; return this; },
        addItem(text, value, selected) { s.items.push({ text, value, selected }); return this; },
        s,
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
    newFixedFooter() {
      const f = { primary: null, secondary: null };
      return {
        setPrimaryButton(b) { f.primary = b; return this; },
        setSecondaryButton(b) { f.secondary = b; return this; },
        f,
      };
    },
    newCardHeader() {
      const header = {};
      return {
        setTitle(t) { header.title = t; return this; },
        setSubtitle(s) { header.subtitle = s; return this; },
      };
    },
    newCardSection() {
      const widgets = [];
      let header = null;
      return {
        setHeader(h) { header = h; return this; },
        setCollapsible() { return this; },
        setNumUncollapsibleWidgets() { return this; },
        addWidget(w) { widgets.push(w); return this; },
        get header() { return header; },
        widgets,
      };
    },
    newFixedFooter() {
      const f = {};
      return {
        setPrimaryButton(b) { f.primaryButton = b; return this; },
        setSecondaryButton(b) { f.secondaryButton = b; return this; },
      };
    },
    newTextParagraph() {
      const p = { type: 'TextParagraph', text: null };
      return {
        setText(t) {
          p.text = t;
          recordedParagraphs.push({ text: t });
          return this;
        },
        p,
      };
    },
    newDecoratedText() {
      const d = { type: 'DecoratedText', text: null, bottomLabel: null };
      return {
        setText(t) {
          d.text = t;
          recordedParagraphs.push({ text: t });
          return this;
        },
        setBottomLabel(l) { d.bottomLabel = l; return this; },
        setTopLabel(l) { d.topLabel = l; return this; },
        setWrapText() { return this; },
        d,
      };
    },
    newTextButton() {
      const b = { type: 'TextButton' };
      return {
        setText(t) { b.text = t; return this; },
        setTextButtonStyle(s) { b.style = s; return this; },
        setOnClickAction(a) { b.action = a; return this; },
        setOpenLink(l) { b.link = l; return this; },
      };
    },
    newAction() {
      const a = {};
      return {
        setFunctionName(fn) { a.fn = fn; return this; },
      };
    },
    newOpenLink() {
      const l = {};
      return {
        setUrl(u) { l.url = u; return this; },
      };
    },
    newActionResponseBuilder() {
      const r = {};
      return {
        setNotification(n) { r.notification = n; return this; },
        setNavigation(nav) { r.navigation = nav; return this; },
        build() { return r; },
      };
    },
    newNotification() {
      const n = {};
      return {
        setText(t) {
          n.text = t;
          recordedNotifications.push(t);
          return this;
        },
      };
    },
    newNavigation() {
      const nav = {};
      return {
        pushCard(c) { nav.pushCard = c; return this; },
        updateCard(c) { nav.updateCard = c; return this; },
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

  const PropertiesService = {
    getUserProperties() {
      return {
        getProperty(k) { return userProps.has(k) ? userProps.get(k) : null; },
        setProperty(k, v) { userProps.set(k, String(v)); },
        deleteProperty(k) { userProps.delete(k); },
      };
    },
  };

  const UrlFetchApp = {
    fetch(url, params) {
      return fetchHandler(url, params);
    },
    fetchAll(reqs) {
      return reqs.map(() => ({
        getResponseCode: () => 200,
        getContentText: () => JSON.stringify({ md5Checksum: 'abc', appProperties: {} }),
      }));
    },
  };

  const ScriptApp = {
    getOAuthToken() { return 'test-oauth-token'; },
  };

  const Drive = {
    Files: {
      get() { return { md5Checksum: 'abc', appProperties: {} }; },
    },
    About: {
      get() { return { user: { permissionId: '1' } }; },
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

  const Logger = { log() {} };

  const sandbox = {
    CardService,
    CacheService,
    PropertiesService,
    UrlFetchApp,
    ScriptApp,
    Drive,
    Logger,
    Date,
    JSON,
    String,
    Error,
    encodeURIComponent,
  };

  vm.createContext(sandbox);
  vm.runInContext(CODE_SRC, sandbox, { filename: 'addon/Code.gs' });

  return { sandbox, userProps, recordedParagraphs, recordedNotifications };
}

function testEscapeHtmlUnit() {
  const { sandbox } = createHarness();
  assert.equal(sandbox.escapeHtml_(null), '');
  assert.equal(sandbox.escapeHtml_(undefined), '');
  assert.equal(sandbox.escapeHtml_(''), '');
  assert.equal(sandbox.escapeHtml_('R&D report.pdf'), 'R&amp;D report.pdf');
  assert.equal(
    sandbox.escapeHtml_('<b>Canary</b> <a href="https://example.invalid">link</a>.pdf'),
    '&lt;b&gt;Canary&lt;/b&gt; &lt;a href=&quot;https://example.invalid&quot;&gt;link&lt;/a&gt;.pdf'
  );
  assert.equal(
    sandbox.escapeHtml_("O'Reilly & \"Friends\" <1>.pdf"),
    'O&#39;Reilly &amp; &quot;Friends&quot; &lt;1&gt;.pdf'
  );
  assert.equal(sandbox.escapeHtml_(42), '42');
}

function testCanaryAcrossAllTextParagraphSinks() {
  const canaryTitle = '<b>Canary</b> <a href="https://example.invalid">link</a>.pdf';
  const canaryNote = '<b>note</b> <a href="https://example.invalid">click</a>';
  const canaryError = '<i>err</i> <a href="https://example.invalid">bad</a>';

  const h = createHarness({
    fetchHandler(url, params) {
      if (params && params.method === 'post' && url.endsWith('/jobs')) {
        return {
          getResponseCode: () => 202,
          getContentText: () => JSON.stringify({ jobId: 'job-canary' }),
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
      if (url.endsWith('/jobs/job-canary')) {
        return {
          getResponseCode: () => 200,
          getContentText: () => JSON.stringify({
            status: 'error',
            note: canaryNote,
            error: canaryError,
          }),
        };
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  // 1. onDriveItemsSelected without a pending job
  h.sandbox.onDriveItemsSelected({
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
  h.userProps.set('OCR_PENDING', JSON.stringify({
    id: 'file-1',
    action: 'replace',
    t: Date.now(),
  }));
  h.sandbox.onDriveItemsSelected({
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
  const storedJobs = JSON.parse(h.userProps.get('OCR_JOBS'));
  assert.equal(storedJobs.length, 1);
  assert.equal(storedJobs[0].title, canaryTitle);

  // 3. onOcrStatus (exercises buildStatusCard_ -> TextParagraph)
  h.sandbox.onOcrStatus();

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
}

function testErrorMessageEscapingInPendingStart() {
  const h = createHarness({
    fetchHandler() {
      throw new Error('<b>Boom</b> <a href="https://example.invalid">x</a>');
    },
  });

  h.userProps.set('OCR_PENDING', JSON.stringify({
    id: 'file-err',
    action: 'replace',
    t: Date.now(),
  }));

  h.sandbox.onDriveItemsSelected({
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
}

function testNotifyRemainsPlainText() {
  const canaryError = '<b>Canary</b> & R&D';
  const h = createHarness({
    fetchHandler() {
      throw new Error(canaryError);
    },
  });

  h.sandbox.onOcrStart({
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
}

testEscapeHtmlUnit();
testCanaryAcrossAllTextParagraphSinks();
testErrorMessageEscapingInPendingStart();
testNotifyRemainsPlainText();
console.log('All addon HTML-escaping tests passed.');
