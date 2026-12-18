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
var JOB_TTL_MS = 3600 * 1000;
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
var START_PREFIX = { replace: 'OCR started: ', flatten: 'Flatten started: ', revert: 'Revert started: ' };
var TERMINAL_STATUS = { done: true, error: true, expired: true };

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

/** Fetches md5Checksum and appProperties for permitted PDFs in one parallel wave via Drive v3 REST API. */
function fetchOurResults_(ids) {
  var out = {};
  if (!ids || !ids.length) return out;
  var token = ScriptApp.getOAuthToken();
  var reqs = ids.map(function (id) {
    return {
      url: 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id) + '?fields=md5Checksum,appProperties&supportsAllDrives=true',
      method: 'get',
      headers: { Authorization: 'Bearer ' + token },
      muteHttpExceptions: true
    };
  });
  try {
    var responses = UrlFetchApp.fetchAll(reqs);
    for (var i = 0; i < ids.length; i++) {
      try {
        var res = responses[i];
        if (res && res.getResponseCode() === 200) {
          var f = JSON.parse(res.getContentText());
          var p = f.appProperties || {};
          out[ids[i]] = !!(p.ocrPrevRev && p.ocrMd5 && p.ocrMd5 === f.md5Checksum);
        } else {
          out[ids[i]] = false;
        }
      } catch (err) { out[ids[i]] = false; }
    }
  } catch (err) {
    for (var j = 0; j < ids.length; j++) out[ids[j]] = false;
  }
  return out;
}

/** True when the file is the result of an OCR by this add-on and has not been edited since. */
function isOurResult_(id) {
  return !!fetchOurResults_([id])[id];
}

function loadPending_() {
  var raw = PropertiesService.getUserProperties().getProperty(PROP_PENDING);
  if (!raw) return null;
  var p = JSON.parse(raw);
  return (Date.now() - p.t < PENDING_TTL_MS) ? p : null;
}

function clearPending_() { PropertiesService.getUserProperties().deleteProperty(PROP_PENDING); }

function appendJobs_(newJobs) {
  if (!newJobs.length) return;
  var props = PropertiesService.getUserProperties();
  var jobs = JSON.parse(props.getProperty(PROP_JOBS) || '[]');
  props.setProperty(PROP_JOBS, JSON.stringify(jobs.concat(newJobs).slice(-MAX_JOBS)));
}

/** Sends one job to the server. Returns a short message for the user. */
function startJob_(item, action) {
  var res = UrlFetchApp.fetch(OCR_URL + '/jobs', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    payload: JSON.stringify({ fileId: item.id, action: action, lang: 'por+eng' })
  });
  var code = res.getResponseCode();
  if (code === 429) throw new Error('usage limit reached, try again later');
  if (code === 503) throw new Error('the server queue is full, try again in a minute');
  if (code !== 202) throw new Error('server error (HTTP ' + code + ')');
  appendJobs_([{ jobId: JSON.parse(res.getContentText()).jobId, title: item.title, action: action, startedAt: Date.now() }]);
  return START_PREFIX[action] + item.title;
}

