/**
 * OCR for Drive: Google Drive add-on that makes scanned PDFs searchable.
 *
 * One button does everything: "Start OCR" straightens sideways pages, splits double-page scans down the middle,
 * runs OCR and REPLACES the file with the searchable version. If the add-on has no access to the file yet, the same
 * button opens Drive's permission dialog and starts the OCR as soon as the user allows it. After an OCR, "Revert OCR"
 * takes the place of "Start OCR" and restores the original content. "Flatten and re-OCR" writes a separate
 * "<name> (flatten).pdf" so an existing OCR can be compared with ours.
 *
 * How it works: the card callback never carries the PDF (card callbacks stop at 30 s). It sends the file id to the OCR
 * server and returns at once. The credential is the user's own access token (scope drive.file) in the Authorization
 * header: the server checks that the token was issued for this add-on, identifies the user, downloads the PDF with that
 * token, does the work and writes the result back. "View OCR status" polls the server (own jobs only).
 *
 * Reverting needs no server state: when the server replaces a file it stores the id of the original revision, the md5
 * of its result and the date in the file's appProperties (private to this add-on). The file is "ours" while its md5
 * still equals that stored md5; if someone edits it afterwards, the add-on offers Start OCR again and the server
 * refuses to revert, so an edit is never thrown away.
 *
 * Privacy: the add-on keeps only the last 10 job ids and file names, plus a short-lived pending permission queue
 * (up to 10 file ids), in the user's own script properties. It never stores document content. The server URL below is
 * a placeholder replaced locally when the code is pasted into the editor; the repository does not hold the real value.
 */
var OCR_URL = '__OCR_URL__';
var OCR_VERSION = '0.1.5';
var PROP_JOBS = 'OCR_JOBS';
var PROP_PENDING = 'OCR_PENDING';
var PROP_LANG = 'OCR_LANG';
var DEFAULT_LANG = 'por+eng';
var FALLBACK_LANGS = ['por', 'eng', 'ara', 'heb'];
var LANG_CACHE_KEY = 'OCR_SERVER_LANGS';
var LANG_CACHE_TTL_S = 6 * 60 * 60;
var LANG_NAMES = {
  por: 'Portuguese',
  eng: 'English',
  ara: 'Arabic',
  heb: 'Hebrew'
};
var MAX_JOBS = 10;
var MAX_SELECTION = 10;
var PENDING_TTL_MS = 5 * 60 * 1000;
var PDF = 'application/pdf';

var OCR_ERRORS = {
  already_searchable: 'the PDF already has text on every page (use Flatten to redo it as a copy)',
  not_pdf: 'not a PDF',
  no_parents: 'could not confirm the file\'s folder, nothing was created',
  too_large: 'file is over the size limit',
  too_many_pages: 'too many pages',
  invalid_pdf: 'invalid or password-protected PDF',
  overlay_unavailable: 'the text layer cannot be added without re-encoding the pages, so the file was left alone (try Flatten)',
  file_changed: 'the file was edited in the meantime, so nothing was changed',
  nothing_to_revert: 'nothing to revert: this file was not OCR\'d by this add-on',
  revision_unavailable: 'the original version is not available, so nothing was changed',
  replace_failed: 'Drive did not accept the new content',
  drive_not_found: 'no access to the file: grant access and try again',
  drive_forbidden: 'no permission to edit this file',
  drive_auth: 'authorization expired, try again',
  drive_unreachable: 'Drive did not respond, try again',
  drive_error: 'Drive error, try again',
  created_elsewhere: 'Drive created the result in a different folder, please check',
  internal: 'internal error'
};

var OCR_STATUS = { queued: 'waiting in the queue', running: 'processing', done: 'done', error: 'failed' };
var OCR_DONE = { replace: 'done, file replaced', flatten: 'done, new copy created', revert: 'done, original restored' };

