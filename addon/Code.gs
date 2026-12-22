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
var OCR_VERSION = '0.1.22';
var PROP_JOBS = 'OCR_JOBS';
var PROP_PENDING = 'OCR_PENDING';
var PROP_LANG = 'OCR_LANG';
var DEFAULT_LANG = 'por+eng';
var FALLBACK_LANGS = ['por', 'eng', 'ara', 'heb'];
var FALLBACK_MAX_ACTIVE_JOBS = 2;
var HEALTH_CACHE_KEY = 'OCR_SERVER_HEALTH';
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
var JOB_TTL_MS = 60 * 60 * 1000;
var MAX_TITLE_LEN = 120;
var MAX_BUTTON_TITLE_LEN = 32;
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
  page_too_large: {
    title: 'Page too large',
    detail: 'A page exceeds the maximum allowed dimensions. Resize or split the PDF and try again.'
  },
  ocr_timeout: {
    title: 'OCR timed out',
    detail: 'Processing took too long to finish. Try again, or split a large PDF into smaller files.'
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

var OCR_STAGES = {
  downloading: 'Downloading PDF',
  preparing: 'Preparing pages',
  ocr: 'Running OCR',
  uploading: 'Saving result',
  reverting: 'Reverting file'
};
var OCR_DONE = { replace: 'Done, file replaced', flatten: 'Done, new copy created', revert: 'Done, original restored' };
var OCR_ACTION_LABELS = { replace: 'OCR', flatten: 'Flatten', revert: 'Revert' };

function isTerminalStatus_(status) {
  return status === 'done' || status === 'error' || status === 'expired';
}

function isFlattenRecoverableError_(code) {
  return code === 'already_searchable' || code === 'overlay_unavailable';
}

function loadJobs_() {
  return JSON.parse(PropertiesService.getUserProperties().getProperty(PROP_JOBS) || '[]');
}

function saveJobs_(jobs) {
  PropertiesService.getUserProperties().setProperty(PROP_JOBS, JSON.stringify(jobs.slice(-MAX_JOBS)));
}

function activeFileActions_(jobs) {
  var active = {};
  var now = Date.now();
  (jobs || []).forEach(function (j) {
    if (!j || !j.fileId || isTerminalStatus_(j.status)) return;
    if (j.startedAt && now - j.startedAt >= JOB_TTL_MS) return;
    var action = j.action || 'replace';
    if (!active[j.fileId]) {
      active[j.fileId] = { replace: false, revert: false, flatten: false };
    }
    if (action === 'revert') active[j.fileId].revert = true;
    else if (action === 'flatten') active[j.fileId].flatten = true;
    else active[j.fileId].replace = true;
  });
  return active;
}

function blockingActionFor_(entry) {
  if (!entry) return null;
  if (entry.replace) return 'replace';
  if (entry.revert) return 'revert';
  return null;
}

function conflictingActiveAction_(activeEntry, targetAction) {
  if (!activeEntry) return null;
  var blocking = blockingActionFor_(activeEntry);
  if (blocking) return blocking;
  if (targetAction === 'flatten' && activeEntry.flatten) return 'flatten';
  return null;
}

function formatActiveConflictNotice_(conflictAction, title) {
  var label = OCR_ACTION_LABELS[conflictAction] || 'OCR';
  var name = String(title || 'this PDF').replace(/[\s\u0000-\u001f]+/g, ' ').trim() || 'this PDF';
  return label + ' is already running for ' + name + '. Wait for it to finish before retrying.';
}

function latestJobByFile_(jobs) {
  var latest = {};
  (jobs || []).forEach(function (j) {
    if (j && j.fileId) latest[j.fileId] = j;
  });
  return latest;
}

function hasPendingJobForItems_(items, jobs, startedIds) {
  var pendingFiles = {};
  (jobs || []).forEach(function (j) {
    if (j && j.fileId && j.jobId && !isTerminalStatus_(j.status)) {
      pendingFiles[j.fileId] = true;
    }
  });
  for (var i = 0; i < items.length; i++) {
    var it = items[i];
    if (it && it.mimeType === PDF && !startedIds[it.id] && pendingFiles[it.id]) {
      return true;
    }
  }
  return false;
}

function buildFreshStatusOpts_(newJobs) {
  if (!newJobs || !newJobs.length) return null;
  var skipJobIds = [];
  var initialStates = {};
  newJobs.forEach(function (j) {
    if (!j || !j.jobId) return;
    skipJobIds.push(j.jobId);
    initialStates[j.jobId] = { status: 'queued', action: j.action };
  });
  if (!skipJobIds.length) return null;
  return { skipJobIds: skipJobIds, initialStates: initialStates };
}

function syncActiveJobs_(jobs, opts) {
  jobs = jobs || loadJobs_();
  var now = Date.now();
  var skipSet = {};
  var initialStates = (opts && opts.initialStates && typeof opts.initialStates === 'object') ? opts.initialStates : null;
  if (opts && Array.isArray(opts.skipJobIds)) {
    opts.skipJobIds.forEach(function (id) {
      if (id) skipSet[id] = true;
    });
  } else if (opts && opts.skipJobIds && typeof opts.skipJobIds === 'object') {
    Object.keys(opts.skipJobIds).forEach(function (id) {
      if (opts.skipJobIds[id]) skipSet[id] = true;
    });
  }
  if (initialStates) {
    Object.keys(initialStates).forEach(function (id) {
      if (initialStates[id]) skipSet[id] = true;
    });
  }
  var activeIds = [];
  var seen = {};
  var dirty = false;
  var liveStates = {};
  jobs.forEach(function (j) {
    if (!j || isTerminalStatus_(j.status)) return;
    if (j.startedAt && (now - j.startedAt > JOB_TTL_MS)) {
      j.status = 'expired';
      j.finishedAt = now;
      dirty = true;
      return;
    }
    if (j.jobId && skipSet[j.jobId]) {
      if (!liveStates[j.jobId]) {
        liveStates[j.jobId] = (initialStates && initialStates[j.jobId]) || { status: 'queued', action: j.action };
      }
      return;
    }
    if (j.jobId && !seen[j.jobId]) {
      seen[j.jobId] = true;
      activeIds.push(j.jobId);
    }
  });
  if (activeIds.length > MAX_JOBS) {
    activeIds = activeIds.slice(-MAX_JOBS);
  }

  var banner = null;
  var unreachable = false;

  if (activeIds.length > 0) {
    var token = ScriptApp.getOAuthToken();
    try {
      var res = UrlFetchApp.fetch(OCR_URL + '/jobs/status', {
        method: 'post',
        contentType: 'application/json',
        muteHttpExceptions: true,
        headers: { Authorization: 'Bearer ' + token },
        payload: JSON.stringify({ jobIds: activeIds })
      });
      var code = res.getResponseCode();
      if (code === 200) {
        var remoteJobs = (parseJsonSafe_(res.getContentText()).jobs) || {};
        jobs.forEach(function (j) {
          if (!j || isTerminalStatus_(j.status)) return;
          var st = remoteJobs[j.jobId];
          if (!st) return;
          if (st.status === 'done' || st.status === 'error') {
            cacheTerminalJob_(j, st);
            dirty = true;
          } else if (st.status === 'expired') {
            j.status = 'expired';
            j.finishedAt = Date.now();
            dirty = true;
          } else {
            liveStates[j.jobId] = st;
          }
        });
      } else if (code === 404) {
        var activeSet = {};
        activeIds.forEach(function (id) { activeSet[id] = true; });
        jobs.forEach(function (j) {
          if (!j || isTerminalStatus_(j.status) || !activeSet[j.jobId]) return;
          try {
            var sres = UrlFetchApp.fetch(OCR_URL + '/jobs/' + j.jobId, {
              headers: { Authorization: 'Bearer ' + token },
              muteHttpExceptions: true
            });
            var scode = sres.getResponseCode();
            if (scode === 200) {
              var st = parseJsonSafe_(sres.getContentText());
              if (st.status === 'done' || st.status === 'error') {
                cacheTerminalJob_(j, st);
                dirty = true;
              } else {
                liveStates[j.jobId] = st;
              }
            } else if (scode === 404) {
              j.status = 'expired';
              j.finishedAt = Date.now();
              dirty = true;
            } else if (scode === 401) {
              banner = 'Authorization expired. Reopen the add-on or refresh Drive, then try again.';
              unreachable = true;
            } else {
              banner = 'Could not refresh job status (HTTP ' + scode + '). Try again shortly.';
              unreachable = true;
            }
          } catch (err) {
            banner = 'Could not reach the OCR server. Check your connection and try again.';
            unreachable = true;
          }
        });
      } else if (code === 401) {
        banner = 'Authorization expired. Reopen the add-on or refresh Drive, then try again.';
        unreachable = true;
      } else if (code === 503) {
        banner = 'OCR server is temporarily unavailable. Try refreshing in a moment.';
        unreachable = true;
      } else {
        banner = 'Could not refresh job status (HTTP ' + code + '). Try again shortly.';
        unreachable = true;
      }
    } catch (err) {
      banner = 'Could not reach the OCR server. Check your connection and try again.';
      unreachable = true;
    }
  }

  if (dirty) saveJobs_(jobs);
  return {
    jobs: jobs,
    liveStates: liveStates,
    banner: banner,
    unreachable: unreachable,
    dirty: dirty
  };
}

function countActiveJobs_(jobs) {
  var count = 0;
  var now = Date.now();
  (jobs || []).forEach(function (j) {
    if (!isTerminalStatus_(j.status) && (!j.startedAt || now - j.startedAt < JOB_TTL_MS)) {
      count++;
    }
  });
  return count;
}

function formatDuration_(seconds) {
  var total = Math.max(0, Math.round(seconds));
  if (total < 60) return total + ' s';
  var mins = Math.floor(total / 60);
  var rem = total % 60;
  return mins + ' min ' + rem + ' s';
}

function formatRelativeTime_(timestampMs) {
  if (typeof timestampMs !== 'number' || !isFinite(timestampMs) || timestampMs <= 0) return '';
  var diffS = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
  if (diffS < 60) return 'just now';
  var mins = Math.floor(diffS / 60);
  if (mins < 60) return mins + ' min ago';
  var hours = Math.floor(mins / 60);
  if (hours < 24) return hours + (hours === 1 ? ' hour ago' : ' hours ago');
  var days = Math.floor(hours / 24);
  return days + (days === 1 ? ' day ago' : ' days ago');
}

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
  } else if (code === 'page_too_large' && d.page !== undefined && d.page !== null) {
    detail = 'Page ' + d.page + ' exceeds the maximum allowed dimensions. Resize or split the PDF and try again.';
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

/** Fetches and caches server languages and active-job limit from GET /health. */
function getServerHealth_() {
  var cache = CacheService.getScriptCache();
  try {
    var cached = cache.get(HEALTH_CACHE_KEY);
    if (cached) {
      var parsed = JSON.parse(cached);
      if (parsed && Array.isArray(parsed.languages) && parsed.languages.length &&
          typeof parsed.maxActiveJobs === 'number' && parsed.maxActiveJobs >= 1) {
        return parsed;
      }
    }
  } catch (err) { /* ignore corrupt cache */ }
  var result = {
    languages: FALLBACK_LANGS.slice(),
    maxActiveJobs: FALLBACK_MAX_ACTIVE_JOBS
  };
  try {
    var res = UrlFetchApp.fetch(OCR_URL + '/health', { muteHttpExceptions: true });
    if (res.getResponseCode() === 200) {
      var body = JSON.parse(res.getContentText());
      var gotAny = false;
      if (Array.isArray(body.languages) && body.languages.length) {
        var cleaned = orderLangs_(body.languages.filter(function (c) { return typeof c === 'string' && c && c !== 'osd'; }));
        if (cleaned.length) {
          result.languages = cleaned;
          gotAny = true;
        }
      }
      if (typeof body.max_active_jobs === 'number' && isFinite(body.max_active_jobs) && body.max_active_jobs >= 1) {
        result.maxActiveJobs = Math.floor(body.max_active_jobs);
        gotAny = true;
      }
      if (gotAny) {
        try { cache.put(HEALTH_CACHE_KEY, JSON.stringify(result), LANG_CACHE_TTL_S); } catch (err) { /* ignore */ }
      }
    }
  } catch (err) { /* fall back to default server settings */ }
  return result;
}

/** Returns installed server language codes, cached in ScriptCache with a 4-language fallback. */
function getAvailableLangs_() {
  return getServerHealth_().languages;
}

/** Returns the server per-user active job limit, cached in ScriptCache with a fallback of 2. */
function getMaxActiveJobs_() {
  return getServerHealth_().maxActiveJobs;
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

function buildLangInput_(availableLangs) {
  var available = (Array.isArray(availableLangs) && availableLangs.length) ? availableLangs : getAvailableLangs_();
  var selected = getSelectedLangs_(available);
  var input = CardService.newSelectionInput()
    .setType(CardService.SelectionInputType.CHECK_BOX)
    .setTitle('OCR languages')
    .setFieldName('ocr_lang')
    .setOnChangeAction(CardService.newAction().setFunctionName('onOcrLangChange'));
  available.forEach(function (code) {
    input.addItem(LANG_NAMES[code] || code, code, selected.indexOf(code) !== -1);
  });
  return input;
}

function buildLangSection_(availableLangs) {
  return CardService.newCardSection()
    .addWidget(buildLangInput_(availableLangs))
    .addWidget(CardService.newTextParagraph().setText('Choose one or more languages to recognize.'));
}

function buildHomepageCard_(notices, remainingQueue) {
  notices = notices || [];
  remainingQueue = remainingQueue || [];
  var card = CardService.newCardBuilder()
    .setHeader(CardService.newCardHeader().setTitle('OCR for Drive').setSubtitle('Version ' + OCR_VERSION));
  if (notices.length || remainingQueue.length) {
    var noticeSection = CardService.newCardSection();
    notices.forEach(function (m) {
      noticeSection.addWidget(CardService.newTextParagraph().setText('<b>' + escapeHtml_(m) + '</b>'));
    });
    if (remainingQueue.length > 0) {
      noticeSection.addWidget(CardService.newTextButton()
        .setText('Grant access to next PDF (' + remainingQueue.length + ' left)')
        .setTextButtonStyle(CardService.TextButtonStyle.FILLED)
        .setOnClickAction(CardService.newAction().setFunctionName('onOcrContinue')));
      noticeSection.addWidget(CardService.newTextButton()
        .setText('Cancel')
        .setTextButtonStyle(CardService.TextButtonStyle.TEXT)
        .setOnClickAction(CardService.newAction().setFunctionName('onOcrCancelQueue')));
    }
    card.addSection(noticeSection);
  }
  card
    .addSection(CardService.newCardSection()
      .addWidget(CardService.newTextParagraph().setText('Select a scanned PDF in Drive and click Start OCR. The file is straightened if needed, double-page scans are split in half, and the file is replaced with a searchable version. You can revert it afterwards.')));

  var jobs = loadJobs_();
  var now = Date.now();
  var activeCount = 0;
  var recentCount = 0;
  jobs.forEach(function (j) {
    if (!j) return;
    if (!isTerminalStatus_(j.status) && (!j.startedAt || now - j.startedAt < JOB_TTL_MS)) {
      activeCount++;
    } else {
      recentCount++;
    }
  });
  if (activeCount > 0 || recentCount > 0) {
    var activityParts = [];
    if (activeCount) activityParts.push(activeCount + (activeCount === 1 ? ' active job' : ' active jobs'));
    if (recentCount) activityParts.push(recentCount + (recentCount === 1 ? ' recent job' : ' recent jobs'));
    card.addSection(CardService.newCardSection()
      .setHeader('Recent activity')
      .addWidget(CardService.newTextParagraph().setText(
        activityParts.join(', ') + '. Open View OCR status below for details.'
      )));
  }

  card.addSection(buildLangSection_());
  card.setFixedFooter(CardService.newFixedFooter()
    .setPrimaryButton(CardService.newTextButton()
      .setText('View OCR status')
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrStatus'))));

  return card.build();
}

function onHomepage() {
  var rec = reconcilePendingQueue_([], { recoveryOnly: true });
  if (rec.authFailed) return [buildReauthCard_()];
  return [buildHomepageCard_(rec.startedMessages, rec.remainingQueue)];
}

function onOcrLangChange(e) {
  var selected = extractLangSelection_(e) || [];
  var props = PropertiesService.getUserProperties();
  if (!selected.length) {
    props.setProperty(PROP_LANG, DEFAULT_LANG);
    var items = e && e.drive && e.drive.selectedItems;
    var card = renderCurrentCard_(items);
    return CardService.newActionResponseBuilder()
      .setNotification(CardService.newNotification().setText('Select at least one language; reset to Portuguese and English.'))
      .setNavigation(CardService.newNavigation().updateCard(card))
      .build();
  }
  props.setProperty(PROP_LANG, selected.join('+'));
  var names = selected.map(function (code) { return LANG_NAMES[code] || code; });
  return notify_('OCR languages saved: ' + names.join(', ') + '.');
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

/** Formats a file title for plain-text CardService.TextButton labels. */
function formatButtonFileName_(title) {
  var clean = String(title == null ? '' : title).replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();
  if (!clean) return 'PDF';
  if (clean.length <= MAX_BUTTON_TITLE_LEN) return clean;
  return clean.slice(0, MAX_BUTTON_TITLE_LEN - 3).replace(/\s+$/, '') + '...';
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

function normalizePendingEntries_(rawEntries) {
  var entries = [];
  var seen = {};
  (rawEntries || []).forEach(function (item) {
    if (entries.length >= MAX_SELECTION) return;
    var id = '';
    var title = '';
    var source = 'selection';
    if (typeof item === 'string') {
      id = item;
    } else if (item && typeof item === 'object' && typeof item.id === 'string') {
      id = item.id;
      if (typeof item.title === 'string') title = item.title.slice(0, MAX_TITLE_LEN);
      if (item.source === 'recovery') source = 'recovery';
    }
    if (!id || seen[id]) return;
    seen[id] = true;
    entries.push({ id: id, title: title, source: source });
  });
  return entries;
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
  var entries = [];
  if (Array.isArray(p.entries)) {
    entries = normalizePendingEntries_(p.entries);
  } else if (Array.isArray(p.ids)) {
    entries = normalizePendingEntries_(p.ids);
  } else if (typeof p.id === 'string' && p.id) {
    entries = normalizePendingEntries_([p.id]);
  }
  if (!entries.length) {
    clearPending_();
    return null;
  }
  return {
    ids: entries.map(function (entry) { return entry.id; }),
    entries: entries,
    action: p.action || 'replace',
    lang: typeof p.lang === 'string' && p.lang ? p.lang : null,
    batchNotice: typeof p.batchNotice === 'string' && p.batchNotice ? p.batchNotice.slice(0, 240) : null,
    t: p.t
  };
}

function savePending_(entriesOrIds, action, lang, batchNotice) {
  var entries = normalizePendingEntries_(entriesOrIds);
  if (!entries.length) {
    clearPending_();
    return;
  }
  var payload = {
    ids: entries.map(function (entry) { return entry.id; }),
    entries: entries,
    action: action || 'replace',
    lang: lang || getUserLang_(),
    t: Date.now()
  };
  if (typeof batchNotice === 'string' && batchNotice) {
    payload.batchNotice = batchNotice.slice(0, 240);
  }
  PropertiesService.getUserProperties().setProperty(PROP_PENDING, JSON.stringify(payload));
}

function clearPending_() { PropertiesService.getUserProperties().deleteProperty(PROP_PENDING); }

/** Fetches Drive v3 metadata for a single unselected recovery file using the drive.file OAuth token. */
function fetchRecoveryItem_(entry, token) {
  if (!entry || !entry.id) return { status: 'denied', code: 404 };
  try {
    var res = UrlFetchApp.fetch(
      'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(entry.id) +
        '?fields=id,name,mimeType,md5Checksum,appProperties&supportsAllDrives=true',
      {
        method: 'get',
        headers: { Authorization: 'Bearer ' + (token || ScriptApp.getOAuthToken()) },
        muteHttpExceptions: true
      }
    );
    var code = res.getResponseCode();
    if (code === 200) {
      var f = parseJsonSafe_(res.getContentText());
      var title = String(f.name || entry.title || 'PDF').slice(0, MAX_TITLE_LEN);
      var p = f.appProperties || {};
      return {
        status: 'ok',
        item: {
          id: entry.id,
          title: title,
          mimeType: f.mimeType || '',
          addonHasFileScopePermission: true
        },
        isOurResult: !!(p.ocrPrevRev && p.ocrMd5 && p.ocrMd5 === f.md5Checksum)
      };
    }
    if (code === 401) return { status: 'auth_error', code: code };
    if (code === 403 || code === 404) return { status: 'denied', code: code };
    return { status: 'error', code: code };
  } catch (err) {
    return { status: 'error', message: String((err && err.message) || err).slice(0, 140) };
  }
}

/**
 * Shared coordinator for pending permission queues across onDriveItemsSelected, onOcrContinue, and onHomepage.
 * Starts any queued PDFs that now have file access (including unselected recovery entries verified via Drive v3),
 * persists any remaining entries, and clears PROP_PENDING once empty or on auth error.
 */
function reconcilePendingQueue_(allItems, options) {
  var opts = options || {};
  var pending = loadPending_();
  var result = {
    hadPending: !!pending,
    pendingAction: pending ? pending.action : 'replace',
    pendingLang: pending ? pending.lang : null,
    batchNotice: pending ? pending.batchNotice : null,
    prefetchedOurResults: null,
    startedIds: {},
    startedMessages: [],
    remainingEntries: [],
    remainingQueue: [],
    counts: { started: 0, queued: 0, skipped: 0, failed: 0, lastError: '' },
    authFailed: false
  };
  if (!pending || !pending.entries.length) return result;
  if (opts.recoveryOnly && !pending.entries.some(function (entry) { return entry.source === 'recovery'; })) {
    result.remainingEntries = pending.entries.slice();
    result.remainingQueue = pending.ids.slice();
    return result;
  }

  var items = (allItems || []).slice(0, MAX_SELECTION);
  var itemsById = {};
  items.forEach(function (it) {
    if (it && it.id) itemsById[it.id] = it;
  });

  var activeFiles = activeFileActions_(loadJobs_());
  var permittedIds = [];
  pending.entries.forEach(function (entry) {
    var it = itemsById[entry.id];
    if (it && it.mimeType === PDF && !blockingActionFor_(activeFiles[it.id]) && it.addonHasFileScopePermission === true) {
      permittedIds.push(it.id);
    }
  });
  var ourResults = (pending.action === 'replace' || pending.action === 'revert') ? fetchOurResults_(permittedIds) : {};
  result.prefetchedOurResults = ourResults;

  var eligible = [];
  var token = null;

  pending.entries.forEach(function (entry) {
    if (result.authFailed) return;
    var it = itemsById[entry.id];

    if (!it && entry.source === 'recovery') {
      if (!token) token = ScriptApp.getOAuthToken();
      var lookup = fetchRecoveryItem_(entry, token);
      if (lookup.status === 'auth_error') {
        result.authFailed = true;
        return;
      }
      if (lookup.status === 'ok') {
        it = lookup.item;
        ourResults[entry.id] = lookup.isOurResult;
        if (it.mimeType !== PDF) {
          result.counts.skipped++;
          result.startedMessages.push((it.title || 'File') + ' is not a PDF and could not be processed.');
          return;
        }
      } else if (lookup.status === 'denied') {
        result.remainingEntries.push(entry);
        result.remainingQueue.push(entry.id);
        result.startedMessages.push(
          'Access to ' + (entry.title || 'PDF') + ' was not granted yet. Click Grant access to next PDF to try again.'
        );
        return;
      } else {
        result.remainingEntries.push(entry);
        result.remainingQueue.push(entry.id);
        var lookupErr = lookup.message || ('Could not verify access to ' + (entry.title || 'PDF') + '.');
        result.counts.failed++;
        result.counts.lastError = lookupErr;
        result.startedMessages.push(lookupErr);
        return;
      }
    } else if (!it && opts.recoveryOnly) {
      result.remainingEntries.push(entry);
      result.remainingQueue.push(entry.id);
      return;
    }

    var decision = actionEligibility_(classifyItem_(it, activeFiles, null, ourResults), pending.action, it ? activeFiles[it.id] : null);
    if (decision === 'run') {
      eligible.push(it);
    } else if (decision === 'need_access') {
      result.remainingEntries.push(entry);
      result.remainingQueue.push(entry.id);
    } else {
      result.counts.skipped++;
    }
  });

  if (!result.authFailed && eligible.length) {
    var batch = startJobsBatch_(eligible, pending.action, pending.lang);
    appendJobs_(batch.newJobs);
    result.counts.started += batch.started;
    result.counts.failed += batch.failed;
    if (batch.lastError) result.counts.lastError = batch.lastError;
    if (batch.authFailed) result.authFailed = true;
    var prefix = actionStartedLabel_(pending.action) + ': ';
    batch.newJobs.forEach(function (job) {
      result.startedIds[job.fileId] = pending.action;
      result.startedMessages.push(prefix + job.title);
    });
    if (batch.failed > 0) {
      var failNotice = formatBatchFailureNotice_(batch);
      if (failNotice) result.startedMessages.push(failNotice);
    }
  }

  if (result.authFailed) {
    clearPending_();
    result.remainingEntries = [];
    result.remainingQueue = [];
  } else if (result.remainingEntries.length) {
    savePending_(result.remainingEntries, pending.action, pending.lang);
  } else {
    clearPending_();
  }
  return result;
}

function appendJobs_(newJobs) {
  if (!newJobs || !newJobs.length) return;
  var jobs = loadJobs_();
  var newFileIds = {};
  newJobs.forEach(function (j) {
    if (j && j.fileId) newFileIds[j.fileId] = true;
  });
  jobs.forEach(function (j) {
    if (j && j.fileId && newFileIds[j.fileId] && (j.status === 'error' || j.status === 'expired')) {
      j.superseded = true;
    }
  });
  saveJobs_(jobs.concat(newJobs));
}

function actionStartedLabel_(action) {
  return { replace: 'OCR started', flatten: 'Flatten started', revert: 'Revert started' }[action] || 'OCR started';
}

/** Classifies a selected Drive item into a single canonical state shared by card rendering and action handlers. */
function classifyItem_(it, activeFiles, startedIds, ourResults, syncUnreachable) {
  if (!it || it.mimeType !== PDF) return 'not_pdf';
  if (startedIds && startedIds[it.id]) return 'started';
  var entry = activeFiles && activeFiles[it.id];
  var blockingAction = entry ? (typeof entry === 'object' ? blockingActionFor_(entry) : 'replace') : null;
  if (blockingAction) {
    if (syncUnreachable && blockingAction === 'replace' && it.addonHasFileScopePermission === true && (ourResults ? !!ourResults[it.id] : isOurResult_(it.id))) {
      return 'revertible';
    }
    return 'active';
  }
  if (it.addonHasFileScopePermission !== true) return 'need_access';
  var isRevertible = ourResults ? !!ourResults[it.id] : isOurResult_(it.id);
  if (isRevertible) return 'revertible';
  return 'ready';
}

/** Maps a canonical item state and action ('replace', 'flatten', 'revert') to 'run', 'need_access', or 'skip'. */
function actionEligibility_(state, action, activeEntry) {
  if (action === 'replace') {
    if (state === 'ready') return 'run';
    if (state === 'need_access') return 'need_access';
    return 'skip';
  }
  if (action === 'revert') {
    return state === 'revertible' ? 'run' : 'skip';
  }
  if (action === 'flatten') {
    if (activeEntry && activeEntry.flatten) return 'skip';
    if (state === 'ready' || state === 'revertible') return 'run';
    if (state === 'need_access') return 'need_access';
    return 'skip';
  }
  return 'skip';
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
    var cleanError = counts.lastError ? String(counts.lastError).replace(/[\s.]+$/, '') : '';
    parts.push(cleanError
      ? failed + ' failed (' + cleanError + ').'
      : failed + ' failed.');
  }
  return parts.length ? parts.join(' ') : 'Select a PDF first.';
}

function formatBatchFailureNotice_(counts) {
  var failed = counts.failed || 0;
  if (!failed) return null;
  var prefix = failed + (failed === 1 ? ' PDF could not be started' : ' PDFs could not be started');
  return counts.lastError ? prefix + ': ' + counts.lastError : prefix + '.';
}

function formatConcurrencyNotice_(toStart, activeJobCount, maxActiveJobs) {
  var capLabel = maxActiveJobs + (maxActiveJobs === 1 ? ' PDF' : ' PDFs');
  var available = Math.max(0, maxActiveJobs - activeJobCount);
  if (activeJobCount === 0) {
    return 'Up to ' + capLabel + ' can run at once. Starting ' + toStart +
      (toStart === 1 ? ' file' : ' files') + ' will queue ' + maxActiveJobs +
      ' and report an active job limit notice for the rest.';
  }
  if (available > 0) {
    return 'Up to ' + capLabel + ' can run at once (' + activeJobCount + ' already running). Starting ' +
      toStart + (toStart === 1 ? ' file' : ' files') + ' will queue ' + available +
      ' and report an active job limit notice for the rest.';
  }
  return 'Up to ' + capLabel + ' can run at once (' + activeJobCount +
    ' already running). Wait for a running job to finish before starting another.';
}

function formatTransportError_(err) {
  var raw = String((err && err.message) || err || '');
  if (raw.indexOf('__OCR_URL__') !== -1 || /invalid (argument|url)/i.test(raw)) {
    return 'The OCR server is not configured. Check the add-on server URL and try again.';
  }
  return 'Could not reach the OCR server. Check your connection and try again.';
}

function makeSubmissionError_(message, flags) {
  var err = new Error(message);
  err.isSubmissionError = true;
  if (flags) {
    if (flags.isAuthError) err.isAuthError = true;
    if (flags.isStaleLanguage) err.isStaleLanguage = true;
    if (flags.isActiveLimit) err.isActiveLimit = true;
  }
  return err;
}

function formatSubmissionCatchError_(err) {
  if (err && err.isSubmissionError && err.message) return err.message;
  return formatTransportError_(err);
}

function classifySubmissionHttpError_(code, body) {
  var errCode = (body && (body.error_code || body.error)) || '';
  if (code === 400) {
    if (errCode === 'unsupported language' || (body && body.error === 'unsupported language')) {
      try { CacheService.getScriptCache().remove(HEALTH_CACHE_KEY); } catch (e) { /* ignore */ }
      return {
        kind: 'stale_language',
        message: 'Selected OCR language is no longer available on the server. Review the updated OCR languages and try again.',
        isAuthError: false,
        isStaleLanguage: true,
        isActiveLimit: false,
        stopBatch: true
      };
    }
    return {
      kind: 'bad_request',
      message: 'The request was rejected by the OCR server. Check your selection and try again.',
      isAuthError: false,
      isStaleLanguage: false,
      isActiveLimit: false,
      stopBatch: false
    };
  }
  if (code === 401) {
    return {
      kind: 'auth',
      message: 'Authorization expired or missing. Re-authorize OCR for Drive and try again.',
      isAuthError: true,
      isStaleLanguage: false,
      isActiveLimit: false,
      stopBatch: true
    };
  }
  if (code === 429) {
    var quotaBody = { error: errCode, error_details: body && body.error_details };
    var isActiveLimit = errCode === 'active_limit';
    return {
      kind: isActiveLimit ? 'active_limit' : 'quota',
      message: formatQuotaError_(quotaBody),
      isAuthError: false,
      isStaleLanguage: false,
      isActiveLimit: isActiveLimit,
      stopBatch: true
    };
  }
  if (code === 503) {
    return {
      kind: 'unavailable',
      message: 'The server queue is full. Try again in a minute.',
      isAuthError: false,
      isStaleLanguage: false,
      isActiveLimit: false,
      stopBatch: true
    };
  }
  return {
    kind: 'server_error',
    message: 'Server error (HTTP ' + code + ')',
    isAuthError: false,
    isStaleLanguage: false,
    isActiveLimit: false,
    stopBatch: false
  };
}

/** Sends one job to the server. Returns a short message for the user. */
function startJob_(item, action, lang, createdOut) {
  var activeLang = lang || getUserLang_();
  var res;
  try {
    res = UrlFetchApp.fetch(OCR_URL + '/jobs', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
      payload: JSON.stringify({ fileId: item.id, action: action, lang: activeLang })
    });
  } catch (err) {
    throw makeSubmissionError_(formatTransportError_(err));
  }
  var code = res.getResponseCode();
  var body = parseJsonSafe_(res.getContentText());
  if (code !== 202) {
    var classified = classifySubmissionHttpError_(code, body);
    throw makeSubmissionError_(classified.message, classified);
  }
  var jobRecord = {
    jobId: body.jobId,
    fileId: item.id,
    title: String(item.title || '').slice(0, MAX_TITLE_LEN),
    action: action,
    startedAt: Date.now()
  };
  appendJobs_([jobRecord]);
  if (createdOut && jobRecord.jobId) {
    createdOut.job = jobRecord;
  }
  return { replace: 'OCR started: ', flatten: 'Flatten started: ', revert: 'Revert started: ' }[action] + item.title;
}

/** Sends a batch of jobs in one request (falls back to serial /jobs with early stop on 400 stale language/401/429/503 if server returns 404). */
function startJobsBatch_(items, action, lang) {
  var out = {
    newJobs: [],
    started: 0,
    failed: 0,
    lastError: '',
    authFailed: false,
    staleLanguage: false,
    activeLimit: false,
    rateLimited: false,
    queueFull: false
  };
  if (!items || !items.length) return out;
  var activeLang = lang || getUserLang_();
  var token = ScriptApp.getOAuthToken();
  var now = Date.now();
  try {
    var res = UrlFetchApp.fetch(OCR_URL + '/jobs/batch', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + token },
      payload: JSON.stringify({
        items: items.map(function (it) { return { fileId: it.id, action: action, lang: activeLang }; })
      })
    });
    var code = res.getResponseCode();
    if (code === 200 || code === 202) {
      var results = parseJsonSafe_(res.getContentText()).results || [];
      for (var i = 0; i < items.length; i++) {
        var it = items[i], r = results[i] || {};
        if (r.http === 202 && r.jobId) {
          out.newJobs.push({
            jobId: r.jobId,
            fileId: it.id,
            title: String(it.title || '').slice(0, MAX_TITLE_LEN),
            action: action,
            startedAt: now
          });
          out.started++;
        } else {
          var itemErr = classifySubmissionHttpError_(r.http || code, r);
          if (itemErr.isAuthError) {
            out.authFailed = true;
            return out;
          }
          if ((r.http || code) === 429) out.rateLimited = true;
          if ((r.http || code) === 503) out.queueFull = true;
          out.failed++;
          out.lastError = itemErr.message;
          if (itemErr.isStaleLanguage) out.staleLanguage = true;
          if (itemErr.isActiveLimit) out.activeLimit = true;
        }
      }
      return out;
    }
    if (code === 401) {
      out.authFailed = true;
      return out;
    }
    if (code === 404) {
      for (var j = 0; j < items.length; j++) {
        var item = items[j];
        var sres = UrlFetchApp.fetch(OCR_URL + '/jobs', {
          method: 'post', contentType: 'application/json', muteHttpExceptions: true,
          headers: { Authorization: 'Bearer ' + token },
          payload: JSON.stringify({ fileId: item.id, action: action, lang: activeLang })
        });
        var scode = sres.getResponseCode();
        var sbody = parseJsonSafe_(sres.getContentText());
        if (scode === 202 && sbody.jobId) {
          out.newJobs.push({
            jobId: sbody.jobId,
            fileId: item.id,
            title: String(item.title || '').slice(0, MAX_TITLE_LEN),
            action: action,
            startedAt: Date.now()
          });
          out.started++;
        } else {
          var sErr = classifySubmissionHttpError_(scode, sbody);
          if (sErr.isAuthError) {
            out.authFailed = true;
            break;
          }
          if (scode === 429) out.rateLimited = true;
          if (scode === 503) out.queueFull = true;
          if (sErr.isStaleLanguage) out.staleLanguage = true;
          if (sErr.isActiveLimit) out.activeLimit = true;
          out.lastError = sErr.message;
          if (sErr.stopBatch) {
            out.failed += items.length - j;
            break;
          }
          out.failed++;
        }
      }
      return out;
    }
    var errBody = parseJsonSafe_(res.getContentText());
    var batchErr = classifySubmissionHttpError_(code, errBody);
    if (batchErr.isAuthError) {
      out.authFailed = true;
      return out;
    }
    out.failed = items.length;
    if (code === 429) out.rateLimited = true;
    if (code === 503) out.queueFull = true;
    out.lastError = batchErr.message;
    if (batchErr.isStaleLanguage) out.staleLanguage = true;
    if (batchErr.isActiveLimit) out.activeLimit = true;
  } catch (err) {
    out.failed = items.length - out.started;
    out.lastError = formatTransportError_(err);
  }
  return out;
}

function buildDriveCard_(allItems, startedMessages, startedIds, remainingQueue, pendingAction, prefetchedOurResults, errorBanner) {
  allItems = allItems || [];
  startedMessages = startedMessages || [];
  startedIds = startedIds || {};
  if (remainingQueue == null) {
    var pending = loadPending_();
    remainingQueue = pending ? pending.ids : [];
    if (pendingAction == null) pendingAction = pending ? pending.action : 'replace';
  }
  pendingAction = pendingAction || 'replace';

  var truncated = allItems.length > MAX_SELECTION;
  var items = allItems.slice(0, MAX_SELECTION);
  var queuedSet = {};
  remainingQueue.forEach(function (id) { queuedSet[id] = true; });
  var jobs = loadJobs_();
  var syncBanner = null;
  var syncUnreachable = false;
  if (!Object.keys(startedIds).length && hasPendingJobForItems_(items, jobs, startedIds)) {
    var sync = syncActiveJobs_(jobs);
    jobs = sync.jobs;
    syncBanner = sync.banner;
    syncUnreachable = sync.unreachable;
  }
  var activeFiles = activeFileActions_(jobs);
  var latestJobs = latestJobByFile_(jobs);
  var activeJobCount = countActiveJobs_(jobs);

  var ourResults = {};
  if (prefetchedOurResults) {
    Object.keys(prefetchedOurResults).forEach(function (id) {
      ourResults[id] = prefetchedOurResults[id];
    });
  }
  var missingIds = [];
  items.forEach(function (it) {
    if (it.mimeType !== PDF || startedIds[it.id] || it.addonHasFileScopePermission !== true) return;
    if (Object.prototype.hasOwnProperty.call(ourResults, it.id)) return;
    var blockingAction = blockingActionFor_(activeFiles[it.id]);
    if (!blockingAction || (syncUnreachable && blockingAction === 'replace')) {
      missingIds.push(it.id);
    }
  });
  if (missingIds.length) {
    var fetched = fetchOurResults_(missingIds);
    Object.keys(fetched).forEach(function (id) {
      ourResults[id] = fetched[id];
    });
  }

  var readyCount = 0, needsFlattenCount = 0, needAccessCount = 0, revertibleCount = 0, startedCount = 0, skippedCount = 0;
  var toStart = 0, toRevert = 0, toFlatten = 0;
  var rows = items.map(function (it) {
    var state = classifyItem_(it, activeFiles, startedIds, ourResults, syncUnreachable);
    var activeEntry = state === 'not_pdf' ? null : activeFiles[it.id];
    var note;
    if (state === 'not_pdf') {
      note = 'Not a PDF (skipped)';
      skippedCount++;
    } else {
      var blockingAction = blockingActionFor_(activeEntry);
      if (state === 'started') {
        note = actionStartedLabel_(startedIds[it.id]);
        startedCount++;
      } else if (state === 'active') {
        note = blockingAction === 'revert' ? 'Revert in progress' : 'OCR in progress';
        startedCount++;
      } else {
        var latestJob = latestJobs[it.id];
        var isFlattenRecoverable = state === 'ready'
          && !(activeEntry && activeEntry.flatten)
          && !!(latestJob
            && latestJob.status === 'error'
            && (!latestJob.action || latestJob.action === 'replace')
            && isFlattenRecoverableError_(latestJob.error));
        if (state === 'need_access') {
          note = 'Needs permission';
          needAccessCount++;
        } else if (state === 'revertible') {
          note = 'OCR done, can be reverted';
          revertibleCount++;
        } else if (isFlattenRecoverable) {
          note = 'Ready';
          needsFlattenCount++;
        } else {
          note = 'Ready';
          readyCount++;
        }
        if (activeEntry && activeEntry.flatten) {
          var baseStatus = state === 'revertible' ? 'OCR done' : note;
          note = baseStatus + ' - Flatten copy in progress';
        } else {
          if (latestJob && latestJob.status === 'error') {
            var errInfo = formatJobError_(latestJob.error, latestJob.error_details);
            var errAction = { replace: 'OCR', flatten: 'flatten', revert: 'revert' }[latestJob.action] || 'OCR';
            note = 'Last ' + errAction + ' failed: ' + escapeHtml_(errInfo.title);
          }
        }
      }
    }
    var replaceElig = actionEligibility_(state, 'replace', activeEntry);
    if (replaceElig === 'run' || (replaceElig === 'need_access' && !queuedSet[it.id])) {
      toStart++;
    }
    if (actionEligibility_(state, 'revert', activeEntry) === 'run') {
      toRevert++;
    }
    var flattenElig = actionEligibility_(state, 'flatten', activeEntry);
    if (flattenElig === 'run' || (flattenElig === 'need_access' && !queuedSet[it.id])) {
      toFlatten++;
    }
    return { title: it.title, note: note };
  });

  var card = CardService.newCardBuilder()
    .setHeader(CardService.newCardHeader().setTitle('OCR for Drive').setSubtitle('Version ' + OCR_VERSION));

  if (errorBanner) {
    card.addSection(CardService.newCardSection()
      .addWidget(CardService.newTextParagraph().setText('<b>' + escapeHtml_(errorBanner) + '</b>')));
  }

  if (syncBanner) {
    card.addSection(CardService.newCardSection()
      .addWidget(CardService.newTextParagraph().setText('<b>' + escapeHtml_(syncBanner) + '</b>'))
      .addWidget(CardService.newTextButton().setText('Refresh status')
        .setOnClickAction(CardService.newAction().setFunctionName('onOcrDriveRefresh'))));
  }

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
  if (needsFlattenCount) summaryParts.push(needsFlattenCount + (needsFlattenCount === 1 ? ' needs flatten' : ' need flatten'));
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

  var serverHealth = getServerHealth_();
  var promoteFlatten = needsFlattenCount > 0 && toFlatten > 0;
  var freshStartCount = toStart - needsFlattenCount;
  var startInPrimary = toStart > 0 && (!promoteFlatten || freshStartCount > 0);
  var startInAdvanced = toStart > 0 && !startInPrimary;
  var flattenInAdvanced = toFlatten > 0 && !promoteFlatten;
  var showLangAboveActions = startInPrimary || promoteFlatten;
  var replaceNoticeText = (toStart + remainingQueue.length) === 1
    ? 'Start OCR replaces the PDF in place. The original version is kept in Google Drive storage and can be reverted.'
    : 'Start OCR replaces each PDF in place. The original version is kept in Google Drive storage and can be reverted.';
  var flattenHelperText = 'Creates a separate, larger 300 DPI grayscale copy so you can compare against existing OCR without changing the original file.';

  // Section 2: OCR Languages (rendered above Primary Actions only when Start OCR or promoted Flatten is in Primary Actions)
  if (showLangAboveActions) {
    card.addSection(buildLangSection_(serverHealth.languages));
  }

  // Section 3: Primary Actions
  var actionsSection = CardService.newCardSection();
  var maxActiveJobs = serverHealth.maxActiveJobs;
  var hasActions = false;

  if (startInPrimary || (remainingQueue.length > 0 && pendingAction === 'replace')) {
    actionsSection.addWidget(CardService.newTextParagraph().setText(replaceNoticeText));
  }
  var primaryJobCount = startInPrimary ? toStart : (promoteFlatten ? toFlatten : 0);
  if (primaryJobCount > 0 && (primaryJobCount + activeJobCount) > maxActiveJobs) {
    actionsSection.addWidget(CardService.newTextParagraph().setText(
      escapeHtml_(formatConcurrencyNotice_(primaryJobCount, activeJobCount, maxActiveJobs))
    ));
  }
  if (startInPrimary) {
    actionsSection.addWidget(CardService.newTextButton()
      .setText('Start OCR (' + toStart + ')')
      .setTextButtonStyle(CardService.TextButtonStyle.FILLED)
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrStart')));
    hasActions = true;
  }
  if (promoteFlatten) {
    if (!startInPrimary) {
      actionsSection.addWidget(CardService.newTextParagraph().setText(flattenHelperText));
    }
    actionsSection.addWidget(CardService.newTextButton()
      .setText('Flatten and re-OCR (new copy) (' + toFlatten + ')')
      .setTextButtonStyle(startInPrimary ? CardService.TextButtonStyle.TEXT : CardService.TextButtonStyle.FILLED)
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrFlatten')));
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
  if (toRevert > 0) {
    actionsSection.addWidget(CardService.newTextButton()
      .setText('Revert OCR (' + toRevert + ')')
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

  // Section 4: Collapsible Advanced Options
  if (flattenInAdvanced || startInAdvanced) {
    var advancedSection = CardService.newCardSection()
      .setHeader('Advanced options')
      .setCollapsible(true)
      .setNumUncollapsibleWidgets(0);
    if (flattenInAdvanced) {
      if (!showLangAboveActions) {
        advancedSection.addWidget(buildLangInput_(serverHealth.languages));
      }
      advancedSection
        .addWidget(CardService.newTextParagraph().setText(flattenHelperText))
        .addWidget(CardService.newTextButton()
          .setText('Flatten and re-OCR (new copy) (' + toFlatten + ')')
          .setTextButtonStyle(CardService.TextButtonStyle.TEXT)
          .setOnClickAction(CardService.newAction().setFunctionName('onOcrFlatten')));
    }
    if (startInAdvanced) {
      advancedSection
        .addWidget(CardService.newTextParagraph().setText(replaceNoticeText))
        .addWidget(CardService.newTextButton()
          .setText('Start OCR (' + toStart + ')')
          .setTextButtonStyle(CardService.TextButtonStyle.TEXT)
          .setOnClickAction(CardService.newAction().setFunctionName('onOcrStart')));
    }
    card.addSection(advancedSection);
  }

  // Fixed Footer: Status Navigation
  card.setFixedFooter(CardService.newFixedFooter()
    .setPrimaryButton(CardService.newTextButton()
      .setText('View OCR status')
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrStatus'))));

  return card.build();
}

/** Shared card renderer that preserves any active pending permission queue unless an explicit queue is passed. */
function renderCurrentCard_(items, startedMessages, startedIds, remainingQueue, pendingAction, prefetchedOurResults) {
  items = items || [];
  if (items.length) {
    return buildDriveCard_(items, startedMessages, startedIds, remainingQueue, pendingAction, prefetchedOurResults);
  }
  var queue = remainingQueue;
  if (queue == null) {
    var pending = loadPending_();
    queue = pending ? pending.ids : [];
  }
  return buildHomepageCard_(startedMessages, queue);
}

/**
 * Contextual card. If a permission queue is active and Drive now says we have access to a queued PDF, the job starts
 * here right after the user clicked Allow, and a Continue button guides the user through any remaining queued PDFs.
 */
function onDriveItemsSelected(e) {
  var allItems = (e && e.drive && e.drive.selectedItems) || [];
  var rec = reconcilePendingQueue_(allItems);
  if (rec.authFailed) return buildReauthCard_();
  var messages = [];
  if (rec.batchNotice) messages.push(rec.batchNotice);
  rec.startedMessages.forEach(function (m) { messages.push(m); });
  return buildDriveCard_(allItems, messages, rec.startedIds, rec.remainingQueue, rec.pendingAction, rec.prefetchedOurResults);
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
  var allItems = (e && e.drive && e.drive.selectedItems) || [];
  var items = allItems.slice(0, MAX_SELECTION);
  var formLangs = extractLangSelection_(e);
  var lang = (formLangs && formLangs.length) ? formLangs.join('+') : getUserLang_();
  var jobs = loadJobs_();
  var activeFiles = activeFileActions_(jobs);
  var needsSync = items.some(function (it) {
    if (!it || it.mimeType !== PDF) return false;
    var entry = activeFiles[it.id];
    if (!entry) return false;
    if (action === 'flatten') return !!(entry.flatten || blockingActionFor_(entry));
    return (action === 'replace' || action === 'revert') && !!blockingActionFor_(entry);
  });
  if (needsSync) {
    var sync = syncActiveJobs_(jobs);
    jobs = sync.jobs;
    activeFiles = activeFileActions_(jobs);
  }
  var counts = { started: 0, queued: 0, skipped: 0, failed: 0, lastError: '', staleLanguage: false, activeLimit: false };
  var needAccessEntries = [];
  var permittedIds = [];
  items.forEach(function (it) {
    if (it && it.mimeType === PDF && !blockingActionFor_(activeFiles[it.id]) && it.addonHasFileScopePermission === true) {
      permittedIds.push(it.id);
    }
  });
  var ourResults = (action === 'replace' || action === 'revert') ? fetchOurResults_(permittedIds) : {};
  var eligible = [];
  items.forEach(function (it) {
    var decision = actionEligibility_(classifyItem_(it, activeFiles, null, ourResults), action, it ? activeFiles[it.id] : null);
    if (decision === 'need_access') {
      needAccessEntries.push({
        id: it.id,
        title: String(it.title || '').slice(0, MAX_TITLE_LEN),
        source: 'selection'
      });
      return;
    }
    if (decision !== 'run') { counts.skipped++; return; }
    eligible.push(it);
  });
  var authFailed = false;
  var capacityLimited = false;
  var createdJobs = [];
  if (eligible.length) {
    var batch = startJobsBatch_(eligible, action, lang);
    counts.started += batch.started;
    counts.failed += batch.failed;
    if (batch.lastError) counts.lastError = batch.lastError;
    if (batch.staleLanguage) counts.staleLanguage = true;
    if (batch.activeLimit) counts.activeLimit = true;
    authFailed = batch.authFailed;
    capacityLimited = !!(batch.rateLimited || batch.queueFull);
    createdJobs = batch.newJobs || [];
    appendJobs_(createdJobs);
  }
  if (authFailed) {
    return CardService.newActionResponseBuilder()
      .setNavigation(CardService.newNavigation().pushCard(buildReauthCard_()))
      .build();
  }
  if (needAccessEntries.length && !capacityLimited) {
    counts.queued = needAccessEntries.length;
    var batchNotice = (counts.started > 0 || counts.failed > 0)
      ? formatBatchSummary_(action, {
        started: counts.started,
        failed: counts.failed,
        skipped: counts.skipped,
        lastError: counts.lastError
      })
      : null;
    savePending_(needAccessEntries, action, lang, batchNotice);
    return CardService.newDriveItemsSelectedActionResponseBuilder().requestFileScope(needAccessEntries[0].id).build();
  }
  var summary = formatBatchSummary_(action, counts);
  if (counts.started > 0) {
    var statusNotice = counts.failed > 0 ? formatBatchFailureNotice_(counts) : null;
    var freshOpts = buildFreshStatusOpts_(createdJobs);
    return CardService.newActionResponseBuilder()
      .setNotification(CardService.newNotification().setText(summary))
      .setNavigation(CardService.newNavigation().pushCard(buildStatusCard_(statusNotice, freshOpts)))
      .build();
  }
  if (counts.failed > 0) {
    var failureNotice = formatBatchFailureNotice_(counts);
    if (counts.activeLimit) {
      return CardService.newActionResponseBuilder()
        .setNotification(CardService.newNotification().setText(summary))
        .setNavigation(CardService.newNavigation().pushCard(buildStatusCard_(failureNotice)))
        .build();
    }
    return CardService.newActionResponseBuilder()
      .setNotification(CardService.newNotification().setText(summary))
      .setNavigation(CardService.newNavigation().updateCard(
        buildDriveCard_(allItems, [], {}, [], action, ourResults, failureNotice)
      ))
      .build();
  }
  return notify_(summary);
}

function onOcrStart(e) { return runAction_(e, 'replace'); }
function onOcrFlatten(e) { return runAction_(e, 'flatten'); }
function onOcrRevert(e) { return runAction_(e, 'revert'); }

function onOcrDriveRefresh(e) {
  var items = (e && e.drive && e.drive.selectedItems) || [];
  var card = renderCurrentCard_(items);
  return CardService.newActionResponseBuilder()
    .setNavigation(CardService.newNavigation().updateCard(card))
    .build();
}

/** Requests file access for the next queued PDF, starting any queued PDFs that already gained access. */
function onOcrContinue(e) {
  var allItems = (e && e.drive && e.drive.selectedItems) || [];
  var rec = reconcilePendingQueue_(allItems, { recoveryOnly: !allItems.length });
  if (!rec.hadPending) {
    return CardService.newActionResponseBuilder()
      .setNotification(CardService.newNotification().setText('No pending permission requests.'))
      .setNavigation(CardService.newNavigation().updateCard(renderCurrentCard_(allItems, [], {}, [])))
      .build();
  }
  if (rec.authFailed) {
    return CardService.newActionResponseBuilder()
      .setNavigation(CardService.newNavigation().pushCard(buildReauthCard_()))
      .build();
  }
  if (rec.remainingQueue.length) {
    if (!allItems.length && rec.remainingEntries.length && rec.remainingEntries[0].source !== 'recovery') {
      rec.remainingEntries[0].source = 'recovery';
      savePending_(rec.remainingEntries, rec.pendingAction, rec.pendingLang, rec.batchNotice);
    }
    return CardService.newDriveItemsSelectedActionResponseBuilder().requestFileScope(rec.remainingQueue[0]).build();
  }
  var messages = [];
  if (rec.batchNotice) messages.push(rec.batchNotice);
  rec.startedMessages.forEach(function (m) { messages.push(m); });
  return CardService.newActionResponseBuilder()
    .setNotification(CardService.newNotification().setText(formatBatchSummary_(rec.pendingAction, rec.counts)))
    .setNavigation(CardService.newNavigation().updateCard(
      renderCurrentCard_(allItems, messages, rec.startedIds, [], rec.pendingAction, rec.prefetchedOurResults)
    ))
    .build();
}

/** Clears the pending permission queue and refreshes the contextual card. */
function onOcrCancelQueue(e) {
  clearPending_();
  var items = (e && e.drive && e.drive.selectedItems) || [];
  var card = items.length ? onDriveItemsSelected(e) : buildHomepageCard_();
  return CardService.newActionResponseBuilder()
    .setNavigation(CardService.newNavigation().updateCard(card))
    .setNotification(CardService.newNotification().setText('Pending permission queue cleared.'))
    .build();
}

function recoveryActionForError_(job) {
  var code = job && job.error;
  if (code === 'already_searchable' || code === 'overlay_unavailable') return 'flatten';
  if (code === 'no_parents') return 'replace';
  if (code === 'drive_unreachable' || code === 'drive_error' || code === 'replace_failed' || code === 'internal' || code === 'file_changed' || code === 'ocr_timeout') {
    return String(job.action || 'replace');
  }
  if (code === 'drive_not_found') return 'grant';
  if (code === 'drive_auth') return 'reauthorize';
  return null;
}

function canRecoverRecentJob_(job, latestJobs, activeFiles, targetAction) {
  if (!job || job.superseded || !targetAction) return false;
  if (!job.fileId) return targetAction === 'reauthorize';
  if (latestJobs && latestJobs[job.fileId] !== job) return false;
  var checkAction = (targetAction === 'grant' || targetAction === 'reauthorize')
    ? String(job.action || 'replace')
    : targetAction;
  if (conflictingActiveAction_(activeFiles && activeFiles[job.fileId], checkAction)) return false;
  return true;
}

function buildRecoveryButton_(job) {
  var code = job.error;
  var title = String(job.title || 'PDF');
  var shortTitle = formatButtonFileName_(job.title);
  var origAction = String(job.action || 'replace');
  if (isFlattenRecoverableError_(code)) {
    if (!job.fileId) return null;
    return CardService.newTextButton().setText('Flatten and re-OCR ' + shortTitle)
      .setTextButtonStyle(CardService.TextButtonStyle.FILLED)
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrRecover')
        .setParameters({ fileId: String(job.fileId), title: title, action: 'flatten', origAction: origAction }));
  }
  if (code === 'no_parents') {
    if (!job.fileId) return null;
    return CardService.newTextButton().setText('Start OCR ' + shortTitle)
      .setTextButtonStyle(CardService.TextButtonStyle.FILLED)
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrRecover')
        .setParameters({ fileId: String(job.fileId), title: title, action: 'replace', origAction: origAction }));
  }
  if (code === 'drive_unreachable' || code === 'drive_error' || code === 'replace_failed' || code === 'internal' || code === 'file_changed' || code === 'ocr_timeout') {
    if (!job.fileId) return null;
    return CardService.newTextButton().setText('Retry ' + shortTitle)
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrRecover')
        .setParameters({ fileId: String(job.fileId), title: title, action: origAction, origAction: origAction }));
  }
  if (code === 'drive_not_found') {
    if (!job.fileId) return null;
    return CardService.newTextButton().setText('Grant access to ' + shortTitle)
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrRecover')
        .setParameters({ fileId: String(job.fileId), title: title, action: 'grant', origAction: origAction }));
  }
  if (code === 'drive_auth') {
    return CardService.newTextButton().setText('Re-authorize for ' + shortTitle)
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrRecover')
        .setParameters({ fileId: String(job.fileId || ''), title: title, action: 'reauthorize', origAction: origAction }));
  }
  return null;
}

function cacheTerminalJob_(job, st) {
  job.status = st.status;
  if (st.action) job.action = st.action;
  if (st.error) job.error = st.error;
  if (st.error_details) job.error_details = st.error_details;
  if (st.pages !== undefined) job.pages = st.pages;
  if (st.rotated) job.rotated = st.rotated;
  if (st.split) job.split = st.split;
  if (st.upgraded) job.upgraded = st.upgraded;
  if (st.run_s !== undefined) job.run_s = st.run_s;
  if (st.result_id) job.result_id = st.result_id;
  job.finishedAt = Date.now();
}

function formatActiveJobHtml_(job, st) {
  var lines = ['<b>' + escapeHtml_(job.title || 'PDF') + '</b>'];
  if (!st) {
    lines.push('Status pending refresh');
    return lines.join('<br>');
  }
  if (st.status === 'queued') {
    var actionLabel = OCR_ACTION_LABELS[st.action || job.action] || 'OCR';
    var q = ['Queued', actionLabel];
    if (st.queue_pos) q.push('position ' + st.queue_pos);
    if (st.age_s !== undefined) q.push(formatDuration_(st.age_s));
    lines.push(q.join(' \u00b7 '));
    return lines.join('<br>');
  }
  if (st.status === 'running') {
    var stageLabel = OCR_STAGES[st.stage] || 'Processing';
    if (st.stage === 'ocr' && st.pages_total > 0) {
      var done = st.pages_done || 0;
      var pct = Math.min(100, Math.round((done * 100) / st.pages_total));
      var progress = 'OCR page ' + done + ' of ' + st.pages_total + ' (' + pct + '%)';
      if (st.run_s !== undefined) progress += ' \u00b7 ' + formatDuration_(st.run_s);
      lines.push(progress);
    } else {
      var detail = stageLabel;
      if (st.run_s !== undefined) detail += ' \u00b7 ' + formatDuration_(st.run_s);
      lines.push(detail);
    }
    return lines.join('<br>');
  }
  lines.push(escapeHtml_(st.status || 'Processing'));
  return lines.join('<br>');
}

function formatRecentJobHtml_(job) {
  var lines = ['<b>' + escapeHtml_(job.title || 'PDF') + '</b>'];
  var relTime = formatRelativeTime_(job.finishedAt);
  var timeSuffix = relTime ? ' \u00b7 ' + relTime : '';
  if (job.status === 'done') {
    var action = job.action || 'replace';
    var doneLabel = OCR_DONE[action] || 'Done';
    var meta = [];
    if (job.pages) meta.push(job.pages + (job.pages === 1 ? ' page' : ' pages'));
    if (job.run_s !== undefined) meta.push(formatDuration_(job.run_s));
    if (action === 'replace') {
      if (job.rotated) meta.push('rotated ' + job.rotated + '\u00b0');
      if (job.split) meta.push(job.split + (job.split === 1 ? ' page split' : ' pages split'));
      if (job.upgraded) meta.push(job.upgraded + (job.upgraded === 1 ? ' page improved' : ' pages improved'));
    }
    lines.push(escapeHtml_(doneLabel) + timeSuffix);
    if (meta.length) lines.push(escapeHtml_(meta.join(', ')));
  } else if (job.status === 'error') {
    var errInfo = formatJobError_(job.error, job.error_details);
    lines.push('Failed: ' + escapeHtml_(errInfo.title) + timeSuffix);
    lines.push(escapeHtml_(errInfo.detail));
  } else if (job.status === 'expired') {
    lines.push('Expired' + timeSuffix);
    lines.push('Server status expired after 1 hour or a server restart. The file in Drive may already be updated.');
  }
  return lines.join('<br>');
}

function buildStatusCard_(notice, opts) {
  var sync = (opts && Array.isArray(opts.jobs) && opts.liveStates)
    ? opts
    : syncActiveJobs_(loadJobs_(), opts);
  var jobs = sync.jobs;
  var liveStates = sync.liveStates;
  var banner = sync.banner;
  var latestJobs = latestJobByFile_(jobs);
  var activeFiles = activeFileActions_(jobs);

  var activeJobs = [];
  var recentJobs = [];
  jobs.slice().reverse().forEach(function (j) {
    if (isTerminalStatus_(j.status)) recentJobs.push(j);
    else activeJobs.push(j);
  });

  var card = CardService.newCardBuilder()
    .setHeader(CardService.newCardHeader().setTitle('OCR status').setSubtitle('Version ' + OCR_VERSION));

  if (notice) {
    card.addSection(CardService.newCardSection()
      .addWidget(CardService.newTextParagraph().setText(escapeHtml_(notice))));
  }

  if (banner) {
    var bannerSection = CardService.newCardSection()
      .addWidget(CardService.newTextParagraph().setText('<b>' + escapeHtml_(banner) + '</b>'))
      .addWidget(CardService.newTextButton().setText('Refresh')
        .setOnClickAction(CardService.newAction().setFunctionName('onOcrStatusRefresh')));
    card.addSection(bannerSection);
  }

  if (!jobs.length) {
    card.addSection(CardService.newCardSection()
      .addWidget(CardService.newTextParagraph().setText(
        '<b>No OCR jobs yet.</b><br>' +
        '1. Select a scanned PDF in Google Drive.<br>' +
        '2. Click <b>Start OCR</b> in the side panel.<br>' +
        '3. Return here to track progress and open finished files.'
      )));
  } else {
    if (activeJobs.length) {
      var activeSection = CardService.newCardSection().setHeader('Active jobs');
      activeJobs.forEach(function (j) {
        activeSection.addWidget(CardService.newTextParagraph().setText(formatActiveJobHtml_(j, liveStates[j.jobId])));
      });
      activeSection.addWidget(CardService.newTextParagraph().setText('Status updates when you click Refresh.'));
      card.addSection(activeSection);
    }
    if (recentJobs.length) {
      var recentSection = CardService.newCardSection().setHeader('Recent jobs');
      recentJobs.forEach(function (j) {
        recentSection.addWidget(CardService.newTextParagraph().setText(formatRecentJobHtml_(j)));
        if (j.status === 'error') {
          var targetAction = recoveryActionForError_(j);
          if (canRecoverRecentJob_(j, latestJobs, activeFiles, targetAction)) {
            var recoverBtn = buildRecoveryButton_(j);
            if (recoverBtn) recentSection.addWidget(recoverBtn);
          }
        } else if (j.result_id && j.status === 'done') {
          recentSection.addWidget(CardService.newTextButton().setText('Open ' + formatButtonFileName_(j.title))
            .setOpenLink(CardService.newOpenLink().setUrl('https://drive.google.com/file/d/' + j.result_id + '/view')));
        } else if (j.status === 'expired' && j.fileId) {
          var expTitle = String(j.title || 'PDF');
          var expShortTitle = formatButtonFileName_(j.title);
          var expOrigAction = String(j.action || 'replace');
          recentSection.addWidget(CardService.newTextButton().setText('Open ' + expShortTitle)
            .setOpenLink(CardService.newOpenLink().setUrl('https://drive.google.com/file/d/' + encodeURIComponent(j.fileId) + '/view')));
          if (canRecoverRecentJob_(j, latestJobs, activeFiles, expOrigAction)) {
            recentSection.addWidget(CardService.newTextButton().setText('Retry ' + expShortTitle)
              .setOnClickAction(CardService.newAction().setFunctionName('onOcrRecover')
                .setParameters({ fileId: String(j.fileId), title: expTitle, action: expOrigAction, origAction: expOrigAction })));
          }
        }
      });
      card.addSection(recentSection);
    }
  }

  if (jobs.length) {
    var footer = CardService.newFixedFooter()
      .setPrimaryButton(CardService.newTextButton().setText('Refresh')
        .setOnClickAction(CardService.newAction().setFunctionName('onOcrStatusRefresh')));
    if (recentJobs.length) {
      footer.setSecondaryButton(CardService.newTextButton().setText('Clear finished')
        .setOnClickAction(CardService.newAction().setFunctionName('onOcrClearFinished')));
    }
    card.setFixedFooter(footer);
  }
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
    savePending_([{ id: fileId, title: String(title || 'PDF').slice(0, MAX_TITLE_LEN), source: 'recovery' }], origAction);
    return CardService.newDriveItemsSelectedActionResponseBuilder()
      .requestFileScope(fileId)
      .build();
  }
  if (!fileId) {
    return notify_('Select the PDF in Drive to run this action.');
  }
  var jobs = loadJobs_();
  var activeFiles = activeFileActions_(jobs);
  var conflict = conflictingActiveAction_(activeFiles[fileId], action);
  if (conflict) {
    var sync = syncActiveJobs_(jobs);
    jobs = sync.jobs;
    activeFiles = activeFileActions_(jobs);
    conflict = conflictingActiveAction_(activeFiles[fileId], action);
    if (conflict) {
      var conflictNotice = formatActiveConflictNotice_(conflict, title);
      return CardService.newActionResponseBuilder()
        .setNotification(CardService.newNotification().setText(conflictNotice.slice(0, 140)))
        .setNavigation(CardService.newNavigation().updateCard(buildStatusCard_(conflictNotice, sync)))
        .build();
    }
  }
  try {
    var created = {};
    var msg = startJob_({ id: fileId, title: title }, action, null, created);
    var freshOpts = created.job ? buildFreshStatusOpts_([created.job]) : null;
    return CardService.newActionResponseBuilder()
      .setNotification(CardService.newNotification().setText(msg))
      .setNavigation(CardService.newNavigation().updateCard(buildStatusCard_(null, freshOpts)))
      .build();
  } catch (err) {
    if (err && err.isAuthError) {
      return CardService.newActionResponseBuilder()
        .setNavigation(CardService.newNavigation().pushCard(buildReauthCard_()))
        .build();
    }
    var notice = formatSubmissionCatchError_(err);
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

function onOcrClearFinished() {
  var remaining = loadJobs_().filter(function (j) { return !isTerminalStatus_(j.status); });
  saveJobs_(remaining);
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