/** Sends a batch of jobs in one request (falls back to serial /jobs with early stop on 429/503 if server returns 404). */
function startJobsBatch_(items, action) {
  var messages = [], newJobs = [];
  if (!items.length) return { messages: messages, newJobs: newJobs };
  var token = ScriptApp.getOAuthToken();
  var now = Date.now();
  try {
    var res = UrlFetchApp.fetch(OCR_URL + '/jobs/batch', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + token },
      payload: JSON.stringify({
        items: items.map(function (it) { return { fileId: it.id, action: action, lang: 'por+eng' }; })
      })
    });
    var code = res.getResponseCode();
    if (code === 200 || code === 202) {
      var results = (JSON.parse(res.getContentText()).results || []);
      var limitNoted = false, queueFullNoted = false;
      for (var i = 0; i < items.length; i++) {
        var it = items[i], r = results[i] || {};
        if (r.http === 202 && r.jobId) {
          newJobs.push({ jobId: r.jobId, title: it.title, action: action, startedAt: now });
          messages.push(START_PREFIX[action] + it.title);
        } else if (r.http === 429) {
          if (!limitNoted) { messages.push('usage limit reached, try again later'); limitNoted = true; }
        } else if (r.http === 503) {
          if (!queueFullNoted) { messages.push('the server queue is full, try again in a minute'); queueFullNoted = true; }
        } else {
          messages.push(String(r.error || ('server error (HTTP ' + (r.http || code) + ')')).slice(0, 140));
        }
      }
      return { messages: messages, newJobs: newJobs };
    }
    if (code === 404) {
      for (var j = 0; j < items.length; j++) {
        var item = items[j];
        var sres = UrlFetchApp.fetch(OCR_URL + '/jobs', {
          method: 'post', contentType: 'application/json', muteHttpExceptions: true,
          headers: { Authorization: 'Bearer ' + token },
          payload: JSON.stringify({ fileId: item.id, action: action, lang: 'por+eng' })
        });
        var scode = sres.getResponseCode();
        if (scode === 202) {
          newJobs.push({ jobId: JSON.parse(sres.getContentText()).jobId, title: item.title, action: action, startedAt: Date.now() });
          messages.push(START_PREFIX[action] + item.title);
        } else if (scode === 429) {
          messages.push('usage limit reached, try again later');
          break;
        } else if (scode === 503) {
          messages.push('the server queue is full, try again in a minute');
          break;
        } else {
          messages.push('server error (HTTP ' + scode + ')');
        }
      }
      return { messages: messages, newJobs: newJobs };
    }
    if (code === 429) { messages.push('usage limit reached, try again later'); }
    else if (code === 503) { messages.push('the server queue is full, try again in a minute'); }
    else { messages.push('server error (HTTP ' + code + ')'); }
  } catch (err) {
    messages.push(String(err.message || err).slice(0, 140));
  }
  return { messages: messages, newJobs: newJobs };
}

/**
 * Contextual card. If a permission request was pending for a file and Drive now says we have access, the OCR starts
 * here, right after the user clicked Allow.
 */
