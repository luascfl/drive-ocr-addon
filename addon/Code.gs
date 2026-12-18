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
 * Privacy: the add-on keeps only the last 10 job ids and file names, plus at most one pending permission request, in
 * the user's own script properties. It never stores document content. The server URL below is a placeholder replaced
 * locally when the code is pasted into the editor; the repository does not hold the real value.
 */
var OCR_URL = '__OCR_URL__';
var OCR_VERSION = '0.1.5';
var PROP_JOBS = 'OCR_JOBS';
var PROP_PENDING = 'OCR_PENDING';
var MAX_JOBS = 10;
var PENDING_TTL_MS = 5 * 60 * 1000;
var PDF = 'application/pdf';

var OCR_ERRORS = {
  already_searchable: {
    title: 'Already searchable',
    detail: 'Every page already has text. Your original file was not changed.'
  },
  not_pdf: {
    title: 'Not a PDF',
    detail: 'Only PDF files can be processed.'
  },
  no_parents: {
    title: 'Folder not confirmed',
    detail: 'Move this file into a Drive folder and try again, or use Start OCR to replace the file in place.'
  },
  too_large: {
    title: 'File too large',
    detail: 'This file exceeds the size limit. Compress or split the PDF and try again.'
  },
  too_many_pages: {
    title: 'Too many pages',
    detail: 'This PDF exceeds the page limit. Split the PDF and try again.'
  },
  invalid_pdf: {
    title: 'Invalid PDF',
    detail: 'The file is corrupted or password-protected. Remove any password protection and try again.'
  },
  overlay_unavailable: {
    title: 'Overlay unavailable',
    detail: 'The text layer cannot be added without re-encoding pages. Your original file was not changed.'
  },
  file_changed: {
    title: 'File changed',
    detail: 'The file was edited while OCR was running, so nothing was changed.'
  },
  nothing_to_revert: {
    title: 'Nothing to revert',
    detail: 'This file was not OCR\'d by this add-on.'
  },
  revision_unavailable: {
    title: 'Original version unavailable',
    detail: 'The original version could not be preserved or found, so nothing was changed.'
  },
  replace_failed: {
    title: 'Replace failed',
    detail: 'Google Drive did not accept the updated file.'
  },
  drive_not_found: {
    title: 'File access missing',
    detail: 'OCR for Drive does not have access to this file. Grant access and try again.'
  },
  drive_forbidden: {
    title: 'Permission denied',
    detail: 'You do not have permission to edit this file in Google Drive.'
  },
  drive_auth: {
    title: 'Authorization expired',
    detail: 'Your Google Drive authorization expired. Re-authorize the add-on and try again.'
  },
  drive_unreachable: {
    title: 'Drive unreachable',
    detail: 'Google Drive did not respond.'
  },
  drive_error: {
    title: 'Drive error',
    detail: 'Google Drive returned a temporary error.'
  },
  created_elsewhere: {
    title: 'Created in another folder',
    detail: 'Google Drive saved the copy in a different folder. Check My Drive for the file.'
  },
  internal: {
    title: 'Internal error',
    detail: 'An unexpected server error occurred.'
  }
};

var OCR_STATUS = { queued: 'Waiting in the queue', running: 'Processing', done: 'Done', error: 'Failed' };
var OCR_DONE = { replace: 'Done, file replaced', flatten: 'Done, new copy created', revert: 'Done, original restored' };

function parseJsonSafe_(text) {
  try { return JSON.parse(text || '{}'); } catch (e) { return {}; }
}

function formatQuotaError_(body) {
  var d = (body && body.error_details) || {};
  if (body && body.error === 'active_limit') {
    if (d.active !== undefined && d.max_active !== undefined) {
      return 'Active job limit reached (' + d.active + ' of ' + d.max_active + ' running). Wait for a job to finish before starting another.';
    }
    return 'Active job limit reached. Wait for a running job to finish before starting another.';
  }
  if (body && body.error === 'daily_limit') {
    if (d.used !== undefined && d.max_daily !== undefined) {
      return 'Daily job limit reached (' + d.used + ' of ' + d.max_daily + ' used in the last 24 hours). Try again tomorrow.';
    }
    return 'Daily job limit reached. Try again in 24 hours.';
  }
  return 'Usage limit reached. Try again later.';
}

function formatJobError_(code, details) {
  var d = details || {};
  var entry = OCR_ERRORS[code];
  var title = entry ? entry.title : String(code || 'Error');
  var detail = entry ? entry.detail : 'An error occurred while processing this file.';
  if (code === 'too_many_pages' && d.pages !== undefined && d.max_pages !== undefined) {
    detail = d.pages + ' pages exceeds the ' + d.max_pages + '-page limit. Split the PDF and try again.';
  } else if (code === 'too_large' && d.size_mb !== undefined && d.max_mb !== undefined) {
    detail = d.size_mb + ' MB exceeds the ' + d.max_mb + ' MB limit. Compress or split the PDF and try again.';
  }
  return { title: title, detail: detail };
}