function orderLangs_(langs) {
  var seen = {};
  var ordered = [];
  FALLBACK_LANGS.forEach(function (code) {
    if (langs.indexOf(code) !== -1 && !seen[code]) {
      seen[code] = true;
      ordered.push(code);
    }
  });
  langs.slice().sort().forEach(function (code) {
    if (code && code !== 'osd' && !seen[code]) {
      seen[code] = true;
      ordered.push(code);
    }
  });
  return ordered;
}

/** Returns installed server language codes, cached in ScriptCache with a 4-language fallback. */
function getAvailableLangs_() {
  var cache = CacheService.getScriptCache();
  try {
    var cached = cache.get(LANG_CACHE_KEY);
    if (cached) {
      var parsed = JSON.parse(cached);
      if (Array.isArray(parsed) && parsed.length) return parsed;
    }
  } catch (err) { /* ignore corrupt cache */ }
  try {
    var res = UrlFetchApp.fetch(OCR_URL + '/health', { muteHttpExceptions: true });
    if (res.getResponseCode() === 200) {
      var body = JSON.parse(res.getContentText());
      if (Array.isArray(body.languages) && body.languages.length) {
        var cleaned = orderLangs_(body.languages.filter(function (c) { return typeof c === 'string' && c && c !== 'osd'; }));
        if (cleaned.length) {
          try { cache.put(LANG_CACHE_KEY, JSON.stringify(cleaned), LANG_CACHE_TTL_S); } catch (err) { /* ignore */ }
          return cleaned;
        }
      }
    }
  } catch (err) { /* fall back to default installed languages */ }
  return FALLBACK_LANGS.slice();
}

function getUserLang_() {
  var saved = PropertiesService.getUserProperties().getProperty(PROP_LANG);
  return saved || DEFAULT_LANG;
}

function getSelectedLangs_(available) {
  var saved = getUserLang_().split('+').filter(function (c) { return c && available.indexOf(c) !== -1; });
  if (saved.length) return saved;
  var defaults = DEFAULT_LANG.split('+').filter(function (c) { return available.indexOf(c) !== -1; });
  return defaults.length ? defaults : available.slice(0, 1);
}

function extractLangSelection_(e) {
  if (!e) return null;
  var common = e.commonEventObject && e.commonEventObject.formInputs && e.commonEventObject.formInputs.ocr_lang;
  if (common && common.stringInputs && Array.isArray(common.stringInputs.value)) {
    return common.stringInputs.value.filter(Boolean);
  }
  if (e.formInputs && Array.isArray(e.formInputs.ocr_lang)) {
    return e.formInputs.ocr_lang.filter(Boolean);
  }
  return [];
}

function buildLangSection_() {
  var available = getAvailableLangs_();
  var selected = getSelectedLangs_(available);
  var input = CardService.newSelectionInput()
    .setType(CardService.SelectionInputType.CHECK_BOX)
    .setTitle('OCR languages')
    .setFieldName('ocr_lang')
    .setOnChangeAction(CardService.newAction().setFunctionName('onOcrLangChange'));
  available.forEach(function (code) {
    input.addItem(LANG_NAMES[code] || code, code, selected.indexOf(code) !== -1);
  });
  return CardService.newCardSection()
    .addWidget(input)
    .addWidget(CardService.newTextParagraph().setText('Choose one or more languages to recognize.'));
}

function buildHomepageCard_() {
  return CardService.newCardBuilder()
    .setHeader(CardService.newCardHeader().setTitle('OCR for Drive').setSubtitle('Version ' + OCR_VERSION))
    .addSection(CardService.newCardSection()
      .addWidget(CardService.newTextParagraph().setText('Select a scanned PDF in Drive and click Start OCR. The file is straightened if needed, double-page scans are split in half, and the file is replaced with a searchable version. You can revert it afterwards.')))
    .addSection(buildLangSection_())
    .addSection(CardService.newCardSection()
      .addWidget(CardService.newTextButton().setText('View OCR status')
        .setOnClickAction(CardService.newAction().setFunctionName('onOcrStatus'))))
    .build();
}