function onDriveItemsSelected(e) {
  var items = ((e.drive && e.drive.selectedItems) || []).slice(0, MAX_JOBS);
  var pending = loadPending_();
  var started = [];
  if (pending) {
    items.forEach(function (it) {
      if (it.id === pending.id && it.addonHasFileScopePermission === true && it.mimeType === PDF) {
        clearPending_();
        try { started.push(startJob_(it, pending.action)); } catch (err) { started.push(String(err.message || err)); }
      }
    });
  }
  var permittedIds = [];
  items.forEach(function (it) {
    if (it.mimeType === PDF && it.addonHasFileScopePermission === true) permittedIds.push(it.id);
  });
  var ourResults = fetchOurResults_(permittedIds);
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
      else if (ourResults[it.id]) { note = 'OCR done, can be reverted'; toRevert++; }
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
  var items = ((e.drive && e.drive.selectedItems) || []).slice(0, MAX_JOBS);
  var messages = [], needAccess = null, permitted = [];
  items.forEach(function (it) {
    if (it.mimeType !== PDF) { messages.push('"' + it.title + '" is not a PDF'); return; }
    if (it.addonHasFileScopePermission !== true) { if (!needAccess) needAccess = it; return; }
    permitted.push(it);
  });
  var eligible = permitted;
  if (action === 'revert' && permitted.length) {
    var ourResults = fetchOurResults_(permitted.map(function (it) { return it.id; }));
    eligible = [];
    permitted.forEach(function (it) {
      if (!ourResults[it.id]) messages.push('"' + it.title + '" was not OCR\'d by this add-on');
      else eligible.push(it);
    });
  }
  if (eligible.length) {
    var batch = startJobsBatch_(eligible, action);
    messages = messages.concat(batch.messages);
    appendJobs_(batch.newJobs);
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

function cacheTerminalJob_(j, st) {
  j.status = st.status;
  if (st.note) j.note = st.note;
  if (st.action) j.action = st.action;
  if (st.error) j.error = st.error;
  if (st.pages !== undefined) j.pages = st.pages;
  if (st.rotated !== undefined) j.rotated = st.rotated;
  if (st.split !== undefined) j.split = st.split;
  if (st.run_s !== undefined) j.run_s = st.run_s;
  if (st.result_id) j.result_id = st.result_id;
}

function buildStatusCard_() {
  var props = PropertiesService.getUserProperties();
  var jobs = JSON.parse(props.getProperty(PROP_JOBS) || '[]');
  var section = CardService.newCardSection();
  if (!jobs.length) section.addWidget(CardService.newTextParagraph().setText('No OCR jobs yet.'));
  var now = Date.now(), dirty = false, activeJobs = [], liveStates = {};
  jobs.forEach(function (j) {
    if (TERMINAL_STATUS[j.status]) return;
    if (j.startedAt && (now - j.startedAt > JOB_TTL_MS)) {
      j.status = 'expired';
      j.note = 'no longer on the server';
      dirty = true;
      return;
    }
    activeJobs.push(j);
  });
  if (activeJobs.length) {
    var token = ScriptApp.getOAuthToken();
    try {
      var res = UrlFetchApp.fetch(OCR_URL + '/jobs/status', {
        method: 'post', contentType: 'application/json', muteHttpExceptions: true,
        headers: { Authorization: 'Bearer ' + token },
        payload: JSON.stringify({ jobIds: activeJobs.map(function (j) { return j.jobId; }) })
      });
      var code = res.getResponseCode();
      if (code === 200) {
        var map = (JSON.parse(res.getContentText()).jobs || {});
        activeJobs.forEach(function (j) {
          var st = map[j.jobId];
          if (!st || st.status === 'expired') {
            st = { status: 'expired', note: 'no longer on the server' };
            cacheTerminalJob_(j, st);
            dirty = true;
          } else if (TERMINAL_STATUS[st.status]) {
            cacheTerminalJob_(j, st);
            dirty = true;
          }
          liveStates[j.jobId] = st;
        });
      } else if (code === 404) {
        activeJobs.forEach(function (j) {
          var st;
          try {
            var sres = UrlFetchApp.fetch(OCR_URL + '/jobs/' + j.jobId,
              { headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true });
            st = sres.getResponseCode() === 200 ? JSON.parse(sres.getContentText())
              : { status: 'expired', note: 'no longer on the server' };
          } catch (err) { st = { status: 'unreachable', note: 'could not reach the server' }; }
          if (TERMINAL_STATUS[st.status]) {
            cacheTerminalJob_(j, st);
            dirty = true;
          }
          liveStates[j.jobId] = st;
        });
      } else {
        activeJobs.forEach(function (j) {
          liveStates[j.jobId] = { status: 'unreachable', note: 'could not reach the server' };
        });
      }
    } catch (err) {
      activeJobs.forEach(function (j) {
        liveStates[j.jobId] = { status: 'unreachable', note: 'could not reach the server' };
      });
    }
  }
  if (dirty) props.setProperty(PROP_JOBS, JSON.stringify(jobs));
  jobs.slice().reverse().forEach(function (j) {
    var st = liveStates[j.jobId] || j;
    var label = st.note || (st.status === 'done' ? (OCR_DONE[st.action || j.action] || 'done') : (OCR_STATUS[st.status] || st.status));
    var line = j.title + ': ' + label;
    if (st.error) line += ' (' + (OCR_ERRORS[st.error] || st.error) + ')';
    if (st.status === 'done' && (st.action || j.action) === 'replace') {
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
  UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?access_token=' + encodeURIComponent(ScriptApp.getOAuthToken()), { muteHttpExceptions: true });
  var about = Drive.About.get({ fields: 'user(permissionId)' });  // advanced service: needs drive.file
  Logger.log('authorized, drive.file ok: ' + (about && about.user ? 'yes' : 'no'));
}