function buildReauthCard_() {
  return CardService.newCardBuilder()
    .setHeader(CardService.newCardHeader().setTitle('Re-authorization required').setSubtitle('Version ' + OCR_VERSION))
    .addSection(CardService.newCardSection()
      .addWidget(CardService.newTextParagraph().setText(
        'Your Google Drive authorization for OCR for Drive has expired or is missing required permissions.'
      ))
      .addWidget(CardService.newTextParagraph().setText(
        'Reload Google Drive and reopen OCR for Drive to refresh your session. If the issue persists, revoke and re-grant access to OCR for Drive in your Google Account third-party app permissions.'
      ))
      .addWidget(CardService.newTextButton().setText('Back to OCR status')
        .setOnClickAction(CardService.newAction().setFunctionName('onOcrStatusRefresh'))))
    .build();
}

function onHomepage() {
  return [CardService.newCardBuilder()
    .setHeader(CardService.newCardHeader().setTitle('OCR for Drive').setSubtitle('Version ' + OCR_VERSION))
    .addSection(CardService.newCardSection()
      .addWidget(CardService.newTextParagraph().setText('Select a scanned PDF in Drive and click Start OCR. The file is straightened if needed, double-page scans are split in half, and the file is replaced with a searchable version. You can revert it afterwards.'))
      .addWidget(CardService.newTextButton().setText('View OCR status')
        .setOnClickAction(CardService.newAction().setFunctionName('onOcrStatus'))))
    .build()];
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
  var p = JSON.parse(raw);
  return (Date.now() - p.t < PENDING_TTL_MS) ? p : null;
}

function clearPending_() { PropertiesService.getUserProperties().deleteProperty(PROP_PENDING); }

/** Sends one job to the server. Returns a short message for the user. */
function startJob_(item, action) {
  var res = UrlFetchApp.fetch(OCR_URL + '/jobs', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    payload: JSON.stringify({ fileId: item.id, action: action, lang: 'por+eng' })
  });
  var code = res.getResponseCode();
  var body = parseJsonSafe_(res.getContentText());
  if (code === 401) {
    var authErr = new Error('Authorization expired or missing. Re-authorize OCR for Drive and try again.');
    authErr.isAuthError = true;
    throw authErr;
  }
  if (code === 429) throw new Error(formatQuotaError_(body));
  if (code === 503) throw new Error('The server queue is full. Try again in a minute.');
  if (code !== 202) throw new Error('Server error (HTTP ' + code + ')');
  var props = PropertiesService.getUserProperties();
  var jobs = JSON.parse(props.getProperty(PROP_JOBS) || '[]');
  jobs.push({ jobId: body.jobId, fileId: item.id, title: item.title, action: action, startedAt: Date.now() });
  props.setProperty(PROP_JOBS, JSON.stringify(jobs.slice(-MAX_JOBS)));
  return { replace: 'OCR started: ', flatten: 'Flatten started: ', revert: 'Revert started: ' }[action] + item.title;
}

/**
 * Contextual card. If a permission request was pending for a file and Drive now says we have access, the OCR starts
 * here, right after the user clicked Allow.
 */