function onHomepage() {
  return [buildHomepageCard_()];
}

function onOcrLangChange(e) {
  var selected = extractLangSelection_(e) || [];
  var props = PropertiesService.getUserProperties();
  if (!selected.length) {
    props.setProperty(PROP_LANG, DEFAULT_LANG);
    var items = e && e.drive && e.drive.selectedItems;
    var card = (items && items.length) ? buildDriveCard_(items, [], {}, [], 'replace') : buildHomepageCard_();
    return CardService.newActionResponseBuilder()
      .setNotification(CardService.newNotification().setText('Select at least one language; reset to Portuguese and English.'))
      .setNavigation(CardService.newNavigation().updateCard(card))
      .build();
  }
  props.setProperty(PROP_LANG, selected.join('+'));
  return CardService.newActionResponseBuilder().build();
}

/** Escapes HTML special characters for CardService.TextParagraph widgets. */
function escapeHtml_(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** True when the file is the result of an OCR by this add-on and has not been edited since. */
function isOurResult_(id) {
  try {
    var f = Drive.Files.get(id, { fields: 'md5Checksum,appProperties' });
    var p = f.appProperties || {};
    return !!(p.ocrPrevRev && p.ocrMd5 && p.ocrMd5 === f.md5Checksum);
  } catch (err) { return false; }
}

function loadPending_() {
  var raw = PropertiesService.getUserProperties().getProperty(PROP_PENDING);
  if (!raw) return null;
  var p;
  try { p = JSON.parse(raw); } catch (err) { clearPending_(); return null; }
  if (!p || typeof p.t !== 'number' || Date.now() - p.t >= PENDING_TTL_MS) {
    clearPending_();
    return null;
  }
  var ids = [];
  if (Array.isArray(p.ids)) {
    p.ids.forEach(function (id) {
      if (typeof id === 'string' && id && ids.indexOf(id) === -1 && ids.length < MAX_SELECTION) ids.push(id);
    });
  } else if (typeof p.id === 'string' && p.id) {
    ids.push(p.id);
  }
  if (!ids.length) {
    clearPending_();
    return null;
  }
  return {
    ids: ids,
    action: p.action || 'replace',
    lang: typeof p.lang === 'string' && p.lang ? p.lang : null,
    t: p.t
  };
}

function savePending_(ids, action, lang) {
  var unique = [];
  (ids || []).forEach(function (id) {
    if (typeof id === 'string' && id && unique.indexOf(id) === -1 && unique.length < MAX_SELECTION) unique.push(id);
  });
  if (!unique.length) {
    clearPending_();
    return;
  }
  PropertiesService.getUserProperties().setProperty(
    PROP_PENDING,
    JSON.stringify({ ids: unique, action: action || 'replace', lang: lang || getUserLang_(), t: Date.now() })
  );
}

function clearPending_() { PropertiesService.getUserProperties().deleteProperty(PROP_PENDING); }

function actionStartedLabel_(action) {
  return { replace: 'OCR started', flatten: 'Flatten started', revert: 'Revert started' }[action] || 'OCR started';
}

function formatBatchSummary_(action, counts) {
  var started = counts.started || 0;
  var queued = counts.queued || 0;
  var skipped = counts.skipped || 0;
  var failed = counts.failed || 0;
  var label = { replace: 'OCR', flatten: 'Flatten', revert: 'Revert' }[action] || 'OCR';
  var parts = [];
  if (started) parts.push('Started ' + label + ' for ' + started + (started === 1 ? ' PDF.' : ' PDFs.'));
  if (queued) parts.push(queued + ' queued for access.');
  if (skipped) parts.push(skipped + ' skipped.');
  if (failed) {
    parts.push(failed === 1 && counts.lastError
      ? '1 failed (' + counts.lastError + ').'
      : failed + ' failed.');
  }
  return parts.length ? parts.join(' ') : 'Select a PDF first.';
}

/** Sends one job to the server. Returns a short message for the user. */
function startJob_(item, action, lang) {
  var activeLang = lang || getUserLang_();
  var res = UrlFetchApp.fetch(OCR_URL + '/jobs', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    payload: JSON.stringify({ fileId: item.id, action: action, lang: activeLang })
  });
  var code = res.getResponseCode();
  if (code === 429) throw new Error('usage limit reached, try again later');
  if (code === 503) throw new Error('the server queue is full, try again in a minute');
  if (code !== 202) throw new Error('server error (HTTP ' + code + ')');
  var props = PropertiesService.getUserProperties();
  var jobs = JSON.parse(props.getProperty(PROP_JOBS) || '[]');
  jobs.push({ jobId: JSON.parse(res.getContentText()).jobId, title: item.title, action: action, startedAt: Date.now() });
  props.setProperty(PROP_JOBS, JSON.stringify(jobs.slice(-MAX_JOBS)));
  return { replace: 'OCR started: ', flatten: 'Flatten started: ', revert: 'Revert started: ' }[action] + item.title;
}