function onDriveItemsSelected(e) {
  var items = ((e.drive && e.drive.selectedItems) || []).slice(0, 10);
  var pending = loadPending_();
  var started = [];
  var authFailed = false;
  if (pending) {
    items.forEach(function (it) {
      if (it.id === pending.id && it.addonHasFileScopePermission === true && it.mimeType === PDF) {
        clearPending_();
        try {
          started.push(startJob_(it, pending.action));
        } catch (err) {
          if (err && err.isAuthError) { authFailed = true; }
          else { started.push(String((err && err.message) || err)); }
        }
      }
    });
  }
  if (authFailed) return buildReauthCard_();
  var card = CardService.newCardBuilder().setHeader(CardService.newCardHeader().setTitle('OCR for Drive').setSubtitle('Version ' + OCR_VERSION));
  var section = CardService.newCardSection();
  started.forEach(function (m) { section.addWidget(CardService.newTextParagraph().setText(escapeHtml_(m))); });
  var toStart = 0, toRevert = 0, pdfs = 0;
  items.forEach(function (it) {
    var note;
    if (it.mimeType !== PDF) { note = 'not a PDF'; }
    else {
      pdfs++;
      if (it.addonHasFileScopePermission !== true) { note = 'ready (will ask for permission)'; toStart++; }
      else if (isOurResult_(it.id)) { note = 'OCR done, can be reverted'; toRevert++; }
      else { note = 'ready'; toStart++; }
    }
    section.addWidget(CardService.newTextParagraph().setText(escapeHtml_(it.title) + ': ' + note));
  });
  if (toStart) {
    section.addWidget(CardService.newTextButton().setText('Start OCR')
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrStart')));
  }
  if (toRevert) {
    section.addWidget(CardService.newTextButton().setText('Revert OCR')
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrRevert')));
  }
  if (pdfs) {
    section.addWidget(CardService.newTextButton().setText('Flatten and re-OCR (new copy)')
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrFlatten')));
  }
  section.addWidget(CardService.newTextButton().setText('View OCR status')
    .setOnClickAction(CardService.newAction().setFunctionName('onOcrStatus')));
  card.addSection(section);
  return card.build();
}

function notify_(text) {
  return CardService.newActionResponseBuilder().setNotification(CardService.newNotification().setText(text)).build();
}

/**
 * Runs `action` on every selected PDF the add-on can already touch. For the first PDF without access it remembers
 * the intent and opens Drive's permission dialog (one file per click: several requestFileScope calls in one response
 * open a single dialog, for the last id only); the OCR then starts by itself once the user allows it.
 */
function runAction_(e, action) {
  var items = (e.drive && e.drive.selectedItems) || [];
  var messages = [], needAccess = null, authFailed = false;
  items.forEach(function (it) {
    if (authFailed) return;
    if (it.mimeType !== PDF) { messages.push('"' + it.title + '" is not a PDF'); return; }
    if (it.addonHasFileScopePermission !== true) { if (!needAccess) needAccess = it; return; }
    if (action === 'revert' && !isOurResult_(it.id)) { messages.push('"' + it.title + '" was not OCR\'d by this add-on'); return; }
    try {
      messages.push(startJob_(it, action));
    } catch (err) {
      if (err && err.isAuthError) { authFailed = true; return; }
      messages.push(String((err && err.message) || err).slice(0, 140));
    }
  });
  if (authFailed) {
    return CardService.newActionResponseBuilder()
      .setNavigation(CardService.newNavigation().pushCard(buildReauthCard_()))
      .build();
  }
  if (needAccess) {
    PropertiesService.getUserProperties().setProperty(PROP_PENDING, JSON.stringify({ id: needAccess.id, action: action, t: Date.now() }));
    return CardService.newDriveItemsSelectedActionResponseBuilder().requestFileScope(needAccess.id).build();
  }
  return notify_(messages.length ? messages.join('. ') : 'Select a PDF first.');
}

function onOcrStart(e) { return runAction_(e, 'replace'); }
function onOcrFlatten(e) { return runAction_(e, 'flatten'); }
function onOcrRevert(e) { return runAction_(e, 'revert'); }

function buildRecoveryButton_(job, st) {
  var code = st.error;
  var title = String(job.title || 'PDF');
  var origAction = String(st.action || job.action || 'replace');
  if (code === 'already_searchable' || code === 'overlay_unavailable') {
    if (!job.fileId) return null;
    return CardService.newTextButton().setText('Flatten and re-OCR')
      .setTextButtonStyle(CardService.TextButtonStyle.FILLED)
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrRecover')
        .setParameters({ fileId: String(job.fileId), title: title, action: 'flatten', origAction: origAction }));
  }
  if (code === 'drive_unreachable' || code === 'drive_error' || code === 'replace_failed' || code === 'internal' || code === 'file_changed') {
    if (!job.fileId) return null;
    return CardService.newTextButton().setText('Retry')
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrRecover')
        .setParameters({ fileId: String(job.fileId), title: title, action: origAction, origAction: origAction }));
  }
  if (code === 'drive_not_found') {
    if (!job.fileId) return null;
    return CardService.newTextButton().setText('Grant file access')
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrRecover')
        .setParameters({ fileId: String(job.fileId), title: title, action: 'grant', origAction: origAction }));
  }
  if (code === 'drive_auth') {
    return CardService.newTextButton().setText('Re-authorize')
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrRecover')
        .setParameters({ fileId: String(job.fileId || ''), title: title, action: 'reauthorize', origAction: origAction }));
  }
  return null;
}

function buildStatusCard_(notice) {
  var jobs = JSON.parse(PropertiesService.getUserProperties().getProperty(PROP_JOBS) || '[]');
  var card = CardService.newCardBuilder()
    .setHeader(CardService.newCardHeader().setTitle('OCR status').setSubtitle('Version ' + OCR_VERSION));
  if (notice) {
    card.addSection(CardService.newCardSection()
      .addWidget(CardService.newTextParagraph().setText('<font color="#93000a">' + escapeHtml_(notice) + '</font>')));
  }
  if (!jobs.length) {
    card.addSection(CardService.newCardSection()
      .addWidget(CardService.newTextParagraph().setText('No OCR jobs yet.')));
  }
  jobs.slice().reverse().forEach(function (j) {
    var st;
    try {
      var res = UrlFetchApp.fetch(OCR_URL + '/jobs/' + j.jobId,
        { headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true });
      var code = res.getResponseCode();
      if (code === 200) {
        st = parseJsonSafe_(res.getContentText());
      } else if (code === 401) {
        st = { status: 'error', error: 'drive_auth' };
      } else {
        st = { status: 'expired', note: 'No longer on the server.' };
      }
    } catch (err) {
      st = { status: 'unreachable', note: 'Could not reach the server.' };
    }
    var section = CardService.newCardSection();
    var titleHtml = '<b>' + escapeHtml_(j.title || 'PDF') + '</b>';
    if (st.status === 'error') {
      var errInfo = formatJobError_(st.error, st.error_details);
      section.addWidget(CardService.newTextParagraph().setText(
        titleHtml + '<br><font color="#ba1a1a">Failed: ' + escapeHtml_(errInfo.title) + '</font><br>' + escapeHtml_(errInfo.detail)
      ));
      var recoverBtn = buildRecoveryButton_(j, st);
      if (recoverBtn) section.addWidget(recoverBtn);
    } else if (st.status === 'done') {
      var doneLabel = OCR_DONE[st.action || j.action] || 'Done';
      var meta = [];
      if (st.pages) meta.push(st.pages + (st.pages === 1 ? ' page' : ' pages'));
      if (st.run_s !== undefined) meta.push(st.run_s + ' s');
      if (st.action === 'replace') {
        if (st.rotated) meta.push('rotated ' + st.rotated + '\u00b0');
        if (st.split) meta.push(st.split + (st.split === 1 ? ' page split' : ' pages split'));
      }
      var doneHtml = titleHtml + '<br><font color="#006e2b">' + escapeHtml_(doneLabel) + '</font>';
      if (meta.length) doneHtml += '<br>' + escapeHtml_(meta.join(', '));
      section.addWidget(CardService.newTextParagraph().setText(doneHtml));
      if (st.result_id) {
        section.addWidget(CardService.newTextButton().setText('Open file')
          .setOpenLink(CardService.newOpenLink().setUrl('https://drive.google.com/file/d/' + st.result_id + '/view')));
      }
    } else {
      var label = st.note || OCR_STATUS[st.status] || String(st.status || '');
      section.addWidget(CardService.newTextParagraph().setText(titleHtml + '<br>' + escapeHtml_(label)));
    }
    card.addSection(section);
  });
  card.addSection(CardService.newCardSection()
    .addWidget(CardService.newTextButton().setText('Refresh')
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrStatusRefresh'))));
  return card.build();
}

function onOcrRecover(e) {
  var p = (e && e.parameters) || {};
  var fileId = p.fileId || '';
  var title = p.title || 'PDF';
  var action = p.action || 'replace';
  if (action === 'reauthorize') {
    return CardService.newActionResponseBuilder()
      .setNavigation(CardService.newNavigation().pushCard(buildReauthCard_()))
      .build();
  }
  if (action === 'grant') {
    if (!fileId) {
      return notify_('Select the PDF in Drive and click Start OCR to grant access.');
    }
    var origAction = p.origAction || 'replace';
    PropertiesService.getUserProperties().setProperty(
      PROP_PENDING,
      JSON.stringify({ id: fileId, action: origAction, t: Date.now() })
    );
    return CardService.newDriveItemsSelectedActionResponseBuilder()
      .requestFileScope(fileId)
      .build();
  }
  if (!fileId) {
    return notify_('Select the PDF in Drive to run this action.');
  }
  try {
    var msg = startJob_({ id: fileId, title: title }, action);
    return CardService.newActionResponseBuilder()
      .setNotification(CardService.newNotification().setText(msg))
      .setNavigation(CardService.newNavigation().updateCard(buildStatusCard_()))
      .build();
  } catch (err) {
    if (err && err.isAuthError) {
      return CardService.newActionResponseBuilder()
        .setNavigation(CardService.newNavigation().pushCard(buildReauthCard_()))
        .build();
    }
    var notice = String((err && err.message) || err);
    return CardService.newActionResponseBuilder()
      .setNotification(CardService.newNotification().setText(notice.slice(0, 140)))
      .setNavigation(CardService.newNavigation().updateCard(buildStatusCard_(notice)))
      .build();
  }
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
  UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?access_token=' + encodeURIComponent(ScriptApp.getOAuthToken()), { muteHttpExceptions: true });
  var about = Drive.About.get({ fields: 'user(permissionId)' });  // advanced service: needs drive.file
  Logger.log('authorized, drive.file ok: ' + (about && about.user ? 'yes' : 'no'));
}