function buildDriveCard_(allItems, startedMessages, startedIds, remainingQueue, pendingAction) {
  allItems = allItems || [];
  startedMessages = startedMessages || [];
  startedIds = startedIds || {};
  remainingQueue = remainingQueue || [];
  pendingAction = pendingAction || 'replace';

  var truncated = allItems.length > MAX_SELECTION;
  var items = allItems.slice(0, MAX_SELECTION);
  var queuedSet = {};
  remainingQueue.forEach(function (id) { queuedSet[id] = true; });

  var readyCount = 0, needAccessCount = 0, revertibleCount = 0, startedCount = 0, skippedCount = 0, pdfs = 0;
  var rows = items.map(function (it) {
    var note;
    if (it.mimeType !== PDF) {
      note = 'Not a PDF (skipped)';
      skippedCount++;
    } else {
      pdfs++;
      if (startedIds[it.id]) {
        note = actionStartedLabel_(startedIds[it.id]);
        startedCount++;
      } else if (it.addonHasFileScopePermission !== true) {
        note = 'Needs permission';
        needAccessCount++;
      } else if (isOurResult_(it.id)) {
        note = 'OCR done, can be reverted';
        revertibleCount++;
      } else {
        note = 'Ready';
        readyCount++;
      }
    }
    return { title: it.title, note: note };
  });

  var card = CardService.newCardBuilder()
    .setHeader(CardService.newCardHeader().setTitle('OCR for Drive').setSubtitle('Version ' + OCR_VERSION));

  // Section 1: Selection Summary
  var summarySection = CardService.newCardSection()
    .setHeader('Selected files (' + items.length + ')');
  if (truncated) {
    summarySection.addWidget(CardService.newTextParagraph().setText(
      '<b>Only the first ' + MAX_SELECTION + ' of ' + allItems.length + ' selected files are shown and processed.</b>'
    ));
  }
  startedMessages.forEach(function (m) {
    summarySection.addWidget(CardService.newTextParagraph().setText('<b>' + escapeHtml_(m) + '</b>'));
  });
  var summaryParts = [];
  if (readyCount) summaryParts.push(readyCount + (readyCount === 1 ? ' PDF ready' : ' PDFs ready'));
  if (needAccessCount) summaryParts.push(needAccessCount + (needAccessCount === 1 ? ' needs access' : ' need access'));
  if (revertibleCount) summaryParts.push(revertibleCount + ' revertible');
  if (startedCount) summaryParts.push(startedCount + ' started');
  if (skippedCount) summaryParts.push(skippedCount + ' skipped');
  summarySection.addWidget(CardService.newTextParagraph().setText(
    summaryParts.length ? summaryParts.join(', ') + '.' : 'No files selected.'
  ));
  rows.forEach(function (row) {
    summarySection.addWidget(CardService.newDecoratedText()
      .setText(escapeHtml_(row.title))
      .setBottomLabel(row.note)
      .setWrapText(true));
  });
  card.addSection(summarySection);

  // Section 2: Primary Actions
  var actionsSection = CardService.newCardSection();
  var unqueuedNeedAccess = 0;
  items.forEach(function (it) {
    if (it.mimeType === PDF && !startedIds[it.id] && it.addonHasFileScopePermission !== true && !queuedSet[it.id]) {
      unqueuedNeedAccess++;
    }
  });
  var toStart = readyCount + unqueuedNeedAccess;
  var hasActions = false;

  if (toStart > 0 || (remainingQueue.length > 0 && pendingAction === 'replace')) {
    var noticeText = (toStart + remainingQueue.length) === 1
      ? 'Start OCR replaces the PDF in place. The original version is kept in Google Drive storage and can be reverted.'
      : 'Start OCR replaces each PDF in place. The original version is kept in Google Drive storage and can be reverted.';
    actionsSection.addWidget(CardService.newTextParagraph().setText(noticeText));
  }
  if (toStart > 0) {
    actionsSection.addWidget(CardService.newTextButton()
      .setText('Start OCR (' + toStart + ')')
      .setTextButtonStyle(CardService.TextButtonStyle.FILLED)
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrStart')));
    hasActions = true;
  }
  if (remainingQueue.length > 0) {
    actionsSection.addWidget(CardService.newTextButton()
      .setText('Grant access to next PDF (' + remainingQueue.length + ' left)')
      .setTextButtonStyle(CardService.TextButtonStyle.FILLED)
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrContinue')));
    actionsSection.addWidget(CardService.newTextButton()
      .setText('Cancel')
      .setTextButtonStyle(CardService.TextButtonStyle.TEXT)
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrCancelQueue')));
    hasActions = true;
  }
  if (revertibleCount > 0) {
    actionsSection.addWidget(CardService.newTextButton()
      .setText('Revert OCR (' + revertibleCount + ')')
      .setTextButtonStyle(CardService.TextButtonStyle.TEXT)
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrRevert')));
    hasActions = true;
  }
  if (!hasActions) {
    actionsSection.addWidget(CardService.newTextParagraph().setText(
      startedCount > 0
        ? 'OCR is running in the background. Open View OCR status below to track progress.'
        : 'Select at least one PDF to run OCR.'
    ));
  }
  card.addSection(actionsSection);

  // Section 3: OCR Languages
  card.addSection(buildLangSection_());

  // Section 4: Collapsible Advanced Options
  if (pdfs > 0) {
    var advancedSection = CardService.newCardSection()
      .setHeader('Advanced options')
      .setCollapsible(true)
      .setNumUncollapsibleWidgets(0)
      .addWidget(CardService.newTextParagraph().setText(
        'Creates a separate, larger 300 DPI grayscale copy so you can compare against existing OCR without changing the original file.'
      ))
      .addWidget(CardService.newTextButton()
        .setText('Flatten and re-OCR (new copy)')
        .setTextButtonStyle(CardService.TextButtonStyle.TEXT)
        .setOnClickAction(CardService.newAction().setFunctionName('onOcrFlatten')));
    card.addSection(advancedSection);
  }

  // Fixed Footer: Status Navigation
  card.setFixedFooter(CardService.newFixedFooter()
    .setPrimaryButton(CardService.newTextButton()
      .setText('View OCR status')
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrStatus'))));

  return card.build();
}

/**
 * Contextual card. If a permission queue is active and Drive now says we have access to a queued PDF, the job starts
 * here right after the user clicked Allow, and a Continue button guides the user through any remaining queued PDFs.
 */
function onDriveItemsSelected(e) {
  var allItems = (e && e.drive && e.drive.selectedItems) || [];
  var items = allItems.slice(0, MAX_SELECTION);
  var itemsById = {};
  items.forEach(function (it) { itemsById[it.id] = it; });

  var pending = loadPending_();
  var pendingAction = pending ? pending.action : 'replace';
  var startedIds = {};
  var startedMessages = [];
  var remainingQueue = [];
  if (pending) {
    pending.ids.forEach(function (id) {
      var it = itemsById[id];
      if (!it || it.mimeType !== PDF) return;
      if (it.addonHasFileScopePermission === true) {
        if (pending.action === 'revert' && !isOurResult_(it.id)) return;
        try {
          startedMessages.push(startJob_(it, pending.action, pending.lang));
          startedIds[it.id] = pending.action;
        } catch (err) {
          startedMessages.push(String(err.message || err).slice(0, 140));
        }
      } else {
        remainingQueue.push(id);
      }
    });
    if (remainingQueue.length) savePending_(remainingQueue, pending.action, pending.lang);
    else clearPending_();
  }
  return buildDriveCard_(allItems, startedMessages, startedIds, remainingQueue, pendingAction);
}

function notify_(text) {
  return CardService.newActionResponseBuilder().setNotification(CardService.newNotification().setText(text)).build();
}

/**
 * Runs `action` on up to MAX_SELECTION selected PDFs the add-on can already touch. All selected PDFs without access
 * are stored in a bounded pending queue and requested one per click (Google Drive allows only one requestFileScope
 * dialog per user click); each granted PDF auto-starts in onDriveItemsSelected.
 */
function runAction_(e, action) {
  var items = ((e && e.drive && e.drive.selectedItems) || []).slice(0, MAX_SELECTION);
  var formLangs = extractLangSelection_(e);
  var lang = (formLangs && formLangs.length) ? formLangs.join('+') : getUserLang_();
  var counts = { started: 0, queued: 0, skipped: 0, failed: 0, lastError: '' };
  var needAccessIds = [];
  items.forEach(function (it) {
    if (it.mimeType !== PDF) { counts.skipped++; return; }
    if (it.addonHasFileScopePermission !== true) { needAccessIds.push(it.id); return; }
    if (action === 'revert' && !isOurResult_(it.id)) { counts.skipped++; return; }
    try {
      startJob_(it, action, lang);
      counts.started++;
    } catch (err) {
      counts.failed++;
      counts.lastError = String(err.message || err).slice(0, 140);
    }
  });
  if (needAccessIds.length) {
    counts.queued = needAccessIds.length;
    savePending_(needAccessIds, action, lang);
    return CardService.newDriveItemsSelectedActionResponseBuilder().requestFileScope(needAccessIds[0]).build();
  }
  return notify_(formatBatchSummary_(action, counts));
}

function onOcrStart(e) { return runAction_(e, 'replace'); }
function onOcrFlatten(e) { return runAction_(e, 'flatten'); }
function onOcrRevert(e) { return runAction_(e, 'revert'); }

/** Requests file access for the next queued PDF, starting any queued PDFs that already gained access. */
function onOcrContinue(e) {
  var pending = loadPending_();
  if (!pending || !pending.ids.length) return notify_('No pending permission requests.');

  var items = ((e && e.drive && e.drive.selectedItems) || []).slice(0, MAX_SELECTION);
  var itemsById = {};
  items.forEach(function (it) { itemsById[it.id] = it; });

  var counts = { started: 0, queued: 0, skipped: 0, failed: 0, lastError: '' };
  var remaining = [];
  pending.ids.forEach(function (id) {
    var it = itemsById[id];
    if (!it || it.mimeType !== PDF) { counts.skipped++; return; }
    if (it.addonHasFileScopePermission === true) {
      if (pending.action === 'revert' && !isOurResult_(it.id)) { counts.skipped++; return; }
      try {
        startJob_(it, pending.action, pending.lang);
        counts.started++;
      } catch (err) {
        counts.failed++;
        counts.lastError = String(err.message || err).slice(0, 140);
      }
    } else {
      remaining.push(id);
    }
  });

  if (remaining.length) {
    savePending_(remaining, pending.action, pending.lang);
    return CardService.newDriveItemsSelectedActionResponseBuilder().requestFileScope(remaining[0]).build();
  }
  clearPending_();
  return notify_(formatBatchSummary_(pending.action, counts));
}

/** Clears the pending permission queue and refreshes the contextual card. */
function onOcrCancelQueue(e) {
  clearPending_();
  return CardService.newActionResponseBuilder()
    .setNavigation(CardService.newNavigation().updateCard(onDriveItemsSelected(e)))
    .setNotification(CardService.newNotification().setText('Pending permission queue cleared.'))
    .build();
}

function buildStatusCard_() {
  var jobs = JSON.parse(PropertiesService.getUserProperties().getProperty(PROP_JOBS) || '[]');
  var section = CardService.newCardSection();
  if (!jobs.length) section.addWidget(CardService.newTextParagraph().setText('No OCR jobs yet.'));
  jobs.slice().reverse().forEach(function (j) {
    var st;
    try {
      var res = UrlFetchApp.fetch(OCR_URL + '/jobs/' + j.jobId,
        { headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true });
      st = res.getResponseCode() === 200 ? JSON.parse(res.getContentText())
        : { status: 'expired', note: 'no longer on the server' };
    } catch (err) { st = { status: 'unreachable', note: 'could not reach the server' }; }
    var label = st.note || (st.status === 'done' ? (OCR_DONE[st.action || j.action] || 'done') : (OCR_STATUS[st.status] || st.status));
    var line = j.title + ': ' + label;
    if (st.error) line += ' (' + (OCR_ERRORS[st.error] || st.error) + ')';
    if (st.status === 'done' && st.action === 'replace') {
      var extra = [];
      if (st.rotated) extra.push('rotated ' + st.rotated + '\u00b0');
      if (st.split) extra.push(st.split + (st.split === 1 ? ' page split' : ' pages split'));
      if (extra.length) line += ' (' + extra.join(', ') + ')';
    }
    if (st.pages) line += ', ' + st.pages + (st.pages === 1 ? ' page' : ' pages');
    if (st.run_s !== undefined) line += ', ' + st.run_s + ' s';
    section.addWidget(CardService.newTextParagraph().setText(escapeHtml_(line)));
    if (st.result_id && st.status === 'done') {
      section.addWidget(CardService.newTextButton().setText('Open file')
        .setOpenLink(CardService.newOpenLink().setUrl('https://drive.google.com/file/d/' + st.result_id + '/view')));
    }
  });
  section.addWidget(CardService.newTextButton().setText('Refresh')
    .setOnClickAction(CardService.newAction().setFunctionName('onOcrStatusRefresh')));
  return CardService.newCardBuilder().setHeader(CardService.newCardHeader().setTitle('OCR status').setSubtitle('Version ' + OCR_VERSION)).addSection(section).build();
}

function onOcrStatus() {
  return CardService.newActionResponseBuilder()
    .setNavigation(CardService.newNavigation().pushCard(buildStatusCard_())).build();
}

function onOcrStatusRefresh() {
  return CardService.newActionResponseBuilder()
    .setNavigation(CardService.newNavigation().updateCard(buildStatusCard_())).build();
}

/**
 * Developer helper: run ONCE from the editor after switching the Cloud project or revoking access. It has no
 * try/catch on purpose, so the editor opens the consent screen for ALL manifest scopes (card callbacks catch their
 * errors and never trigger the request).
 */
function authorize() {
  UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo', {
    method: 'post',
    payload: { access_token: ScriptApp.getOAuthToken() },
    muteHttpExceptions: true
  });
  var about = Drive.About.get({ fields: 'user(permissionId)' });  // advanced service: needs drive.file
  Logger.log('authorized, drive.file ok: ' + (about && about.user ? 'yes' : 'no'));
}
