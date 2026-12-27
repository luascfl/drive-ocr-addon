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
 * Privacy: the add-on keeps only the last 10 job ids and file names, a short-lived pending permission queue,
 * and a chunked persistent background queue (file ids, titles, and action settings) in the user's own script
 * properties. It never stores document content. The server URL below is a placeholder replaced locally when
 * the code is pasted into the editor; the repository does not hold the real value.
 */
var OCR_URL = '__OCR_URL__';
var OCR_DOCS_URL = '__OCR_DOCS_URL__';
var DEFAULT_DOCS_URL = 'https://luascfl.github.io/drive-ocr-addon';
var OCR_VERSION = '0.1.38';
var PROP_JOBS = 'OCR_JOBS';
var PROP_PENDING = 'OCR_PENDING';
var PROP_PENDING_PREFIX = 'OCR_PENDING_';
var PROP_BG_QUEUE_META = 'OCR_BG_QUEUE_META';
var PROP_BG_QUEUE_PREFIX = 'OCR_BG_QUEUE_';
var PROP_BG_STATE = 'OCR_BG_STATE';
var PROP_LANG = 'OCR_LANG';
var PROP_UI_LANG = 'OCR_UI_LANG';
var PROP_TRASH_SHORTCUT = 'OCR_TRASH_SHORTCUT';
var DEFAULT_LANG = 'por+eng';
var DEFAULT_UI_LANG = 'en';
var SUPPORTED_UI_LANGS = ['en', 'pt-BR'];
var UI_LANG_LABELS = {
  en: 'English',
  'pt-BR': 'Portugu\u00eas (Brasil)'
};
var FALLBACK_LANGS = ['por', 'eng', 'ara', 'heb'];
var HEALTH_CACHE_KEY = 'OCR_SERVER_HEALTH';
var LANG_CACHE_TTL_S = 6 * 60 * 60;
var MAX_JOBS = 10;
var MAX_VISIBLE_SELECTION_ROWS = 10;
var BG_FEED_BATCH_SIZE = 10;
var PROP_CHUNK_MAX_BYTES = 7000;
var FETCH_ALL_CHUNK_SIZE = 50;
var BG_TRIGGER_HANDLER = 'onBackgroundQueueTick';
var BG_LOCK_TIMEOUT_MS = 5000;
var PENDING_TTL_MS = 5 * 60 * 1000;
var JOB_TTL_MS = 60 * 60 * 1000;
var MAX_TITLE_LEN = 120;
var MAX_BUTTON_TITLE_LEN = 32;
var PDF = 'application/pdf';
var SHORTCUT = 'application/vnd.google-apps.shortcut';
var GOOGLE_PERMISSIONS_URL = 'https://myaccount.google.com/permissions';

var I18N = {
  en: {
    langNames: {
      por: 'Portuguese',
      eng: 'English',
      ara: 'Arabic',
      heb: 'Hebrew'
    },
    errors: {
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
        title: 'Cannot update in place',
        detail: 'Searchable text could not be added directly to this PDF. Your original file was not changed. Use Create searchable copy to make a separate searchable PDF.'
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
        detail: 'Google Drive saved the copy in a different folder. Check My Drive for the file.',
        detail_with_link: 'Google Drive saved the copy in a different folder. Open it directly below.'
      },
      internal: {
        title: 'Internal error',
        detail: 'An unexpected server error occurred.'
      }
    },
    stages: {
      downloading: 'Downloading PDF',
      preparing: 'Preparing pages',
      ocr: 'Running OCR',
      uploading: 'Saving result',
      reverting: 'Reverting file'
    },
    done: {
      replace: 'Done, file replaced',
      flatten: 'Done, new copy created',
      revert: 'Done, original restored'
    },
    actionLabels: {
      replace: 'OCR',
      flatten: 'Searchable copy',
      revert: 'Revert'
    },
    actionStarted: {
      replace: 'OCR started',
      flatten: 'Searchable copy started',
      revert: 'Revert started'
    },
    app_title: 'OCR for Drive',
    card_subtitle: 'Version {version}',
    this_pdf: 'this PDF',
    file_fallback: 'File',
    active_conflict_notice: '{label} is already running for {name}. Wait for it to finish before retrying.',
    banner_auth_expired: 'Authorization expired. Reopen the add-on or refresh Drive, then try again.',
    banner_refresh_http: 'Could not refresh job status right now. Click Refresh to try again.',
    banner_server_unreachable: 'Could not reach the OCR server. Check your connection and try again.',
    banner_server_unavailable: 'OCR server is temporarily unavailable. Try refreshing in a moment.',
    time_just_now: 'just now',
    time_min_ago: '{n} min ago',
    time_hour_ago_one: '{n} hour ago',
    time_hour_ago_other: '{n} hours ago',
    time_day_ago_one: '{n} day ago',
    time_day_ago_other: '{n} days ago',
    quota_rate_limited: 'Too many requests. Try again shortly.',
    quota_generic: 'Too many requests. Try again later.',
    error_fallback_title: 'Error',
    error_fallback_detail: 'An error occurred while processing this file.',
    error_too_many_pages_detail: '{pages} pages exceeds the {max_pages}-page limit. Split the PDF and try again.',
    error_too_large_detail: '{size_mb} MB exceeds the {max_mb} MB limit. Compress or split the PDF and try again.',
    error_page_too_large_detail: 'Page {page} exceeds the maximum allowed dimensions. Resize or split the PDF and try again.',
    reauth_title: 'Re-authorization required',
    reauth_p1: 'Your Google Drive authorization for OCR for Drive has expired or is missing required permissions.',
    reauth_p2: 'Reload Google Drive and reopen OCR for Drive to refresh your session. If the issue persists, revoke and re-grant access to OCR for Drive in your Google Account third-party app permissions.',
    btn_manage_permissions: 'Manage Google permissions',
    btn_back_to_status: 'Back to OCR status',
    ocr_lang_title: 'OCR languages',
    ocr_lang_helper: 'Choose one or more languages to recognize.',
    ocr_lang_reset_notice: 'Select at least one language; reset to Portuguese and English.',
    ocr_lang_saved_notice: 'OCR languages saved: {names}.',
    ui_lang_title: 'Interface language',
    ui_lang_helper: 'Choose the language used for menus, buttons, and messages.',
    ui_lang_saved_notice: 'Interface language saved: {name}.',
    trash_shortcut_title: 'Drive shortcuts',
    trash_shortcut_label: 'Move shortcut to trash after OCR',
    trash_shortcut_helper: 'When OCR finishes on a PDF opened through a Google Drive shortcut, move the shortcut to the trash. The target PDF is not deleted.',
    trash_shortcut_enabled_notice: 'Shortcuts will be moved to trash after OCR finishes.',
    trash_shortcut_disabled_notice: 'Shortcuts will be kept after OCR finishes.',
    btn_grant_next: 'Grant access to next PDF ({count} left)',
    btn_cancel: 'Cancel',
    home_intro: 'Select a scanned PDF in Drive and click Start OCR. The file is straightened if needed, double-page scans are split in half, and the file is replaced with a searchable version. You can revert it afterwards.',
    section_recent_activity: 'Recent activity',
    activity_active_one: '{n} active job',
    activity_active_other: '{n} active jobs',
    activity_recent_one: '{n} recent job',
    activity_recent_other: '{n} recent jobs',
    activity_bg_queued_one: '{n} PDF queued in background',
    activity_bg_queued_other: '{n} PDFs queued in background',
    home_activity_summary: '{parts}. Open View OCR status below for details.',
    btn_view_status: 'View OCR status',
    recovery_not_pdf: '{title} is not a PDF and could not be processed.',
    recovery_access_denied: 'Access to {title} was not granted yet. Click Grant access to next PDF to try again.',
    recovery_verify_failed: 'Could not verify access to {title}.',
    shortcut_target_needs_access: 'Access to the shortcut for {title} was granted, but Google Drive also requires separate access to the target PDF. Click Grant access to next PDF to continue.',
    batchStartedOne: {
      replace: 'Started OCR for {n} PDF.',
      flatten: 'Started searchable copy for {n} PDF.',
      revert: 'Started revert for {n} PDF.'
    },
    batchStartedOther: {
      replace: 'Started OCR for {n} PDFs.',
      flatten: 'Started searchable copy for {n} PDFs.',
      revert: 'Started revert for {n} PDFs.'
    },
    batch_queued: '{n} queued for access.',
    batch_bg_queued: '{n} queued for background processing.',
    batch_skipped_one: '{n} skipped.',
    batch_skipped_other: '{n} skipped.',
    batch_failed_detail: '{n} failed ({error}).',
    batch_failed: '{n} failed.',
    batch_select_pdf_first: 'Select a PDF first.',
    batch_fail_prefix_one: '{n} PDF could not be started',
    batch_fail_prefix_other: '{n} PDFs could not be started',
    err_server_not_configured: 'The OCR server is not configured. Check the add-on server URL and try again.',
    err_stale_language: 'Selected OCR language is no longer available on the server. Review the updated OCR languages and try again.',
    err_bad_request: 'The request was rejected by the OCR server. Check your selection and try again.',
    err_auth: 'Authorization expired or missing. Re-authorize OCR for Drive and try again.',
    err_queue_full: 'The server queue is full. Try again in a minute.',
    err_server_http: 'The OCR server could not process this request. Try again in a moment.',
    row_not_pdf: 'Not a PDF (skipped)',
    row_shortcut_lookup_error: 'Temporary Drive error (refresh to retry)',
    row_revert_in_progress: 'Revert in progress',
    row_ocr_in_progress: 'OCR in progress',
    row_bg_queued: 'Queued in background',
    row_needs_permission: 'Needs permission',
    row_revertible: 'OCR done, can be reverted',
    row_ready: 'Ready',
    row_ocr_done: 'OCR done',
    row_flatten_in_progress: '{base} - Searchable copy in progress',
    rowLastFailed: {
      replace: 'Last OCR failed: {title}',
      flatten: 'Last searchable copy failed: {title}',
      revert: 'Last revert failed: {title}'
    },
    btn_refresh_status: 'Refresh status',
    section_selected_files: 'Selected files ({count})',
    selection_rows_capped: 'Showing first {shown} of {total} selected files. All {total} will be processed.',
    summary_ready_one: '{n} PDF ready',
    summary_ready_other: '{n} PDFs ready',
    summary_needs_flatten_one: '{n} needs a searchable copy',
    summary_needs_flatten_other: '{n} need a searchable copy',
    summary_need_access_one: '{n} needs access',
    summary_need_access_other: '{n} need access',
    summary_revertible_one: '{n} revertible',
    summary_revertible_other: '{n} revertible',
    summary_started_one: '{n} started',
    summary_started_other: '{n} started',
    summary_bg_queued_one: '{n} queued in background',
    summary_bg_queued_other: '{n} queued in background',
    summary_skipped_one: '{n} skipped',
    summary_skipped_other: '{n} skipped',
    summary_lookup_error_one: '{n} temporary Drive error',
    summary_lookup_error_other: '{n} temporary Drive errors',
    summary_none: 'No files selected.',
    banner_shortcut_lookup_error_one: 'Could not check {n} Drive shortcut due to a temporary Drive error. Refresh to try again.',
    banner_shortcut_lookup_error_other: 'Could not check {n} Drive shortcuts due to a temporary Drive error. Refresh to try again.',
    replace_notice_one: 'Start OCR replaces the PDF in place. The original version is kept in Google Drive storage and can be reverted.',
    replace_notice_other: 'Start OCR replaces each PDF in place. The original version is kept in Google Drive storage and can be reverted.',
    flatten_helper: 'Creates a separate searchable copy without changing the original file. Useful when a PDF already has text or could not be updated in place.',
    btn_start_ocr_count: 'Start OCR ({count})',
    btn_flatten_count: 'Create searchable copy ({count})',
    btn_revert_count: 'Revert OCR ({count})',
    no_actions_running: 'OCR is running in the background. Open View OCR status below to track progress.',
    no_actions_lookup_error: 'Refresh to retry checking shortcuts before starting OCR.',
    no_actions_select: 'Select at least one PDF to run OCR.',
    section_advanced: 'Advanced options',
    notice_no_pending: 'No pending permission requests.',
    notice_pending_cleared: 'Pending permission queue cleared.',
    btn_recover_flatten: 'Create searchable copy of {title}',
    btn_recover_start: 'Start OCR {title}',
    btn_recover_retry: 'Retry {title}',
    btn_recover_grant: 'Grant access to {title}',
    btn_recover_reauth: 'Re-authorize for {title}',
    notice_grant_in_drive: 'Select the PDF in Drive and click Start OCR to grant access.',
    notice_select_in_drive: 'Select the PDF in Drive to run this action.',
    status_pending_refresh: 'Status pending refresh',
    status_queued: 'Queued',
    status_queue_pos: 'position {pos}',
    status_processing: 'Processing',
    status_ocr_progress: 'OCR page {done} of {total} ({pct}%)',
    status_done_fallback: 'Done',
    meta_page_one: '{n} page',
    meta_page_other: '{n} pages',
    meta_rotated: 'rotated {deg}\u00b0',
    meta_split_one: '{n} page split',
    meta_split_other: '{n} pages split',
    meta_improved_one: '{n} page improved',
    meta_improved_other: '{n} pages improved',
    status_failed_prefix: 'Failed: {title}',
    status_expired: 'Expired',
    status_expired_detail: 'Status details are no longer available. Check your file in Drive or click Retry if it was not updated.',
    status_title: 'OCR status',
    btn_refresh: 'Refresh',
    status_empty_title: 'No OCR jobs yet.',
    status_empty_step1: '1. Select a scanned PDF in Google Drive.',
    status_empty_step2: '2. Click <b>Start OCR</b> in the side panel.',
    status_empty_step3: '3. Return here to track progress and open finished files.',
    section_active_jobs: 'Active jobs',
    active_jobs_refresh_hint: 'Status updates when you click Refresh.',
    section_bg_queue: 'Background queue',
    bg_status_active: 'Background processing active (runs every minute even if Drive is closed).',
    bg_status_paused_auth: 'Background queue paused: authorization expired. Re-authorize and try again.',
    bg_status_complete: 'Background batch complete.',
    bg_status_idle: 'Background queue idle.',
    bg_counts_summary: 'Queued: {queued} \u00b7 Running: {running} \u00b7 Done: {done} \u00b7 Failed: {failed}',
    btn_cancel_bg_queue: 'Cancel background queue',
    notice_bg_queue_cleared: 'Background queue cancelled.',
    section_recent_jobs: 'Recent jobs',
    btn_open_file: 'Open {title}',
    btn_clear_finished: 'Clear finished',
    settings_title: 'Language and settings',
    section_help_privacy: 'Help & privacy',
    btn_open_help: 'Help',
    btn_open_privacy: 'Privacy policy'
  },
  'pt-BR': {
    langNames: {
      por: 'Portugu\u00eas',
      eng: 'Ingl\u00eas',
      ara: '\u00c1rabe',
      heb: 'Hebraico'
    },
    errors: {
      already_searchable: {
        title: 'J\u00e1 pesquis\u00e1vel',
        detail: 'Todas as p\u00e1ginas j\u00e1 possuem texto. O arquivo original n\u00e3o foi alterado.'
      },
      not_pdf: {
        title: 'N\u00e3o \u00e9 um PDF',
        detail: 'Apenas arquivos PDF podem ser processados.'
      },
      no_parents: {
        title: 'Pasta n\u00e3o confirmada',
        detail: 'Mova este arquivo para uma pasta no Drive e tente novamente, ou use Iniciar OCR para substituir o arquivo no local.'
      },
      too_large: {
        title: 'Arquivo muito grande',
        detail: 'Este arquivo excede o limite de tamanho. Comprima ou divida o PDF e tente novamente.'
      },
      too_many_pages: {
        title: 'Muitas p\u00e1ginas',
        detail: 'Este PDF excede o limite de p\u00e1ginas. Divida o PDF e tente novamente.'
      },
      page_too_large: {
        title: 'P\u00e1gina muito grande',
        detail: 'Uma p\u00e1gina excede as dimens\u00f5es m\u00e1ximas permitidas. Redimensione ou divida o PDF e tente novamente.'
      },
      ocr_timeout: {
        title: 'Tempo limite do OCR esgotado',
        detail: 'O processamento demorou demais para concluir. Tente novamente ou divida um PDF grande em arquivos menores.'
      },
      invalid_pdf: {
        title: 'PDF inv\u00e1lido',
        detail: 'O arquivo est\u00e1 corrompido ou protegido por senha. Remova a prote\u00e7\u00e3o por senha e tente novamente.'
      },
      overlay_unavailable: {
        title: 'N\u00e3o foi poss\u00edvel atualizar no local',
        detail: 'N\u00e3o foi poss\u00edvel adicionar texto pesquis\u00e1vel diretamente a este PDF. O arquivo original n\u00e3o foi alterado. Use Criar c\u00f3pia pesquis\u00e1vel para gerar um PDF pesquis\u00e1vel separado.'
      },
      file_changed: {
        title: 'Arquivo alterado',
        detail: 'O arquivo foi editado enquanto o OCR estava em execu\u00e7\u00e3o, ent\u00e3o nada foi alterado.'
      },
      nothing_to_revert: {
        title: 'Nada para reverter',
        detail: 'Este arquivo n\u00e3o passou por OCR neste complemento.'
      },
      revision_unavailable: {
        title: 'Vers\u00e3o original indispon\u00edvel',
        detail: 'N\u00e3o foi poss\u00edvel preservar ou encontrar a vers\u00e3o original, ent\u00e3o nada foi alterado.'
      },
      replace_failed: {
        title: 'Falha ao substituir',
        detail: 'O Google Drive n\u00e3o aceitou o arquivo atualizado.'
      },
      drive_not_found: {
        title: 'Sem acesso ao arquivo',
        detail: 'O OCR para Drive n\u00e3o tem acesso a este arquivo. Conceda acesso e tente novamente.'
      },
      drive_forbidden: {
        title: 'Permiss\u00e3o negada',
        detail: 'Voc\u00ea n\u00e3o tem permiss\u00e3o para editar este arquivo no Google Drive.'
      },
      drive_auth: {
        title: 'Autoriza\u00e7\u00e3o expirada',
        detail: 'Sua autoriza\u00e7\u00e3o do Google Drive expirou. Reautorize o complemento e tente novamente.'
      },
      drive_unreachable: {
        title: 'Drive inacess\u00edvel',
        detail: 'O Google Drive n\u00e3o respondeu.'
      },
      drive_error: {
        title: 'Erro no Drive',
        detail: 'O Google Drive retornou um erro tempor\u00e1rio.'
      },
      created_elsewhere: {
        title: 'Criado em outra pasta',
        detail: 'O Google Drive salvou a c\u00f3pia em uma pasta diferente. Verifique o Meu Drive.',
        detail_with_link: 'O Google Drive salvou a c\u00f3pia em uma pasta diferente. Abra o arquivo diretamente abaixo.'
      },
      internal: {
        title: 'Erro interno',
        detail: 'Ocorreu um erro inesperado no servidor.'
      }
    },
    stages: {
      downloading: 'Baixando PDF',
      preparing: 'Preparando p\u00e1ginas',
      ocr: 'Executando OCR',
      uploading: 'Salvando resultado',
      reverting: 'Revertendo arquivo'
    },
    done: {
      replace: 'Conclu\u00eddo, arquivo substitu\u00eddo',
      flatten: 'Conclu\u00eddo, nova c\u00f3pia criada',
      revert: 'Conclu\u00eddo, original restaurado'
    },
    actionLabels: {
      replace: 'OCR',
      flatten: 'C\u00f3pia pesquis\u00e1vel',
      revert: 'Revers\u00e3o'
    },
    actionStarted: {
      replace: 'OCR iniciado',
      flatten: 'C\u00f3pia pesquis\u00e1vel iniciada',
      revert: 'Revers\u00e3o iniciada'
    },
    app_title: 'OCR para Drive',
    card_subtitle: 'Vers\u00e3o {version}',
    this_pdf: 'este PDF',
    file_fallback: 'Arquivo',
    active_conflict_notice: '{label} j\u00e1 est\u00e1 em execu\u00e7\u00e3o para {name}. Aguarde concluir antes de tentar novamente.',
    banner_auth_expired: 'Autoriza\u00e7\u00e3o expirada. Reabra o complemento ou atualize o Drive e tente novamente.',
    banner_refresh_http: 'N\u00e3o foi poss\u00edvel atualizar o status agora. Clique em Atualizar para tentar novamente.',
    banner_server_unreachable: 'N\u00e3o foi poss\u00edvel conectar ao servidor de OCR. Verifique sua conex\u00e3o e tente novamente.',
    banner_server_unavailable: 'O servidor de OCR est\u00e1 temporariamente indispon\u00edvel. Tente atualizar em instantes.',
    time_just_now: 'agora mesmo',
    time_min_ago: 'h\u00e1 {n} min',
    time_hour_ago_one: 'h\u00e1 {n} hora',
    time_hour_ago_other: 'h\u00e1 {n} horas',
    time_day_ago_one: 'h\u00e1 {n} dia',
    time_day_ago_other: 'h\u00e1 {n} dias',
    quota_rate_limited: 'Muitas solicita\u00e7\u00f5es. Tente novamente em breve.',
    quota_generic: 'Muitas solicita\u00e7\u00f5es. Tente novamente mais tarde.',
    error_fallback_title: 'Erro',
    error_fallback_detail: 'Ocorreu um erro ao processar este arquivo.',
    error_too_many_pages_detail: '{pages} p\u00e1ginas excedem o limite de {max_pages} p\u00e1ginas. Divida o PDF e tente novamente.',
    error_too_large_detail: '{size_mb} MB excedem o limite de {max_mb} MB. Comprima ou divida o PDF e tente novamente.',
    error_page_too_large_detail: 'A p\u00e1gina {page} excede as dimens\u00f5es m\u00e1ximas permitidas. Redimensione ou divida o PDF e tente novamente.',
    reauth_title: 'Reautoriza\u00e7\u00e3o necess\u00e1ria',
    reauth_p1: 'Sua autoriza\u00e7\u00e3o do Google Drive para o OCR para Drive expirou ou est\u00e1 sem as permiss\u00f5es necess\u00e1rias.',
    reauth_p2: 'Recarregue o Google Drive e reabra o OCR para Drive para renovar sua sess\u00e3o. Se o problema persistir, revogue e conceda novamente o acesso nas permiss\u00f5es de aplicativos de terceiros da sua Conta Google.',
    btn_manage_permissions: 'Gerenciar permiss\u00f5es do Google',
    btn_back_to_status: 'Voltar para o status do OCR',
    ocr_lang_title: 'Idiomas do OCR',
    ocr_lang_helper: 'Escolha um ou mais idiomas para reconhecer.',
    ocr_lang_reset_notice: 'Selecione pelo menos um idioma; redefinido para Portugu\u00eas e Ingl\u00eas.',
    ocr_lang_saved_notice: 'Idiomas do OCR salvos: {names}.',
    ui_lang_title: 'Idioma da interface',
    ui_lang_helper: 'Escolha o idioma usado nos menus, bot\u00f5es e mensagens.',
    ui_lang_saved_notice: 'Idioma da interface salvo: {name}.',
    trash_shortcut_title: 'Atalhos do Drive',
    trash_shortcut_label: 'Mover atalho para a lixeira ap\u00f3s o OCR',
    trash_shortcut_helper: 'Quando o OCR terminar em um PDF aberto por um atalho do Google Drive, move o atalho para a lixeira. O PDF de destino n\u00e3o \u00e9 exclu\u00eddo.',
    trash_shortcut_enabled_notice: 'Atalhos ser\u00e3o movidos para a lixeira ap\u00f3s o OCR.',
    trash_shortcut_disabled_notice: 'Atalhos ser\u00e3o mantidos ap\u00f3s o OCR.',
    btn_grant_next: 'Conceder acesso ao pr\u00f3ximo PDF ({count} restantes)',
    btn_cancel: 'Cancelar',
    home_intro: 'Selecione um PDF digitalizado no Drive e clique em Iniciar OCR. O arquivo \u00e9 endireitado se necess\u00e1rio, p\u00e1ginas duplas s\u00e3o divididas ao meio e o arquivo \u00e9 substitu\u00eddo por uma vers\u00e3o pesquis\u00e1vel. Voc\u00ea pode reverter depois.',
    section_recent_activity: 'Atividade recente',
    activity_active_one: '{n} tarefa ativa',
    activity_active_other: '{n} tarefas ativas',
    activity_recent_one: '{n} tarefa recente',
    activity_recent_other: '{n} tarefas recentes',
    activity_bg_queued_one: '{n} PDF na fila em segundo plano',
    activity_bg_queued_other: '{n} PDFs na fila em segundo plano',
    home_activity_summary: '{parts}. Abra Ver status do OCR abaixo para detalhes.',
    btn_view_status: 'Ver status do OCR',
    recovery_not_pdf: '{title} n\u00e3o \u00e9 um PDF e n\u00e3o p\u00f4de ser processado.',
    recovery_access_denied: 'O acesso a {title} ainda n\u00e3o foi concedido. Clique em Conceder acesso ao pr\u00f3ximo PDF para tentar novamente.',
    recovery_verify_failed: 'N\u00e3o foi poss\u00edvel verificar o acesso a {title}.',
    shortcut_target_needs_access: 'O acesso ao atalho de {title} foi concedido, mas o Google Drive tamb\u00e9m exige acesso separado ao PDF de destino. Clique em Conceder acesso ao pr\u00f3ximo PDF para continuar.',
    batchStartedOne: {
      replace: 'OCR iniciado para {n} PDF.',
      flatten: 'C\u00f3pia pesquis\u00e1vel iniciada para {n} PDF.',
      revert: 'Revers\u00e3o iniciada para {n} PDF.'
    },
    batchStartedOther: {
      replace: 'OCR iniciado para {n} PDFs.',
      flatten: 'C\u00f3pia pesquis\u00e1vel iniciada para {n} PDFs.',
      revert: 'Revers\u00e3o iniciada para {n} PDFs.'
    },
    batch_queued: '{n} na fila de permiss\u00e3o.',
    batch_bg_queued: '{n} na fila para processamento em segundo plano.',
    batch_skipped_one: '{n} ignorado.',
    batch_skipped_other: '{n} ignorados.',
    batch_failed_detail: '{n} com falha ({error}).',
    batch_failed: '{n} com falha.',
    batch_select_pdf_first: 'Selecione um PDF primeiro.',
    batch_fail_prefix_one: '{n} PDF n\u00e3o p\u00f4de ser iniciado',
    batch_fail_prefix_other: '{n} PDFs n\u00e3o puderam ser iniciados',
    err_server_not_configured: 'O servidor de OCR n\u00e3o est\u00e1 configurado. Verifique a URL do servidor do complemento e tente novamente.',
    err_stale_language: 'O idioma de OCR selecionado n\u00e3o est\u00e1 mais dispon\u00edvel no servidor. Revise os idiomas de OCR atualizados e tente novamente.',
    err_bad_request: 'A solicita\u00e7\u00e3o foi rejeitada pelo servidor de OCR. Verifique sua sele\u00e7\u00e3o e tente novamente.',
    err_auth: 'Autoriza\u00e7\u00e3o expirada ou ausente. Reautorize o OCR para Drive e tente novamente.',
    err_queue_full: 'A fila do servidor est\u00e1 cheia. Tente novamente em um minuto.',
    err_server_http: 'O servidor de OCR n\u00e3o p\u00f4de processar esta solicita\u00e7\u00e3o. Tente novamente em instantes.',
    row_not_pdf: 'N\u00e3o \u00e9 um PDF (ignorado)',
    row_shortcut_lookup_error: 'Erro tempor\u00e1rio no Drive (atualize para tentar novamente)',
    row_revert_in_progress: 'Revers\u00e3o em andamento',
    row_ocr_in_progress: 'OCR em andamento',
    row_bg_queued: 'Na fila em segundo plano',
    row_needs_permission: 'Precisa de permiss\u00e3o',
    row_revertible: 'OCR conclu\u00eddo, pode ser revertido',
    row_ready: 'Pronto',
    row_ocr_done: 'OCR conclu\u00eddo',
    row_flatten_in_progress: '{base} - C\u00f3pia pesquis\u00e1vel em andamento',
    rowLastFailed: {
      replace: '\u00daltimo OCR falhou: {title}',
      flatten: '\u00daltima c\u00f3pia pesquis\u00e1vel falhou: {title}',
      revert: '\u00daltima revers\u00e3o falhou: {title}'
    },
    btn_refresh_status: 'Atualizar status',
    section_selected_files: 'Arquivos selecionados ({count})',
    selection_rows_capped: 'Mostrando os primeiros {shown} de {total} arquivos selecionados. Todos os {total} ser\u00e3o processados.',
    summary_ready_one: '{n} PDF pronto',
    summary_ready_other: '{n} PDFs prontos',
    summary_needs_flatten_one: '{n} precisa de c\u00f3pia pesquis\u00e1vel',
    summary_needs_flatten_other: '{n} precisam de c\u00f3pia pesquis\u00e1vel',
    summary_need_access_one: '{n} precisa de acesso',
    summary_need_access_other: '{n} precisam de acesso',
    summary_revertible_one: '{n} revers\u00edvel',
    summary_revertible_other: '{n} revers\u00edveis',
    summary_started_one: '{n} iniciado',
    summary_started_other: '{n} iniciados',
    summary_bg_queued_one: '{n} na fila em segundo plano',
    summary_bg_queued_other: '{n} na fila em segundo plano',
    summary_skipped_one: '{n} ignorado',
    summary_skipped_other: '{n} ignorados',
    summary_lookup_error_one: '{n} erro tempor\u00e1rio no Drive',
    summary_lookup_error_other: '{n} erros tempor\u00e1rios no Drive',
    summary_none: 'Nenhum arquivo selecionado.',
    banner_shortcut_lookup_error_one: 'N\u00e3o foi poss\u00edvel verificar {n} atalho do Drive devido a um erro tempor\u00e1rio no Drive. Atualize para tentar novamente.',
    banner_shortcut_lookup_error_other: 'N\u00e3o foi poss\u00edvel verificar {n} atalhos do Drive devido a um erro tempor\u00e1rio no Drive. Atualize para tentar novamente.',
    replace_notice_one: 'Iniciar OCR substitui o PDF no local. A vers\u00e3o original \u00e9 mantida no armazenamento do Google Drive e pode ser revertida.',
    replace_notice_other: 'Iniciar OCR substitui cada PDF no local. A vers\u00e3o original \u00e9 mantida no armazenamento do Google Drive e pode ser revertida.',
    flatten_helper: 'Cria uma c\u00f3pia pesquis\u00e1vel separada sem alterar o arquivo original. \u00datil quando o PDF j\u00e1 tem texto ou n\u00e3o p\u00f4de ser atualizado no local.',
    btn_start_ocr_count: 'Iniciar OCR ({count})',
    btn_flatten_count: 'Criar c\u00f3pia pesquis\u00e1vel ({count})',
    btn_revert_count: 'Reverter OCR ({count})',
    no_actions_running: 'O OCR est\u00e1 em execu\u00e7\u00e3o em segundo plano. Abra Ver status do OCR abaixo para acompanhar o progresso.',
    no_actions_lookup_error: 'Atualize para tentar verificar os atalhos novamente antes de iniciar o OCR.',
    no_actions_select: 'Selecione pelo menos um PDF para executar o OCR.',
    section_advanced: 'Op\u00e7\u00f5es avan\u00e7adas',
    notice_no_pending: 'Nenhuma solicita\u00e7\u00e3o de permiss\u00e3o pendente.',
    notice_pending_cleared: 'Fila de permiss\u00f5es pendentes limpa.',
    btn_recover_flatten: 'Criar c\u00f3pia pesquis\u00e1vel de {title}',
    btn_recover_start: 'Iniciar OCR {title}',
    btn_recover_retry: 'Tentar novamente {title}',
    btn_recover_grant: 'Conceder acesso a {title}',
    btn_recover_reauth: 'Reautorizar {title}',
    notice_grant_in_drive: 'Selecione o PDF no Drive e clique em Iniciar OCR para conceder acesso.',
    notice_select_in_drive: 'Selecione o PDF no Drive para executar esta a\u00e7\u00e3o.',
    status_pending_refresh: 'Status aguardando atualiza\u00e7\u00e3o',
    status_queued: 'Na fila',
    status_queue_pos: 'posi\u00e7\u00e3o {pos}',
    status_processing: 'Processando',
    status_ocr_progress: 'OCR p\u00e1gina {done} de {total} ({pct}%)',
    status_done_fallback: 'Conclu\u00eddo',
    meta_page_one: '{n} p\u00e1gina',
    meta_page_other: '{n} p\u00e1ginas',
    meta_rotated: 'girado {deg}\u00b0',
    meta_split_one: '{n} p\u00e1gina dividida',
    meta_split_other: '{n} p\u00e1ginas divididas',
    meta_improved_one: '{n} p\u00e1gina melhorada',
    meta_improved_other: '{n} p\u00e1ginas melhoradas',
    status_failed_prefix: 'Falhou: {title}',
    status_expired: 'Expirado',
    status_expired_detail: 'Os detalhes do status n\u00e3o est\u00e3o mais dispon\u00edveis. Verifique o arquivo no Drive ou clique em Tentar novamente se ele n\u00e3o foi atualizado.',
    status_title: 'Status do OCR',
    btn_refresh: 'Atualizar',
    status_empty_title: 'Nenhuma tarefa de OCR ainda.',
    status_empty_step1: '1. Selecione um PDF digitalizado no Google Drive.',
    status_empty_step2: '2. Clique em <b>Iniciar OCR</b> no painel lateral.',
    status_empty_step3: '3. Volte aqui para acompanhar o progresso e abrir os arquivos conclu\u00eddos.',
    section_active_jobs: 'Tarefas ativas',
    active_jobs_refresh_hint: 'O status \u00e9 atualizado quando voc\u00ea clica em Atualizar.',
    section_bg_queue: 'Fila em segundo plano',
    bg_status_active: 'Processamento em segundo plano ativo (executa a cada minuto mesmo com o Drive fechado).',
    bg_status_paused_auth: 'Fila em segundo plano pausada: autoriza\u00e7\u00e3o expirada. Reautorize e tente novamente.',
    bg_status_complete: 'Lote em segundo plano conclu\u00eddo.',
    bg_status_idle: 'Fila em segundo plano inativa.',
    bg_counts_summary: 'Na fila: {queued} \u00b7 Em andamento: {running} \u00b7 Conclu\u00eddos: {done} \u00b7 Com falha: {failed}',
    btn_cancel_bg_queue: 'Cancelar fila em segundo plano',
    notice_bg_queue_cleared: 'Fila em segundo plano cancelada.',
    section_recent_jobs: 'Tarefas recentes',
    btn_open_file: 'Abrir {title}',
    btn_clear_finished: 'Limpar conclu\u00eddas',
    settings_title: 'Idioma e configura\u00e7\u00f5es',
    section_help_privacy: 'Ajuda e privacidade',
    btn_open_help: 'Ajuda',
    btn_open_privacy: 'Pol\u00edtica de privacidade'
  }
};

var uiLangCache_ = null;

function resetUiLangCache_() {
  uiLangCache_ = null;
}

function resetStorageCaches_() {
  uiLangCache_ = null;
  jobsCache_ = null;
  userLangCache_ = null;
  trashShortcutCache_ = null;
  pendingCache_ = null;
  pendingLoaded_ = false;
  pendingChunkCount_ = 0;
  bgQueueCache_ = null;
  bgQueueLoaded_ = false;
  bgQueueChunkCount_ = 0;
  bgStateCache_ = null;
  bgStateLoaded_ = false;
  serverHealthCache_ = null;
}

function normalizeUiLang_(lang) {
  if (typeof lang !== 'string') return DEFAULT_UI_LANG;
  var tag = lang.trim().replace(/_/g, '-').toLowerCase();
  return (tag === 'pt' || tag === 'pt-br') ? 'pt-BR' : DEFAULT_UI_LANG;
}

function getUiLang_() {
  if (uiLangCache_ !== null) return uiLangCache_;
  var saved = PropertiesService.getUserProperties().getProperty(PROP_UI_LANG);
  uiLangCache_ = normalizeUiLang_(saved);
  return uiLangCache_;
}

function setUiLang_(lang) {
  var normalized = normalizeUiLang_(lang);
  PropertiesService.getUserProperties().setProperty(PROP_UI_LANG, normalized);
  uiLangCache_ = normalized;
  return normalized;
}

function msg_(lang) {
  return I18N[normalizeUiLang_(lang || getUiLang_())] || I18N[DEFAULT_UI_LANG];
}

function interpolate_(template, params) {
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, function (match, name) {
    return Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match;
  });
}

function t_(key, params, lang) {
  var cat = msg_(lang);
  var template = Object.prototype.hasOwnProperty.call(cat, key) ? cat[key] : I18N[DEFAULT_UI_LANG][key];
  if (typeof template !== 'string') return String(key || '');
  return interpolate_(template, params);
}

function tAction_(mapKey, action, params, lang) {
  var cat = msg_(lang);
  var map = (cat && cat[mapKey]) || I18N[DEFAULT_UI_LANG][mapKey] || {};
  var template = (action && Object.prototype.hasOwnProperty.call(map, action)) ? map[action] : map.replace;
  if (typeof template !== 'string') {
    var fallbackMap = I18N[DEFAULT_UI_LANG][mapKey] || {};
    template = (action && Object.prototype.hasOwnProperty.call(fallbackMap, action)) ? fallbackMap[action] : (fallbackMap.replace || '');
  }
  return interpolate_(template, params);
}

function plural_(count, oneKey, otherKey, params, lang) {
  var merged = { n: count };
  if (params) {
    Object.keys(params).forEach(function (k) { merged[k] = params[k]; });
  }
  return t_(count === 1 ? oneKey : otherKey, merged, lang);
}

function formatNumber_(value, lang) {
  if (typeof value !== 'number' || !isFinite(value)) return String(value);
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.NumberFormat === 'function') {
      return new Intl.NumberFormat(normalizeUiLang_(lang || getUiLang_())).format(value);
    }
  } catch (e) {
    // Fall back to String(value) if Intl.NumberFormat is unavailable.
  }
  return String(value);
}

function getLangName_(code, lang) {
  var names = msg_(lang).langNames || {};
  return names[code] || code;
}

function getActionLabel_(action, lang) {
  var labels = msg_(lang).actionLabels || {};
  return labels[action] || labels.replace || 'OCR';
}

function isTerminalStatus_(status) {
  return status === 'done' || status === 'error' || status === 'expired';
}

function isFlattenRecoverableError_(code) {
  return code === 'already_searchable' || code === 'overlay_unavailable';
}

var jobsCache_ = null;

function cloneJobs_(jobs) {
  return (jobs || []).map(function (j) {
    if (!j || typeof j !== 'object') return j;
    var copy = {};
    Object.keys(j).forEach(function (k) { copy[k] = j[k]; });
    return copy;
  });
}

function loadJobs_() {
  if (jobsCache_ !== null) return cloneJobs_(jobsCache_);
  var parsed = JSON.parse(PropertiesService.getUserProperties().getProperty(PROP_JOBS) || '[]');
  jobsCache_ = cloneJobs_(parsed);
  return cloneJobs_(jobsCache_);
}

function saveJobs_(jobs) {
  var snapshot = (jobs || []).slice(-MAX_JOBS);
  PropertiesService.getUserProperties().setProperty(PROP_JOBS, JSON.stringify(snapshot));
  jobsCache_ = cloneJobs_(snapshot);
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
  var label = getActionLabel_(conflictAction);
  var fallbackName = t_('this_pdf');
  var name = String(title || fallbackName).replace(/[\s\u0000-\u001f]+/g, ' ').trim() || fallbackName;
  return t_('active_conflict_notice', { label: label, name: name });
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

function buildDriveShortcutReq_(fileId, token) {
  return {
    url: 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(fileId) +
      '?fields=id,name,mimeType,shortcutDetails&supportsAllDrives=true',
    method: 'get',
    headers: { Authorization: 'Bearer ' + token },
    muteHttpExceptions: true
  };
}

function buildDriveTargetReq_(targetId, token) {
  return {
    url: 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(targetId) +
      '?fields=id,name,mimeType,md5Checksum,appProperties&supportsAllDrives=true',
    method: 'get',
    headers: { Authorization: 'Bearer ' + token },
    muteHttpExceptions: true
  };
}

function buildDriveOurResultReq_(fileId, token) {
  return {
    url: 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(fileId) +
      '?fields=md5Checksum,appProperties&supportsAllDrives=true',
    method: 'get',
    headers: { Authorization: 'Bearer ' + token },
    muteHttpExceptions: true
  };
}

function buildDriveRecoveryReq_(fileId, token) {
  return {
    url: 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(fileId) +
      '?fields=id,name,mimeType,md5Checksum,appProperties,shortcutDetails&supportsAllDrives=true',
    method: 'get',
    headers: { Authorization: 'Bearer ' + token },
    muteHttpExceptions: true
  };
}

function buildJobsStatusReq_(activeIds, token) {
  return {
    url: OCR_URL + '/jobs/status',
    method: 'post',
    contentType: 'application/json',
    muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + token },
    payload: JSON.stringify({ jobIds: activeIds })
  };
}

function buildHealthReq_() {
  return {
    url: OCR_URL + '/health',
    method: 'get',
    muteHttpExceptions: true
  };
}

function parseOurResultResponse_(res) {
  try {
    if (res && res.getResponseCode() === 200) {
      return isOurResultMeta_(JSON.parse(res.getContentText()));
    }
  } catch (err) { /* ignore malformed metadata */ }
  return false;
}

/**
 * Executes labeled Drive v3 and OCR server requests in one UrlFetchApp.fetchAll() wave.
 * On transport exceptions in a mixed-host batch, falls back to host-separated fetchAll() calls
 * so an unreachable OCR server never breaks Drive v3 metadata lookups.
 */
function executeRequestBatch_(entries, opts) {
  var results = {};
  if (!entries || !entries.length) return results;
  var forceFetchAll = !!(opts && opts.forceFetchAll);

  function normalizeReq_(req) {
    var out = {};
    Object.keys(req || {}).forEach(function (k) { out[k] = req[k]; });
    out.muteHttpExceptions = true;
    return out;
  }

  function runSingleFetch_(entry) {
    var req = normalizeReq_(entry.request);
    var params = { muteHttpExceptions: true };
    if (req.method) params.method = req.method;
    if (req.contentType) params.contentType = req.contentType;
    if (req.headers) params.headers = req.headers;
    if (req.payload !== undefined) params.payload = req.payload;
    try {
      results[entry.key] = { response: UrlFetchApp.fetch(req.url, params), error: null };
    } catch (err) {
      results[entry.key] = { response: null, error: err };
    }
  }

  function fetchAllChunked_(reqs) {
    if (!reqs || !reqs.length) return [];
    if (reqs.length <= FETCH_ALL_CHUNK_SIZE) {
      return UrlFetchApp.fetchAll(reqs) || [];
    }
    var out = [];
    for (var start = 0; start < reqs.length; start += FETCH_ALL_CHUNK_SIZE) {
      var part = UrlFetchApp.fetchAll(reqs.slice(start, start + FETCH_ALL_CHUNK_SIZE)) || [];
      for (var p = 0; p < part.length; p++) out.push(part[p]);
    }
    return out;
  }

  function runGroupFetchAll_(group) {
    var reqs = group.map(function (entry) { return normalizeReq_(entry.request); });
    try {
      var responses = fetchAllChunked_(reqs);
      for (var i = 0; i < group.length; i++) {
        results[group[i].key] = { response: responses[i] || null, error: null };
      }
      return true;
    } catch (err) {
      for (var j = 0; j < group.length; j++) {
        results[group[j].key] = { response: null, error: err };
      }
      return false;
    }
  }

  if (entries.length === 1 && entries[0].host === 'ocr' && !forceFetchAll) {
    runSingleFetch_(entries[0]);
    return results;
  }

  var reqs = entries.map(function (entry) { return normalizeReq_(entry.request); });
  try {
    var responses = fetchAllChunked_(reqs);
    for (var i = 0; i < entries.length; i++) {
      results[entries[i].key] = { response: responses[i] || null, error: null };
    }
    return results;
  } catch (err) {
    var hostOrder = [];
    var byHost = {};
    for (var h = 0; h < entries.length; h++) {
      var host = entries[h].host || 'default';
      if (!byHost[host]) {
        byHost[host] = [];
        hostOrder.push(host);
      }
      byHost[host].push(entries[h]);
    }
    if (hostOrder.length <= 1) {
      for (var k = 0; k < entries.length; k++) {
        results[entries[k].key] = { response: null, error: err };
      }
      return results;
    }
    for (var g = 0; g < hostOrder.length; g++) {
      runGroupFetchAll_(byHost[hostOrder[g]]);
    }
    return results;
  }
}

function hasAnyPendingJob_(jobs) {
  var now = Date.now();
  for (var i = 0; i < (jobs || []).length; i++) {
    var j = jobs[i];
    if (j && j.jobId && !isTerminalStatus_(j.status) && (!j.startedAt || now - j.startedAt <= JOB_TTL_MS)) {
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

function mergeSyncSnapshotWithNewJobs_(syncSnapshot, newJobs, currentJobs) {
  if (!syncSnapshot || !Array.isArray(syncSnapshot.jobs) || !syncSnapshot.liveStates) return null;
  var liveStates = {};
  Object.keys(syncSnapshot.liveStates).forEach(function (id) {
    liveStates[id] = syncSnapshot.liveStates[id];
  });
  (newJobs || []).forEach(function (j) {
    if (j && j.jobId) {
      liveStates[j.jobId] = { status: 'queued', action: j.action };
    }
  });
  return {
    jobs: Array.isArray(currentJobs) ? currentJobs : syncSnapshot.jobs,
    liveStates: liveStates,
    banner: syncSnapshot.banner || null,
    unreachable: !!syncSnapshot.unreachable,
    authFailed: Boolean(syncSnapshot.authFailed),
    dirty: false
  };
}

function prepareSyncActiveJobs_(jobs, opts) {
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
  return {
    jobs: jobs,
    activeIds: activeIds,
    liveStates: liveStates,
    dirty: dirty
  };
}

function applySyncActiveJobsResponse_(prep, statusResult, token) {
  var jobs = prep.jobs;
  var activeIds = prep.activeIds;
  var liveStates = prep.liveStates;
  var dirty = prep.dirty;
  var banner = null;
  var unreachable = false;
  var authFailed = false;

  if (activeIds.length > 0) {
    if (!statusResult || statusResult.error || !statusResult.response) {
      banner = t_('banner_server_unreachable');
      unreachable = true;
    } else {
      try {
        var res = statusResult.response;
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
          var authToken = token || ScriptApp.getOAuthToken();
          var activeSet = {};
          var fallbackEntries = [];
          activeIds.forEach(function (id) {
            activeSet[id] = true;
            fallbackEntries.push({
              key: 'job:' + id,
              host: 'ocr',
              request: {
                url: OCR_URL + '/jobs/' + encodeURIComponent(id),
                method: 'get',
                headers: { Authorization: 'Bearer ' + authToken },
                muteHttpExceptions: true
              }
            });
          });
          var fallbackResults = executeRequestBatch_(fallbackEntries, { forceFetchAll: true });
          jobs.forEach(function (j) {
            if (!j || isTerminalStatus_(j.status) || !activeSet[j.jobId]) return;
            var entryRes = fallbackResults['job:' + j.jobId];
            if (!entryRes || entryRes.error || !entryRes.response) {
              banner = t_('banner_server_unreachable');
              unreachable = true;
              return;
            }
            try {
              var sres = entryRes.response;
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
                banner = t_('banner_auth_expired');
                unreachable = true;
                authFailed = true;
              } else {
                banner = t_('banner_refresh_http');
                unreachable = true;
              }
            } catch (err) {
              banner = t_('banner_server_unreachable');
              unreachable = true;
            }
          });
        } else if (code === 401) {
          banner = t_('banner_auth_expired');
          unreachable = true;
          authFailed = true;
        } else if (code === 503) {
          banner = t_('banner_server_unavailable');
          unreachable = true;
        } else {
          banner = t_('banner_refresh_http');
          unreachable = true;
        }
      } catch (err) {
        banner = t_('banner_server_unreachable');
        unreachable = true;
      }
    }
  }

  if (dirty) saveJobs_(jobs);
  reconcileBgStateFromJobs_(jobs);
  return {
    jobs: jobs,
    liveStates: liveStates,
    banner: banner,
    unreachable: unreachable,
    authFailed: authFailed,
    dirty: dirty
  };
}

function syncActiveJobs_(jobs, opts) {
  var prep = prepareSyncActiveJobs_(jobs, opts);
  var statusResult = null;
  var token = null;
  if (prep.activeIds.length > 0) {
    token = ScriptApp.getOAuthToken();
    var batchRes = executeRequestBatch_([{
      key: 'status',
      host: 'ocr',
      request: buildJobsStatusReq_(prep.activeIds, token)
    }]);
    statusResult = batchRes.status;
  }
  return applySyncActiveJobsResponse_(prep, statusResult, token);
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
  if (diffS < 60) return t_('time_just_now');
  var mins = Math.floor(diffS / 60);
  if (mins < 60) return t_('time_min_ago', { n: mins });
  var hours = Math.floor(mins / 60);
  if (hours < 24) return plural_(hours, 'time_hour_ago_one', 'time_hour_ago_other');
  var days = Math.floor(hours / 24);
  return plural_(days, 'time_day_ago_one', 'time_day_ago_other');
}

function parseJsonSafe_(text) {
  try { return JSON.parse(text || '{}'); } catch (e) { return {}; }
}

function formatQuotaError_(body) {
  var errCode = (body && (body.error_code || body.error)) || '';
  if (errCode === 'rate_limited') {
    return t_('quota_rate_limited');
  }
  return t_('quota_generic');
}

function formatJobError_(code, details, hasResultId) {
  var d = details || {};
  var errors = msg_().errors || {};
  var entry = errors[code];
  var title = entry ? entry.title : String(code || t_('error_fallback_title'));
  var detail = (hasResultId && entry && entry.detail_with_link)
    ? entry.detail_with_link
    : (entry ? entry.detail : t_('error_fallback_detail'));
  if (code === 'too_many_pages' && d.pages !== undefined && d.max_pages !== undefined) {
    detail = t_('error_too_many_pages_detail', {
      pages: formatNumber_(d.pages),
      max_pages: formatNumber_(d.max_pages),
    });
  } else if (code === 'too_large' && d.size_mb !== undefined && d.max_mb !== undefined) {
    detail = t_('error_too_large_detail', {
      size_mb: formatNumber_(d.size_mb),
      max_mb: formatNumber_(d.max_mb),
    });
  } else if (code === 'page_too_large' && d.page !== undefined && d.page !== null) {
    detail = t_('error_page_too_large_detail', {
      page: formatNumber_(d.page),
    });
  }
  return { title: title, detail: detail };
}

function buildReauthCard_() {
  return CardService.newCardBuilder()
    .setHeader(CardService.newCardHeader().setTitle(t_('reauth_title')).setSubtitle(t_('card_subtitle', { version: OCR_VERSION })))
    .addSection(CardService.newCardSection()
      .addWidget(CardService.newTextParagraph().setText(t_('reauth_p1')))
      .addWidget(CardService.newTextParagraph().setText(t_('reauth_p2')))
      .addWidget(CardService.newTextButton().setText(t_('btn_manage_permissions'))
        .setTextButtonStyle(CardService.TextButtonStyle.FILLED)
        .setOpenLink(CardService.newOpenLink().setUrl(GOOGLE_PERMISSIONS_URL)))
      .addWidget(CardService.newTextButton().setText(t_('btn_back_to_status'))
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

var serverHealthCache_ = null;

function cloneServerHealth_(health) {
  return {
    languages: health.languages.slice()
  };
}

function readCachedServerHealth_() {
  if (serverHealthCache_ !== null) return cloneServerHealth_(serverHealthCache_);
  var cache = CacheService.getScriptCache();
  try {
    var cached = cache.get(HEALTH_CACHE_KEY);
    if (cached) {
      var parsed = JSON.parse(cached);
      if (parsed && Array.isArray(parsed.languages) && parsed.languages.length) {
        serverHealthCache_ = cloneServerHealth_(parsed);
        return cloneServerHealth_(serverHealthCache_);
      }
    }
  } catch (err) { /* ignore corrupt cache */ }
  return null;
}

function parseServerHealthResponse_(res) {
  var result = {
    languages: FALLBACK_LANGS.slice()
  };
  if (!res) return result;
  try {
    if (res.getResponseCode() === 200) {
      var body = JSON.parse(res.getContentText());
      if (Array.isArray(body.languages) && body.languages.length) {
        var cleaned = orderLangs_(body.languages.filter(function (c) { return typeof c === 'string' && c && c !== 'osd'; }));
        if (cleaned.length) {
          result.languages = cleaned;
          try { CacheService.getScriptCache().put(HEALTH_CACHE_KEY, JSON.stringify(result), LANG_CACHE_TTL_S); } catch (err) { /* ignore */ }
        }
      }
    }
  } catch (err) { /* fall back to default server settings */ }
  serverHealthCache_ = cloneServerHealth_(result);
  return cloneServerHealth_(serverHealthCache_);
}

/** Fetches and caches server languages from GET /health. */
function getServerHealth_() {
  var cached = readCachedServerHealth_();
  if (cached) return cached;
  try {
    var res = UrlFetchApp.fetch(OCR_URL + '/health', { muteHttpExceptions: true });
    return parseServerHealthResponse_(res);
  } catch (err) {
    return parseServerHealthResponse_(null);
  }
}

/** Returns installed server language codes, cached in ScriptCache with a 4-language fallback. */
function getAvailableLangs_() {
  return getServerHealth_().languages;
}

var userLangCache_ = null;
var trashShortcutCache_ = null;

function getTrashShortcut_() {
  if (trashShortcutCache_ !== null) return trashShortcutCache_;
  var saved = PropertiesService.getUserProperties().getProperty(PROP_TRASH_SHORTCUT);
  trashShortcutCache_ = (saved === 'true' || saved === '1');
  return trashShortcutCache_;
}

function setTrashShortcut_(enabled) {
  var value = !!enabled;
  PropertiesService.getUserProperties().setProperty(PROP_TRASH_SHORTCUT, value ? 'true' : 'false');
  trashShortcutCache_ = value;
  return value;
}

function extractTrashShortcutSelection_(e) {
  if (!e) return false;
  var common = e.commonEventObject && e.commonEventObject.formInputs && e.commonEventObject.formInputs.trash_shortcut;
  if (common && common.stringInputs && Array.isArray(common.stringInputs.value)) {
    return common.stringInputs.value.indexOf('true') !== -1;
  }
  if (e.formInputs && Array.isArray(e.formInputs.trash_shortcut)) {
    return e.formInputs.trash_shortcut.indexOf('true') !== -1;
  }
  if (e.formInputs && typeof e.formInputs.trash_shortcut === 'string') {
    return e.formInputs.trash_shortcut === 'true';
  }
  return false;
}

function getUserLang_() {
  if (userLangCache_ !== null) return userLangCache_;
  var saved = PropertiesService.getUserProperties().getProperty(PROP_LANG);
  userLangCache_ = saved || DEFAULT_LANG;
  return userLangCache_;
}

function setUserLang_(lang) {
  var value = (typeof lang === 'string' && lang) ? lang : DEFAULT_LANG;
  PropertiesService.getUserProperties().setProperty(PROP_LANG, value);
  userLangCache_ = value;
  return value;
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

function extractUiLangSelection_(e) {
  if (!e) return null;
  var common = e.commonEventObject && e.commonEventObject.formInputs && e.commonEventObject.formInputs.ui_lang;
  if (common && common.stringInputs && Array.isArray(common.stringInputs.value) && common.stringInputs.value.length) {
    return common.stringInputs.value[0];
  }
  if (e.formInputs && Array.isArray(e.formInputs.ui_lang) && e.formInputs.ui_lang.length) {
    return e.formInputs.ui_lang[0];
  }
  if (e.formInputs && typeof e.formInputs.ui_lang === 'string') {
    return e.formInputs.ui_lang;
  }
  return null;
}

function buildLangInput_(availableLangs) {
  var available = (Array.isArray(availableLangs) && availableLangs.length) ? availableLangs : getAvailableLangs_();
  var selected = getSelectedLangs_(available);
  var input = CardService.newSelectionInput()
    .setType(CardService.SelectionInputType.CHECK_BOX)
    .setTitle(t_('ocr_lang_title'))
    .setFieldName('ocr_lang')
    .setOnChangeAction(CardService.newAction().setFunctionName('onOcrLangChange'));
  available.forEach(function (code) {
    input.addItem(getLangName_(code), code, selected.indexOf(code) !== -1);
  });
  return input;
}

function buildLangSection_(availableLangs) {
  return CardService.newCardSection()
    .addWidget(buildLangInput_(availableLangs))
    .addWidget(CardService.newTextParagraph().setText(t_('ocr_lang_helper')));
}

function buildUiLangInput_() {
  var current = getUiLang_();
  var input = CardService.newSelectionInput()
    .setType(CardService.SelectionInputType.DROPDOWN)
    .setTitle(t_('ui_lang_title'))
    .setFieldName('ui_lang')
    .setOnChangeAction(CardService.newAction().setFunctionName('onUiLangChange'));
  SUPPORTED_UI_LANGS.forEach(function (code) {
    input.addItem(UI_LANG_LABELS[code] || code, code, current === code);
  });
  return input;
}

function buildUiLangSection_() {
  return CardService.newCardSection()
    .addWidget(buildUiLangInput_())
    .addWidget(CardService.newTextParagraph().setText(t_('ui_lang_helper')));
}

function buildTrashShortcutInput_() {
  return CardService.newSelectionInput()
    .setType(CardService.SelectionInputType.CHECK_BOX)
    .setTitle(t_('trash_shortcut_title'))
    .setFieldName('trash_shortcut')
    .setOnChangeAction(CardService.newAction().setFunctionName('onTrashShortcutChange'))
    .addItem(t_('trash_shortcut_label'), 'true', getTrashShortcut_());
}

function buildTrashShortcutSection_() {
  return CardService.newCardSection()
    .addWidget(buildTrashShortcutInput_())
    .addWidget(CardService.newTextParagraph().setText(t_('trash_shortcut_helper')));
}

function buildHomepageCard_(notices, remainingQueue) {
  notices = notices || [];
  remainingQueue = remainingQueue || [];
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

  var card = CardService.newCardBuilder()
    .setHeader(CardService.newCardHeader().setTitle(t_('app_title')).setSubtitle(t_('card_subtitle', { version: OCR_VERSION })));
  if (notices.length || remainingQueue.length) {
    var noticeSection = CardService.newCardSection();
    notices.forEach(function (m) {
      noticeSection.addWidget(CardService.newTextParagraph().setText('<b>' + escapeHtml_(m) + '</b>'));
    });
    if (remainingQueue.length > 0) {
      noticeSection.addWidget(CardService.newTextButton()
        .setText(t_('btn_grant_next', { count: remainingQueue.length }))
        .setTextButtonStyle(CardService.TextButtonStyle.FILLED)
        .setOnClickAction(CardService.newAction().setFunctionName('onOcrContinue')));
      noticeSection.addWidget(CardService.newTextButton()
        .setText(t_('btn_cancel'))
        .setTextButtonStyle(CardService.TextButtonStyle.TEXT)
        .setOnClickAction(CardService.newAction().setFunctionName('onOcrCancelQueue')));
    }
    card.addSection(noticeSection);
  }
  card
    .addSection(CardService.newCardSection()
      .addWidget(CardService.newTextParagraph().setText(t_('home_intro'))));

  var bgQueue = loadBgQueue_();
  var bgQueuedCount = bgQueue.length;
  if (activeCount > 0 || recentCount > 0 || bgQueuedCount > 0) {
    var activityParts = [];
    if (bgQueuedCount) activityParts.push(plural_(bgQueuedCount, 'activity_bg_queued_one', 'activity_bg_queued_other'));
    if (activeCount) activityParts.push(plural_(activeCount, 'activity_active_one', 'activity_active_other'));
    if (recentCount) activityParts.push(plural_(recentCount, 'activity_recent_one', 'activity_recent_other'));
    card.addSection(CardService.newCardSection()
      .setHeader(t_('section_recent_activity'))
      .addWidget(CardService.newTextParagraph().setText(
        t_('home_activity_summary', { parts: activityParts.join(', ') })
      )));
  }

  card.addSection(buildLangSection_());
  card.addSection(buildUiLangSection_());
  card.setFixedFooter(CardService.newFixedFooter()
    .setPrimaryButton(CardService.newTextButton()
      .setText(t_('btn_view_status'))
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrStatus'))));

  return card.build();
}

function onHomepage() {
  var rec = reconcilePendingQueue_([], { recoveryOnly: true });
  if (rec.authFailed) return [buildReauthCard_()];
  return [buildHomepageCard_(rec.startedMessages, rec.remainingQueue)];
}

function getDocsBaseUrl_() {
  var configured = (typeof OCR_DOCS_URL === 'string') ? OCR_DOCS_URL.trim() : '';
  if (!configured || !/^https?:\/\//i.test(configured)) {
    configured = DEFAULT_DOCS_URL;
  }
  return configured.replace(/\/+$/, '');
}

function buildDocsUrl_(page, lang) {
  var cleanPage = String(page || 'index.html').replace(/^\/+/, '');
  var url = getDocsBaseUrl_() + '/' + cleanPage;
  var activeLang = normalizeUiLang_(lang || getUiLang_());
  if (activeLang === 'pt-BR') {
    url += '?lang=pt-BR';
  }
  return url;
}

function buildSettingsCard_() {
  return CardService.newCardBuilder()
    .setHeader(CardService.newCardHeader()
      .setTitle(t_('settings_title'))
      .setSubtitle(t_('card_subtitle', { version: OCR_VERSION })))
    .addSection(buildUiLangSection_())
    .addSection(buildLangSection_())
    .addSection(buildTrashShortcutSection_())
    .addSection(CardService.newCardSection()
      .setHeader(t_('section_help_privacy'))
      .addWidget(CardService.newTextButton()
        .setText(t_('btn_open_help'))
        .setTextButtonStyle(CardService.TextButtonStyle.TEXT)
        .setOpenLink(CardService.newOpenLink().setUrl(buildDocsUrl_('index.html'))))
      .addWidget(CardService.newTextButton()
        .setText(t_('btn_open_privacy'))
        .setTextButtonStyle(CardService.TextButtonStyle.TEXT)
        .setOpenLink(CardService.newOpenLink().setUrl(buildDocsUrl_('privacy.html')))))
    .build();
}

function onOpenSettings(e) {
  return CardService.newUniversalActionResponseBuilder()
    .displayAddOnCards([buildSettingsCard_()])
    .build();
}

function onOpenHelp() {
  return CardService.newUniversalActionResponseBuilder()
    .setOpenLink(CardService.newOpenLink().setUrl(buildDocsUrl_('index.html')))
    .build();
}

function onOpenPrivacy() {
  return CardService.newUniversalActionResponseBuilder()
    .setOpenLink(CardService.newOpenLink().setUrl(buildDocsUrl_('privacy.html')))
    .build();
}

function onUiLangChange(e) {
  var selected = extractUiLangSelection_(e);
  var lang = setUiLang_(selected);
  var items = e && e.drive && e.drive.selectedItems;
  var card = renderCurrentCard_(items);
  return CardService.newActionResponseBuilder()
    .setNotification(CardService.newNotification().setText(
      t_('ui_lang_saved_notice', { name: UI_LANG_LABELS[lang] || lang }, lang)
    ))
    .setNavigation(CardService.newNavigation().popToRoot().updateCard(card))
    .build();
}

function onOcrLangChange(e) {
  var selected = extractLangSelection_(e) || [];
  if (!selected.length) {
    setUserLang_(DEFAULT_LANG);
    var items = e && e.drive && e.drive.selectedItems;
    var card = renderCurrentCard_(items);
    return CardService.newActionResponseBuilder()
      .setNotification(CardService.newNotification().setText(t_('ocr_lang_reset_notice')))
      .setNavigation(CardService.newNavigation().updateCard(card))
      .build();
  }
  setUserLang_(selected.join('+'));
  var names = selected.map(function (code) { return getLangName_(code); });
  return notify_(t_('ocr_lang_saved_notice', { names: names.join(', ') }));
}

function onTrashShortcutChange(e) {
  var enabled = setTrashShortcut_(extractTrashShortcutSelection_(e));
  return notify_(t_(enabled ? 'trash_shortcut_enabled_notice' : 'trash_shortcut_disabled_notice'));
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

/** True when Drive v3 file metadata belongs to an unedited OCR result produced by this add-on. */
function isOurResultMeta_(meta) {
  var p = (meta && meta.appProperties) || {};
  return !!(p.ocrPrevRev && p.ocrMd5 && p.ocrMd5 === meta.md5Checksum);
}

/** Fetches md5Checksum and appProperties for permitted PDFs in one parallel wave via Drive v3 REST API. */
function fetchOurResults_(ids, token) {
  var out = {};
  if (!ids || !ids.length) return out;
  var authToken = token || ScriptApp.getOAuthToken();
  var entries = ids.map(function (id, idx) {
    return {
      key: 'our:' + idx,
      host: 'drive',
      request: buildDriveOurResultReq_(id, authToken)
    };
  });
  var batchRes = executeRequestBatch_(entries, { forceFetchAll: true });
  for (var i = 0; i < ids.length; i++) {
    var entryRes = batchRes['our:' + i];
    out[ids[i]] = (entryRes && !entryRes.error) ? parseOurResultResponse_(entryRes.response) : false;
  }
  return out;
}

/** True when the file is the result of an OCR by this add-on and has not been edited since. */
function isOurResult_(id) {
  return !!fetchOurResults_([id])[id];
}

/**
 * Merges prefetched OCR-ownership maps in order into a fresh map and optionally
 * batch-fetches Drive metadata for permitted, eligible PDFs not already present.
 */
function resolveOurResults_(items, activeFiles, options) {
  var opts = options || {};
  var ourResults = {};
  var prefetchedList = opts.prefetched || [];
  for (var i = 0; i < prefetchedList.length; i++) {
    var map = prefetchedList[i];
    if (!map) continue;
    Object.keys(map).forEach(function (id) {
      ourResults[id] = map[id];
    });
  }
  if (opts.shouldFetch === false) return ourResults;

  var startedIds = opts.startedIds || null;
  var syncUnreachable = !!opts.syncUnreachable;
  var active = activeFiles || {};
  var missingIds = [];
  var seenMissing = {};
  (items || []).forEach(function (it) {
    if (!it || it.mimeType !== PDF || it.addonHasFileScopePermission !== true) return;
    if (startedIds && startedIds[it.id]) return;
    if (Object.prototype.hasOwnProperty.call(ourResults, it.id) || seenMissing[it.id]) return;
    var blockingAction = blockingActionFor_(active[it.id]);
    if (!blockingAction || (syncUnreachable && blockingAction === 'replace')) {
      seenMissing[it.id] = true;
      missingIds.push(it.id);
    }
  });
  if (missingIds.length) {
    var fetched = fetchOurResults_(missingIds, opts.token);
    Object.keys(fetched).forEach(function (id) {
      ourResults[id] = fetched[id];
    });
  }
  return ourResults;
}

function utf8ByteLength_(str) {
  var s = String(str == null ? '' : str);
  var bytes = 0;
  for (var i = 0; i < s.length; i++) {
    var code = s.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
      bytes += 4;
      i++;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function packArrayIntoChunks_(items, maxBytes) {
  var limit = maxBytes || PROP_CHUNK_MAX_BYTES;
  var chunks = [];
  var current = [];
  var currentBytes = 2; // '[]'
  for (var i = 0; i < (items || []).length; i++) {
    var item = items[i];
    var serialized = JSON.stringify(item);
    var itemBytes = utf8ByteLength_(serialized);
    var addedBytes = current.length ? itemBytes + 1 : itemBytes; // comma separator
    if (current.length && currentBytes + addedBytes > limit) {
      chunks.push(JSON.stringify(current));
      current = [item];
      currentBytes = 2 + itemBytes;
    } else {
      current.push(item);
      currentBytes += addedBytes;
    }
  }
  if (current.length) {
    chunks.push(JSON.stringify(current));
  }
  return chunks;
}

function deletePropertyChunks_(props, prefix, count) {
  for (var i = 0; i < count; i++) {
    props.deleteProperty(prefix + i);
  }
}

function normalizePendingEntries_(rawEntries) {
  var entries = [];
  var seen = {};
  (rawEntries || []).forEach(function (item) {
    var id = '';
    var title = '';
    var source = 'selection';
    var shortcutId = '';
    if (typeof item === 'string') {
      id = item;
    } else if (item && typeof item === 'object' && typeof item.id === 'string') {
      id = item.id;
      if (typeof item.title === 'string') title = item.title.slice(0, MAX_TITLE_LEN);
      if (item.source === 'recovery') source = 'recovery';
      if (typeof item.shortcutId === 'string' && item.shortcutId) shortcutId = item.shortcutId;
      else if (typeof item._shortcutId === 'string' && item._shortcutId) shortcutId = item._shortcutId;
    }
    if (!id || seen[id]) return;
    seen[id] = true;
    var entry = { id: id, title: title, source: source };
    if (shortcutId) entry.shortcutId = shortcutId;
    entries.push(entry);
  });
  return entries;
}

var pendingCache_ = null;
var pendingLoaded_ = false;
var pendingChunkCount_ = 0;

function clonePending_(p) {
  if (!p) return null;
  return {
    ids: (p.ids || []).slice(),
    entries: (p.entries || []).map(function (entry) {
      var copy = { id: entry.id, title: entry.title, source: entry.source };
      if (entry.shortcutId) copy.shortcutId = entry.shortcutId;
      return copy;
    }),
    action: p.action || 'replace',
    lang: typeof p.lang === 'string' && p.lang ? p.lang : null,
    batchNotice: typeof p.batchNotice === 'string' && p.batchNotice ? p.batchNotice.slice(0, 240) : null,
    t: p.t
  };
}

function loadPending_() {
  if (pendingLoaded_) {
    if (!pendingCache_) return null;
    if (typeof pendingCache_.t !== 'number' || Date.now() - pendingCache_.t >= PENDING_TTL_MS) {
      clearPending_();
      return null;
    }
    return clonePending_(pendingCache_);
  }
  var props = PropertiesService.getUserProperties();
  var raw = props.getProperty(PROP_PENDING);
  if (!raw) {
    pendingCache_ = null;
    pendingChunkCount_ = 0;
    pendingLoaded_ = true;
    return null;
  }
  var p;
  try { p = JSON.parse(raw); } catch (err) { clearPending_(); return null; }
  if (p && p.chunked && typeof p.chunks === 'number' && p.chunks > 0) {
    pendingChunkCount_ = p.chunks;
  } else {
    pendingChunkCount_ = 0;
  }
  if (!p || typeof p.t !== 'number' || Date.now() - p.t >= PENDING_TTL_MS) {
    clearPending_();
    return null;
  }
  var entries = [];
  if (p.chunked && typeof p.chunks === 'number' && p.chunks > 0) {
    var combined = [];
    for (var ci = 0; ci < p.chunks; ci++) {
      var chunkRaw = props.getProperty(PROP_PENDING_PREFIX + ci);
      if (!chunkRaw) continue;
      try {
        var parsedChunk = JSON.parse(chunkRaw);
        if (Array.isArray(parsedChunk)) {
          for (var cj = 0; cj < parsedChunk.length; cj++) combined.push(parsedChunk[cj]);
        }
      } catch (err) { /* skip corrupt chunk */ }
    }
    entries = normalizePendingEntries_(combined);
  } else if (Array.isArray(p.entries)) {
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
  pendingCache_ = {
    ids: entries.map(function (entry) { return entry.id; }),
    entries: entries,
    action: p.action || 'replace',
    lang: typeof p.lang === 'string' && p.lang ? p.lang : null,
    batchNotice: typeof p.batchNotice === 'string' && p.batchNotice ? p.batchNotice.slice(0, 240) : null,
    t: p.t
  };
  pendingLoaded_ = true;
  return clonePending_(pendingCache_);
}

function savePending_(entriesOrIds, action, lang, batchNotice) {
  var entries = normalizePendingEntries_(entriesOrIds);
  if (!entries.length) {
    clearPending_();
    return;
  }
  var props = PropertiesService.getUserProperties();
  var prevChunks = pendingChunkCount_;
  if (!prevChunks && !pendingLoaded_) {
    var existingRaw = props.getProperty(PROP_PENDING);
    if (existingRaw) {
      var existingMeta = parseJsonSafe_(existingRaw);
      if (existingMeta && existingMeta.chunked && typeof existingMeta.chunks === 'number') {
        prevChunks = existingMeta.chunks;
      }
    }
  }
  var now = Date.now();
  var payload = {
    ids: entries.map(function (entry) { return entry.id; }),
    entries: entries,
    action: action || 'replace',
    lang: lang || getUserLang_(),
    t: now
  };
  if (typeof batchNotice === 'string' && batchNotice) {
    payload.batchNotice = batchNotice.slice(0, 240);
  }
  var serialized = JSON.stringify(payload);
  if (utf8ByteLength_(serialized) <= PROP_CHUNK_MAX_BYTES) {
    props.setProperty(PROP_PENDING, serialized);
    if (prevChunks > 0) {
      deletePropertyChunks_(props, PROP_PENDING_PREFIX, prevChunks);
    }
    pendingChunkCount_ = 0;
  } else {
    var chunks = packArrayIntoChunks_(entries, PROP_CHUNK_MAX_BYTES);
    for (var i = 0; i < chunks.length; i++) {
      props.setProperty(PROP_PENDING_PREFIX + i, chunks[i]);
    }
    for (var old = chunks.length; old < prevChunks; old++) {
      props.deleteProperty(PROP_PENDING_PREFIX + old);
    }
    var meta = {
      chunked: true,
      chunks: chunks.length,
      count: entries.length,
      action: payload.action,
      lang: payload.lang,
      t: now
    };
    if (payload.batchNotice) meta.batchNotice = payload.batchNotice;
    props.setProperty(PROP_PENDING, JSON.stringify(meta));
    pendingChunkCount_ = chunks.length;
  }
  pendingCache_ = clonePending_(payload);
  pendingLoaded_ = true;
}

function clearPending_() {
  var props = PropertiesService.getUserProperties();
  var prevChunks = pendingChunkCount_;
  if (!prevChunks && !pendingLoaded_) {
    var existingRaw = props.getProperty(PROP_PENDING);
    if (existingRaw) {
      var existingMeta = parseJsonSafe_(existingRaw);
      if (existingMeta && existingMeta.chunked && typeof existingMeta.chunks === 'number') {
        prevChunks = existingMeta.chunks;
      }
    }
  }
  props.deleteProperty(PROP_PENDING);
  if (prevChunks > 0) {
    deletePropertyChunks_(props, PROP_PENDING_PREFIX, prevChunks);
  }
  pendingChunkCount_ = 0;
  pendingCache_ = null;
  pendingLoaded_ = true;
}

var bgQueueCache_ = null;
var bgQueueLoaded_ = false;
var bgQueueChunkCount_ = 0;
var bgStateCache_ = null;
var bgStateLoaded_ = false;

function normalizeBgQueueEntry_(raw) {
  if (!raw || typeof raw !== 'object') return null;
  var fileId = typeof raw.fileId === 'string' ? raw.fileId : (typeof raw.id === 'string' ? raw.id : '');
  if (!fileId) return null;
  var action = (raw.action === 'flatten' || raw.action === 'revert') ? raw.action : 'replace';
  var entry = {
    fileId: fileId,
    title: String(raw.title || '').slice(0, MAX_TITLE_LEN),
    action: action,
    lang: (typeof raw.lang === 'string' && raw.lang) ? raw.lang : DEFAULT_LANG
  };
  if (action === 'flatten' && typeof raw.uiLang === 'string' && raw.uiLang) {
    entry.uiLang = raw.uiLang;
  }
  var scId = typeof raw.shortcutId === 'string' ? raw.shortcutId : (typeof raw._shortcutId === 'string' ? raw._shortcutId : '');
  if (action !== 'revert' && scId) {
    entry.shortcutId = scId;
  }
  return entry;
}

function cloneBgQueue_(items) {
  return (items || []).map(function (it) {
    var copy = { fileId: it.fileId, title: it.title, action: it.action, lang: it.lang };
    if (it.uiLang) copy.uiLang = it.uiLang;
    if (it.shortcutId) copy.shortcutId = it.shortcutId;
    return copy;
  });
}

function loadBgQueue_() {
  if (bgQueueLoaded_) return cloneBgQueue_(bgQueueCache_ || []);
  var props = PropertiesService.getUserProperties();
  var metaRaw = props.getProperty(PROP_BG_QUEUE_META);
  if (!metaRaw) {
    bgQueueCache_ = [];
    bgQueueChunkCount_ = 0;
    bgQueueLoaded_ = true;
    return [];
  }
  var meta = parseJsonSafe_(metaRaw);
  var numChunks = (meta && typeof meta.chunks === 'number' && meta.chunks > 0) ? meta.chunks : 0;
  var items = [];
  for (var i = 0; i < numChunks; i++) {
    var chunkRaw = props.getProperty(PROP_BG_QUEUE_PREFIX + i);
    if (!chunkRaw) continue;
    try {
      var parsed = JSON.parse(chunkRaw);
      if (Array.isArray(parsed)) {
        for (var j = 0; j < parsed.length; j++) {
          var norm = normalizeBgQueueEntry_(parsed[j]);
          if (norm) items.push(norm);
        }
      }
    } catch (err) { /* ignore corrupt chunk */ }
  }
  bgQueueCache_ = items;
  bgQueueChunkCount_ = numChunks;
  bgQueueLoaded_ = true;
  return cloneBgQueue_(bgQueueCache_);
}

function saveBgQueue_(items) {
  var normalized = [];
  (items || []).forEach(function (it) {
    var norm = normalizeBgQueueEntry_(it);
    if (norm) normalized.push(norm);
  });
  if (!normalized.length) {
    clearBgQueue_();
    return;
  }
  var props = PropertiesService.getUserProperties();
  var prevChunks = bgQueueChunkCount_;
  if (!prevChunks && !bgQueueLoaded_) {
    var existingRaw = props.getProperty(PROP_BG_QUEUE_META);
    if (existingRaw) {
      var existingMeta = parseJsonSafe_(existingRaw);
      if (existingMeta && typeof existingMeta.chunks === 'number' && existingMeta.chunks > 0) {
        prevChunks = existingMeta.chunks;
      }
    }
  }
  var chunks = packArrayIntoChunks_(normalized, PROP_CHUNK_MAX_BYTES);
  for (var i = 0; i < chunks.length; i++) {
    props.setProperty(PROP_BG_QUEUE_PREFIX + i, chunks[i]);
  }
  for (var old = chunks.length; old < prevChunks; old++) {
    props.deleteProperty(PROP_BG_QUEUE_PREFIX + old);
  }
  props.setProperty(PROP_BG_QUEUE_META, JSON.stringify({
    count: normalized.length,
    chunks: chunks.length,
    updatedAt: Date.now()
  }));
  bgQueueCache_ = normalized;
  bgQueueChunkCount_ = chunks.length;
  bgQueueLoaded_ = true;
}

function clearBgQueue_() {
  var props = PropertiesService.getUserProperties();
  var prevChunks = bgQueueChunkCount_;
  if (!prevChunks && !bgQueueLoaded_) {
    var existingRaw = props.getProperty(PROP_BG_QUEUE_META);
    if (existingRaw) {
      var existingMeta = parseJsonSafe_(existingRaw);
      if (existingMeta && typeof existingMeta.chunks === 'number' && existingMeta.chunks > 0) {
        prevChunks = existingMeta.chunks;
      }
    }
  }
  props.deleteProperty(PROP_BG_QUEUE_META);
  if (prevChunks > 0) {
    deletePropertyChunks_(props, PROP_BG_QUEUE_PREFIX, prevChunks);
  }
  bgQueueCache_ = [];
  bgQueueChunkCount_ = 0;
  bgQueueLoaded_ = true;
}

function cloneBgState_(st) {
  if (!st) return null;
  var activeJobIds = {};
  if (st.activeJobIds && typeof st.activeJobIds === 'object') {
    Object.keys(st.activeJobIds).forEach(function (jid) {
      var v = st.activeJobIds[jid];
      if (v && typeof v === 'object') {
        activeJobIds[jid] = { fileId: v.fileId || '', action: v.action || 'replace', startedAt: v.startedAt || 0 };
      }
    });
  }
  return {
    total: st.total || 0,
    submitted: st.submitted || 0,
    done: st.done || 0,
    failed: st.failed || 0,
    activeJobIds: activeJobIds,
    triggerActive: !!st.triggerActive,
    authFailed: !!st.authFailed,
    lastError: typeof st.lastError === 'string' ? st.lastError : '',
    updatedAt: st.updatedAt || 0
  };
}

function loadBgState_() {
  if (bgStateLoaded_) return cloneBgState_(bgStateCache_);
  var raw = PropertiesService.getUserProperties().getProperty(PROP_BG_STATE);
  if (!raw) {
    bgStateCache_ = null;
    bgStateLoaded_ = true;
    return null;
  }
  var parsed = parseJsonSafe_(raw);
  if (!parsed || typeof parsed !== 'object' || (!parsed.total && !parsed.submitted && !parsed.done && !parsed.failed && !parsed.triggerActive)) {
    bgStateCache_ = null;
    bgStateLoaded_ = true;
    return null;
  }
  bgStateCache_ = cloneBgState_(parsed);
  bgStateLoaded_ = true;
  return cloneBgState_(bgStateCache_);
}

function saveBgState_(st) {
  if (!st) {
    clearBgState_();
    return;
  }
  var snapshot = cloneBgState_(st);
  snapshot.updatedAt = Date.now();
  PropertiesService.getUserProperties().setProperty(PROP_BG_STATE, JSON.stringify(snapshot));
  bgStateCache_ = cloneBgState_(snapshot);
  bgStateLoaded_ = true;
}

function clearBgState_() {
  PropertiesService.getUserProperties().deleteProperty(PROP_BG_STATE);
  bgStateCache_ = null;
  bgStateLoaded_ = true;
}

function withUserLock_(timeoutMs, fn) {
  var lock = null;
  var acquired = false;
  try {
    if (typeof LockService !== 'undefined' && LockService && typeof LockService.getUserLock === 'function') {
      lock = LockService.getUserLock();
      if (lock && typeof lock.tryLock === 'function') {
        acquired = !!lock.tryLock(timeoutMs != null ? timeoutMs : BG_LOCK_TIMEOUT_MS);
        if (!acquired) return { locked: false, value: null };
      }
    }
    return { locked: true, value: fn() };
  } finally {
    if (acquired && lock && typeof lock.releaseLock === 'function') {
      try { lock.releaseLock(); } catch (e) { /* ignore */ }
    }
  }
}

function getBgTriggers_() {
  if (typeof ScriptApp === 'undefined' || !ScriptApp || typeof ScriptApp.getProjectTriggers !== 'function') {
    return [];
  }
  try {
    var all = ScriptApp.getProjectTriggers() || [];
    return all.filter(function (tr) {
      return tr && typeof tr.getHandlerFunction === 'function' && tr.getHandlerFunction() === BG_TRIGGER_HANDLER;
    });
  } catch (err) {
    return [];
  }
}

function ensureBgTrigger_() {
  if (typeof ScriptApp === 'undefined' || !ScriptApp || typeof ScriptApp.newTrigger !== 'function') {
    return false;
  }
  try {
    var existing = getBgTriggers_();
    if (existing.length > 0) {
      for (var i = 1; i < existing.length; i++) {
        try { ScriptApp.deleteTrigger(existing[i]); } catch (e) { /* ignore */ }
      }
      return true;
    }
    ScriptApp.newTrigger(BG_TRIGGER_HANDLER).timeBased().everyMinutes(1).create();
    return true;
  } catch (err) {
    return false;
  }
}

function deleteBgTriggers_() {
  if (typeof ScriptApp === 'undefined' || !ScriptApp || typeof ScriptApp.deleteTrigger !== 'function') {
    return 0;
  }
  var deleted = 0;
  var existing = getBgTriggers_();
  for (var i = 0; i < existing.length; i++) {
    try {
      ScriptApp.deleteTrigger(existing[i]);
      deleted++;
    } catch (err) { /* ignore */ }
  }
  return deleted;
}

function collectShortcutIndexes_(input) {
  var shortcutIndexes = [];
  for (var i = 0; i < input.length; i++) {
    var raw = input[i];
    if (raw && raw.mimeType === SHORTCUT && raw.addonHasFileScopePermission === true && raw.id) {
      shortcutIndexes.push(i);
    }
  }
  return shortcutIndexes;
}

function finalizeResolvedSelection_(input, resolvedByIndex, prefetchedOurResults) {
  var out = {
    items: [],
    prefetchedOurResults: prefetchedOurResults || {},
    aliasMap: {},
    authFailed: false
  };
  var dedupedById = {};
  for (var k = 0; k < input.length; k++) {
    var candidate = Object.prototype.hasOwnProperty.call(resolvedByIndex, k) ? resolvedByIndex[k] : input[k];
    if (!candidate) continue;
    var cid = candidate.id;
    if (cid && Object.prototype.hasOwnProperty.call(dedupedById, cid)) {
      var existingIdx = dedupedById[cid];
      var existingItem = out.items[existingIdx];
      if (candidate.addonHasFileScopePermission === true && existingItem.addonHasFileScopePermission !== true) {
        out.items[existingIdx] = candidate;
      }
      if (candidate._shortcutId) {
        out.aliasMap[candidate._shortcutId] = out.items[existingIdx];
      }
      continue;
    }
    var pos = out.items.length;
    out.items.push(candidate);
    if (cid) dedupedById[cid] = pos;
    if (candidate._shortcutId) out.aliasMap[candidate._shortcutId] = candidate;
  }
  return out;
}

/** Completes shortcut resolution given Wave 1 responses (running Wave 2 target lookups when needed). */
function finishResolveSelectedItems_(input, shortcutIndexes, wave1ResByPos, token) {
  var resolvedByIndex = {};
  var prefetchedOurResults = {};
  var targetLookups = [];
  for (var w = 0; w < shortcutIndexes.length; w++) {
    var idx = shortcutIndexes[w];
    var srcItem = input[idx];
    var res1 = wave1ResByPos[w];
    if (!res1) {
      resolvedByIndex[idx] = {
        id: srcItem.id,
        title: srcItem.title,
        mimeType: SHORTCUT,
        addonHasFileScopePermission: true,
        _shortcutLookupError: true
      };
      continue;
    }
    var code1 = res1.getResponseCode();
    if (code1 === 401) {
      return { items: [], prefetchedOurResults: {}, aliasMap: {}, authFailed: true };
    }
    if (code1 !== 200) {
      resolvedByIndex[idx] = {
        id: srcItem.id,
        title: srcItem.title,
        mimeType: SHORTCUT,
        addonHasFileScopePermission: true,
        _shortcutLookupError: true
      };
      continue;
    }
    var meta1 = parseJsonSafe_(res1.getContentText());
    var details = meta1.shortcutDetails || {};
    var targetId = typeof details.targetId === 'string' ? details.targetId : '';
    var targetMime = typeof details.targetMimeType === 'string' ? details.targetMimeType : '';
    if (meta1.mimeType === SHORTCUT && targetId && targetMime === PDF) {
      targetLookups.push({ idx: idx, srcItem: srcItem, targetId: targetId });
    } else {
      resolvedByIndex[idx] = {
        id: srcItem.id,
        title: srcItem.title,
        mimeType: targetMime || SHORTCUT,
        addonHasFileScopePermission: true,
        _shortcutNonPdf: true
      };
    }
  }
  if (targetLookups.length) {
    var authToken = token || ScriptApp.getOAuthToken();
    var wave2Entries = targetLookups.map(function (entry, pos) {
      return { key: 't:' + pos, host: 'drive', request: buildDriveTargetReq_(entry.targetId, authToken) };
    });
    var wave2Batch = executeRequestBatch_(wave2Entries, { forceFetchAll: true });
    var wave2Res = targetLookups.map(function (_, pos) {
      var entryRes = wave2Batch['t:' + pos];
      return (entryRes && !entryRes.error) ? entryRes.response : null;
    });
    for (var t = 0; t < targetLookups.length; t++) {
      var lookup = targetLookups[t];
      var res2 = wave2Res[t];
      var titleFallback = String(lookup.srcItem.title || 'PDF').slice(0, MAX_TITLE_LEN);
      if (!res2) {
        resolvedByIndex[lookup.idx] = {
          id: lookup.srcItem.id,
          title: lookup.srcItem.title,
          mimeType: SHORTCUT,
          addonHasFileScopePermission: true,
          _shortcutLookupError: true
        };
        continue;
      }
      var code2 = res2.getResponseCode();
      if (code2 === 401) {
        return { items: [], prefetchedOurResults: {}, aliasMap: {}, authFailed: true };
      }
      if (code2 === 200) {
        var meta2 = parseJsonSafe_(res2.getContentText());
        if (meta2.mimeType === PDF) {
          resolvedByIndex[lookup.idx] = {
            id: lookup.targetId,
            title: String(meta2.name || titleFallback).slice(0, MAX_TITLE_LEN),
            mimeType: PDF,
            addonHasFileScopePermission: true,
            _shortcutId: lookup.srcItem.id
          };
          prefetchedOurResults[lookup.targetId] = isOurResultMeta_(meta2);
        } else {
          resolvedByIndex[lookup.idx] = {
            id: lookup.srcItem.id,
            title: lookup.srcItem.title,
            mimeType: meta2.mimeType || SHORTCUT,
            addonHasFileScopePermission: true,
            _shortcutNonPdf: true
          };
        }
      } else if (code2 === 403 || code2 === 404) {
        resolvedByIndex[lookup.idx] = {
          id: lookup.targetId,
          title: titleFallback,
          mimeType: PDF,
          addonHasFileScopePermission: false,
          _shortcutId: lookup.srcItem.id,
          _pendingSource: 'recovery'
        };
      } else {
        resolvedByIndex[lookup.idx] = {
          id: lookup.srcItem.id,
          title: lookup.srcItem.title,
          mimeType: SHORTCUT,
          addonHasFileScopePermission: true,
          _shortcutLookupError: true
        };
      }
    }
  }
  return finalizeResolvedSelection_(input, resolvedByIndex, prefetchedOurResults);
}

/** Resolves granted Google Drive PDF shortcuts to their underlying target PDFs in at most two batched waves. */
function resolveSelectedItems_(rawItems) {
  var input = (rawItems || []).slice();
  var shortcutIndexes = collectShortcutIndexes_(input);
  if (!shortcutIndexes.length) {
    return finalizeResolvedSelection_(input, {}, {});
  }
  var token = ScriptApp.getOAuthToken();
  var wave1Entries = shortcutIndexes.map(function (idx, pos) {
    return { key: 'sc:' + pos, host: 'drive', request: buildDriveShortcutReq_(input[idx].id, token) };
  });
  var wave1Batch = executeRequestBatch_(wave1Entries, { forceFetchAll: true });
  var wave1Res = shortcutIndexes.map(function (_, pos) {
    var entryRes = wave1Batch['sc:' + pos];
    return (entryRes && !entryRes.error) ? entryRes.response : null;
  });
  return finishResolveSelectedItems_(input, shortcutIndexes, wave1Res, token);
}

/** Processes recovery Wave 1 responses and runs Wave 2 target lookups for any recovery shortcuts. */
function finishRecoveryBatchFromWave1_(results, wave1Items, wave1ResultsByPos, authToken) {
  var wave2Lookups = [];
  var authFailed = false;
  for (var w = 0; w < wave1Items.length; w++) {
    var item1 = wave1Items[w];
    var entryRes = wave1ResultsByPos[w];
    if (!entryRes) {
      results[item1.idx] = { status: 'error' };
      continue;
    }
    if (entryRes.error) {
      results[item1.idx] = { status: 'error', message: String((entryRes.error && entryRes.error.message) || entryRes.error).slice(0, 140) };
      continue;
    }
    var res1 = entryRes.response;
    if (!res1) {
      results[item1.idx] = { status: 'error' };
      continue;
    }
    try {
      var code1 = res1.getResponseCode();
      if (code1 === 401) {
        authFailed = true;
        results[item1.idx] = { status: 'auth_error', code: code1 };
        continue;
      }
      if (code1 === 200) {
        var f1 = parseJsonSafe_(res1.getContentText());
        if (f1.mimeType === SHORTCUT && f1.shortcutDetails &&
            f1.shortcutDetails.targetId && f1.shortcutDetails.targetMimeType === PDF) {
          wave2Lookups.push({
            idx: item1.idx,
            entry: item1.entry,
            targetId: f1.shortcutDetails.targetId
          });
        } else {
          var title1 = String(f1.name || item1.entry.title || 'PDF').slice(0, MAX_TITLE_LEN);
          results[item1.idx] = {
            status: 'ok',
            item: {
              id: item1.entry.id,
              title: title1,
              mimeType: f1.mimeType || '',
              addonHasFileScopePermission: true
            },
            isOurResult: isOurResultMeta_(f1)
          };
        }
      } else if (code1 === 403 || code1 === 404) {
        results[item1.idx] = { status: 'denied', code: code1 };
      } else {
        results[item1.idx] = { status: 'error', code: code1 };
      }
    } catch (err) {
      results[item1.idx] = { status: 'error', message: String((err && err.message) || err).slice(0, 140) };
    }
  }

  if (authFailed) {
    for (var a = 0; a < wave2Lookups.length; a++) {
      results[wave2Lookups[a].idx] = { status: 'auth_error', code: 401 };
    }
    return results;
  }

  if (!wave2Lookups.length) return results;

  var wave2Reqs = wave2Lookups.map(function (lookup) {
    return buildDriveRecoveryReq_(lookup.targetId, authToken);
  });

  var wave2Res;
  try {
    wave2Res = UrlFetchApp.fetchAll(wave2Reqs) || [];
  } catch (err) {
    var errMsg2 = String((err && err.message) || err).slice(0, 140);
    for (var e2 = 0; e2 < wave2Lookups.length; e2++) {
      results[wave2Lookups[e2].idx] = { status: 'error', message: errMsg2 };
    }
    return results;
  }

  for (var t = 0; t < wave2Lookups.length; t++) {
    var lookup2 = wave2Lookups[t];
    var res2 = wave2Res[t];
    if (!res2) {
      results[lookup2.idx] = { status: 'error' };
      continue;
    }
    try {
      var code2 = res2.getResponseCode();
      if (code2 === 200) {
        var f2 = parseJsonSafe_(res2.getContentText());
        var title2 = String(f2.name || lookup2.entry.title || 'PDF').slice(0, MAX_TITLE_LEN);
        results[lookup2.idx] = {
          status: 'ok',
          item: {
            id: lookup2.targetId,
            title: title2,
            mimeType: f2.mimeType || '',
            addonHasFileScopePermission: true
          },
          isOurResult: isOurResultMeta_(f2)
        };
      } else if (code2 === 401) {
        results[lookup2.idx] = { status: 'auth_error', code: code2 };
      } else if (code2 === 403 || code2 === 404) {
        results[lookup2.idx] = { status: 'denied', code: code2 };
      } else {
        results[lookup2.idx] = { status: 'error', code: code2 };
      }
    } catch (err) {
      results[lookup2.idx] = { status: 'error', message: String((err && err.message) || err).slice(0, 140) };
    }
  }

  return results;
}

/** Fetches Drive v3 metadata for unselected recovery entries in up to two parallel UrlFetchApp.fetchAll waves. */
function fetchRecoveryItemsBatch_(entries, token) {
  var list = entries || [];
  var results = new Array(list.length);
  if (!list.length) return results;

  var wave1Items = [];
  for (var i = 0; i < list.length; i++) {
    var entry = list[i];
    if (!entry || !entry.id) {
      results[i] = { status: 'denied', code: 404 };
    } else {
      wave1Items.push({ idx: i, entry: entry });
    }
  }
  if (!wave1Items.length) return results;

  var authToken = token || ScriptApp.getOAuthToken();
  var batchEntries = wave1Items.map(function (item, pos) {
    return {
      key: 'rec:' + pos,
      host: 'drive',
      request: buildDriveRecoveryReq_(item.entry.id, authToken)
    };
  });
  var batchRes = executeRequestBatch_(batchEntries, { forceFetchAll: true });
  var wave1ResultsByPos = wave1Items.map(function (_, pos) { return batchRes['rec:' + pos]; });
  return finishRecoveryBatchFromWave1_(results, wave1Items, wave1ResultsByPos, authToken);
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
    authFailed: false,
    newJobs: [],
    resolvedSelection: null
  };
  if (!pending || !pending.entries.length) return result;
  if (opts.recoveryOnly && !pending.entries.some(function (entry) { return entry.source === 'recovery'; })) {
    result.remainingEntries = pending.entries.slice();
    result.remainingQueue = pending.ids.slice();
    return result;
  }

  var resolved = resolveSelectedItems_(allItems);
  if (resolved.authFailed) {
    clearPending_();
    result.authFailed = true;
    return result;
  }
  result.resolvedSelection = resolved;
  var items = resolved.items;
  var itemsById = {};
  items.forEach(function (it) {
    if (it && it.id) itemsById[it.id] = it;
    if (it && it._shortcutId) itemsById[it._shortcutId] = it;
  });
  Object.keys(resolved.aliasMap).forEach(function (aliasId) {
    if (!itemsById[aliasId]) itemsById[aliasId] = resolved.aliasMap[aliasId];
  });

  var activeFiles = activeFileActions_(loadJobs_());
  var ourResults = {};
  Object.keys(resolved.prefetchedOurResults).forEach(function (id) {
    ourResults[id] = resolved.prefetchedOurResults[id];
  });
  var permittedIds = [];
  var permittedSeen = {};
  var needOurResults = (pending.action === 'replace' || pending.action === 'revert');
  var recoveryEntries = [];
  pending.entries.forEach(function (entry) {
    var it = itemsById[entry.id];
    if (it) {
      if (needOurResults && it.mimeType === PDF && !blockingActionFor_(activeFiles[it.id]) &&
          it.addonHasFileScopePermission === true &&
          !Object.prototype.hasOwnProperty.call(ourResults, it.id) &&
          !permittedSeen[it.id]) {
        permittedSeen[it.id] = true;
        permittedIds.push(it.id);
      }
    } else if (entry.source === 'recovery') {
      recoveryEntries.push(entry);
    }
  });

  var recoveryLookupsById = {};
  var recoveryResults = new Array(recoveryEntries.length);
  var recoveryWave1Items = [];
  for (var ri = 0; ri < recoveryEntries.length; ri++) {
    var recEntry = recoveryEntries[ri];
    if (!recEntry || !recEntry.id) {
      recoveryResults[ri] = { status: 'denied', code: 404 };
    } else {
      recoveryWave1Items.push({ idx: ri, entry: recEntry });
    }
  }

  if (permittedIds.length || recoveryWave1Items.length) {
    var token = ScriptApp.getOAuthToken();
    var combinedBatch = [];
    for (var pi = 0; pi < permittedIds.length; pi++) {
      combinedBatch.push({
        key: 'our:' + pi,
        host: 'drive',
        request: buildDriveOurResultReq_(permittedIds[pi], token)
      });
    }
    for (var rw = 0; rw < recoveryWave1Items.length; rw++) {
      combinedBatch.push({
        key: 'rec:' + rw,
        host: 'drive',
        request: buildDriveRecoveryReq_(recoveryWave1Items[rw].entry.id, token)
      });
    }
    var combinedRes = executeRequestBatch_(combinedBatch, { forceFetchAll: true });
    for (var po = 0; po < permittedIds.length; po++) {
      var ourRes = combinedRes['our:' + po];
      ourResults[permittedIds[po]] = (ourRes && !ourRes.error) ? parseOurResultResponse_(ourRes.response) : false;
    }
    if (recoveryWave1Items.length) {
      var recWave1ByPos = recoveryWave1Items.map(function (_, pos) { return combinedRes['rec:' + pos]; });
      finishRecoveryBatchFromWave1_(recoveryResults, recoveryWave1Items, recWave1ByPos, token);
    }
  }
  for (var r = 0; r < recoveryEntries.length; r++) {
    recoveryLookupsById[recoveryEntries[r].id] = recoveryResults[r];
  }
  result.prefetchedOurResults = ourResults;

  var eligible = [];
  var eligibleEntries = [];

  pending.entries.forEach(function (entry) {
    if (result.authFailed) return;
    var it = itemsById[entry.id];

    if (!it && entry.source === 'recovery') {
      var lookup = recoveryLookupsById[entry.id] || { status: 'error' };
      if (lookup.status === 'auth_error') {
        result.authFailed = true;
        return;
      }
      if (lookup.status === 'ok') {
        it = lookup.item;
        ourResults[entry.id] = lookup.isOurResult;
        if (it && it.id && it.id !== entry.id) ourResults[it.id] = lookup.isOurResult;
        if (it.mimeType !== PDF) {
          result.counts.skipped++;
          result.startedMessages.push(t_('recovery_not_pdf', { title: it.title || t_('file_fallback') }));
          return;
        }
      } else if (lookup.status === 'denied') {
        result.remainingEntries.push(entry);
        result.remainingQueue.push(entry.id);
        result.startedMessages.push(
          t_('recovery_access_denied', { title: entry.title || 'PDF' })
        );
        return;
      } else {
        result.remainingEntries.push(entry);
        result.remainingQueue.push(entry.id);
        var lookupErr = lookup.message || t_('recovery_verify_failed', { title: entry.title || 'PDF' });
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
      if (it && !it._shortcutId && entry.shortcutId) {
        it = Object.assign({}, it, { _shortcutId: entry.shortcutId });
      }
      var eligibleEntry = (it && it.id && it.id !== entry.id)
        ? {
          id: it.id,
          title: String(it.title || entry.title || 'PDF').slice(0, MAX_TITLE_LEN),
          source: it._pendingSource || entry.source
        }
        : entry;
      if (it && it._shortcutId) eligibleEntry.shortcutId = it._shortcutId;
      eligible.push(it);
      eligibleEntries.push(eligibleEntry);
    } else if (decision === 'need_access') {
      var replacedShortcut = !!(it && it.id && it.id !== entry.id);
      var queuedEntry = replacedShortcut
        ? {
          id: it.id,
          title: String(it.title || entry.title || 'PDF').slice(0, MAX_TITLE_LEN),
          source: it._pendingSource || entry.source
        }
        : entry;
      if (it && it._shortcutId) queuedEntry.shortcutId = it._shortcutId;
      if (replacedShortcut) {
        result.startedMessages.push(
          t_('shortcut_target_needs_access', { title: queuedEntry.title || t_('this_pdf') })
        );
      }
      result.remainingEntries.push(queuedEntry);
      result.remainingQueue.push(queuedEntry.id);
    } else {
      result.counts.skipped++;
    }
  });

  if (!result.authFailed && eligible.length) {
    var batch = enqueueAndFeedBgQueue_(eligible, pending.action, pending.lang);
    result.newJobs = batch.newJobs || [];
    result.counts.started += batch.started;
    result.counts.bgQueued = (result.counts.bgQueued || 0) + (batch.bgQueued || 0);
    result.counts.failed += batch.failed;
    if (batch.lastError) result.counts.lastError = batch.lastError;
    if (batch.authFailed) result.authFailed = true;
    var prefix = actionStartedLabel_(pending.action) + ': ';
    batch.newJobs.forEach(function (job) {
      result.startedIds[job.fileId] = pending.action;
      result.startedMessages.push(prefix + job.title);
    });
    if (batch.bgQueued > 0) {
      result.startedMessages.push(t_('batch_bg_queued', { n: batch.bgQueued }));
    }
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
  var labels = msg_().actionStarted || {};
  return labels[action] || labels.replace || 'OCR started';
}

/** Classifies a selected Drive item into a single canonical state shared by card rendering and action handlers. */
function classifyItem_(it, activeFiles, startedIds, ourResults, syncUnreachable) {
  if (it && it._shortcutLookupError) return 'lookup_error';
  if (it && it.mimeType === SHORTCUT && it.addonHasFileScopePermission !== true) return 'need_access';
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
  if (state === 'lookup_error') return 'skip';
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
  var bgQueued = counts.bgQueued || 0;
  var queued = counts.queued || 0;
  var skipped = counts.skipped || 0;
  var failed = counts.failed || 0;
  var parts = [];
  if (started) {
    parts.push(tAction_(started === 1 ? 'batchStartedOne' : 'batchStartedOther', action, { n: started }));
  }
  if (bgQueued) parts.push(t_('batch_bg_queued', { n: bgQueued }));
  if (queued) parts.push(t_('batch_queued', { n: queued }));
  if (skipped) parts.push(plural_(skipped, 'batch_skipped_one', 'batch_skipped_other'));
  if (failed) {
    var cleanError = counts.lastError ? String(counts.lastError).replace(/[\s.]+$/, '') : '';
    parts.push(cleanError
      ? t_('batch_failed_detail', { n: failed, error: cleanError })
      : t_('batch_failed', { n: failed }));
  }
  return parts.length ? parts.join(' ') : t_('batch_select_pdf_first');
}

function formatBatchFailureNotice_(counts) {
  var failed = counts.failed || 0;
  if (!failed) return null;
  var prefix = plural_(failed, 'batch_fail_prefix_one', 'batch_fail_prefix_other');
  return counts.lastError ? prefix + ': ' + counts.lastError : prefix + '.';
}

function formatTransportError_(err) {
  var raw = String((err && err.message) || err || '');
  if (raw.indexOf('__OCR_URL__') !== -1 || /invalid (argument|url)/i.test(raw)) {
    return t_('err_server_not_configured');
  }
  return t_('banner_server_unreachable');
}

function makeSubmissionError_(message, flags) {
  var err = new Error(message);
  err.isSubmissionError = true;
  if (flags) {
    if (flags.isAuthError) err.isAuthError = true;
    if (flags.isStaleLanguage) err.isStaleLanguage = true;
  }
  return err;
}

function formatSubmissionCatchError_(err) {
  if (err && err.isSubmissionError && err.message) return err.message;
  return formatTransportError_(err);
}

function classifySubmissionHttpError_(code, body) {
  var structuredCode = (body && typeof body.error_code === 'string') ? body.error_code : '';
  var legacyError = (body && typeof body.error === 'string') ? body.error : '';
  if (code === 400) {
    if (structuredCode === 'unsupported_language' || (!structuredCode && legacyError === 'unsupported language')) {
      try { CacheService.getScriptCache().remove(HEALTH_CACHE_KEY); } catch (e) { /* ignore */ }
      serverHealthCache_ = null;
      return {
        kind: 'stale_language',
        message: t_('err_stale_language'),
        isAuthError: false,
        isStaleLanguage: true,
        stopBatch: true
      };
    }
    return {
      kind: 'bad_request',
      message: t_('err_bad_request'),
      isAuthError: false,
      isStaleLanguage: false,
      stopBatch: false
    };
  }
  if (code === 401 || structuredCode === 'unauthorized') {
    return {
      kind: 'auth',
      message: t_('err_auth'),
      isAuthError: true,
      isStaleLanguage: false,
      stopBatch: true
    };
  }
  if (code === 429) {
    var quotaCode = structuredCode || legacyError;
    var quotaBody = { error_code: quotaCode, error: legacyError, error_details: body && body.error_details };
    return {
      kind: 'rate_limit',
      message: formatQuotaError_(quotaBody),
      isAuthError: false,
      isStaleLanguage: false,
      stopBatch: true
    };
  }
  if (code === 503 || structuredCode === 'queue_full') {
    return {
      kind: 'unavailable',
      message: t_('err_queue_full'),
      isAuthError: false,
      isStaleLanguage: false,
      stopBatch: true
    };
  }
  return {
    kind: 'server_error',
    message: t_('err_server_http'),
    isAuthError: false,
    isStaleLanguage: false,
    stopBatch: false
  };
}

function isBackpressureHttpError_(code, body) {
  var structuredCode = (body && typeof body.error_code === 'string') ? body.error_code : '';
  var legacyError = (body && typeof body.error === 'string') ? body.error : '';
  return code === 503 || code === 429 ||
    structuredCode === 'queue_full' || structuredCode === 'rate_limited' ||
    legacyError === 'queue_full' || legacyError === 'rate_limited';
}

/** Builds a queued job record for PROP_JOBS with title truncated to MAX_TITLE_LEN. */
function buildQueuedJobRecord_(jobId, item, action, startedAt) {
  var fileId = (item && (item.id || item.fileId)) || '';
  var itemAction = (item && item.action) || action || 'replace';
  return {
    jobId: jobId,
    fileId: fileId,
    title: String((item && item.title) || '').slice(0, MAX_TITLE_LEN),
    action: itemAction,
    startedAt: startedAt != null ? startedAt : Date.now()
  };
}

/** Sends one job to the server. Returns a short message for the user. */
function startJob_(item, action, lang, createdOut) {
  var activeLang = lang || getUserLang_();
  var reqPayload = { fileId: item.id, action: action, lang: activeLang };
  if (action === 'flatten') reqPayload.uiLang = getUiLang_();
  if (action !== 'revert' && item && item._shortcutId && getTrashShortcut_()) {
    reqPayload.shortcutId = item._shortcutId;
  }
  var res;
  try {
    res = UrlFetchApp.fetch(OCR_URL + '/jobs', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
      payload: JSON.stringify(reqPayload)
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
  var jobRecord = buildQueuedJobRecord_(body.jobId, item, action);
  appendJobs_([jobRecord]);
  if (createdOut && jobRecord.jobId) {
    createdOut.job = jobRecord;
  }
  return actionStartedLabel_(action) + ': ' + item.title;
}

/** Classifies a batch submission HTTP error and updates shared error flags on out. */
function applyBatchSubmissionError_(out, httpCode, body) {
  var classified = classifySubmissionHttpError_(httpCode, body);
  if (classified.isAuthError) {
    out.authFailed = true;
    return classified;
  }
  if (httpCode === 429) out.rateLimited = true;
  if (httpCode === 503) out.queueFull = true;
  if (classified.isStaleLanguage) out.staleLanguage = true;
  out.lastError = classified.message;
  return classified;
}

function buildSubmissionItemPayload_(it, defaultAction, defaultLang, defaultUiLang, defaultTrashShortcut) {
  var itemAction = (it && it.action) || defaultAction || 'replace';
  var itemLang = (it && it.lang) || defaultLang || DEFAULT_LANG;
  var entry = {
    fileId: (it && (it.fileId || it.id)) || '',
    action: itemAction,
    lang: itemLang
  };
  if (itemAction === 'flatten') {
    var itemUiLang = (it && it.uiLang) || defaultUiLang || getUiLang_();
    if (itemUiLang) entry.uiLang = itemUiLang;
  }
  if (itemAction !== 'revert') {
    if (it && it.shortcutId) {
      entry.shortcutId = it.shortcutId;
    } else if (defaultTrashShortcut && it && it._shortcutId) {
      entry.shortcutId = it._shortcutId;
    }
  }
  return entry;
}

/** Sends a batch of jobs in one request (falls back to serial /jobs with early stop on 400 stale language/401/429/503 if server returns 404). */
function startJobsBatch_(items, action, lang, oauthToken) {
  var out = {
    newJobs: [],
    started: 0,
    failed: 0,
    hardFailed: 0,
    deferredItems: [],
    unsentItems: [],
    transportError: false,
    lastError: '',
    authFailed: false,
    staleLanguage: false,
    rateLimited: false,
    queueFull: false
  };
  if (!items || !items.length) return out;
  var activeLang = lang || getUserLang_();
  var uiLang = action === 'flatten' ? getUiLang_() : null;
  var trashShortcut = action !== 'revert' && getTrashShortcut_();
  var token = oauthToken || ScriptApp.getOAuthToken();
  var now = Date.now();
  try {
    var res = UrlFetchApp.fetch(OCR_URL + '/jobs/batch', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + token },
      payload: JSON.stringify({
        items: items.map(function (it) {
          return buildSubmissionItemPayload_(it, action, activeLang, uiLang, trashShortcut);
        })
      })
    });
    var code = res.getResponseCode();
    if (code === 200 || code === 202) {
      var results = parseJsonSafe_(res.getContentText()).results || [];
      for (var i = 0; i < items.length; i++) {
        var it = items[i], r = results[i] || {};
        if (r.http === 202 && r.jobId) {
          out.newJobs.push(buildQueuedJobRecord_(r.jobId, it, action, now));
          out.started++;
        } else {
          var itemHttp = r.http || code;
          var itemErr = applyBatchSubmissionError_(out, itemHttp, r);
          if (itemErr.isAuthError) {
            for (var ai = i; ai < items.length; ai++) out.unsentItems.push(items[ai]);
            return out;
          }
          out.failed++;
          if (isBackpressureHttpError_(itemHttp, r)) {
            out.deferredItems.push(it);
          } else {
            out.hardFailed++;
          }
        }
      }
      return out;
    }
    if (code === 401) {
      out.authFailed = true;
      out.unsentItems = items.slice();
      return out;
    }
    if (code === 404) {
      for (var j = 0; j < items.length; j++) {
        var item = items[j];
        var singlePayload = buildSubmissionItemPayload_(item, action, activeLang, uiLang, trashShortcut);
        var sres = UrlFetchApp.fetch(OCR_URL + '/jobs', {
          method: 'post', contentType: 'application/json', muteHttpExceptions: true,
          headers: { Authorization: 'Bearer ' + token },
          payload: JSON.stringify(singlePayload)
        });
        var scode = sres.getResponseCode();
        var sbody = parseJsonSafe_(sres.getContentText());
        if (scode === 202 && sbody.jobId) {
          out.newJobs.push(buildQueuedJobRecord_(sbody.jobId, item, action));
          out.started++;
        } else {
          var sErr = applyBatchSubmissionError_(out, scode, sbody);
          if (sErr.isAuthError) {
            for (var aj = j; aj < items.length; aj++) out.unsentItems.push(items[aj]);
            break;
          }
          if (sErr.stopBatch) {
            var remainingCount = items.length - j;
            out.failed += remainingCount;
            if (isBackpressureHttpError_(scode, sbody)) {
              for (var dj = j; dj < items.length; dj++) out.deferredItems.push(items[dj]);
            } else {
              out.hardFailed += remainingCount;
            }
            break;
          }
          out.failed++;
          out.hardFailed++;
        }
      }
      return out;
    }
    var errBody = parseJsonSafe_(res.getContentText());
    var batchErr = applyBatchSubmissionError_(out, code, errBody);
    if (batchErr.isAuthError) {
      out.unsentItems = items.slice();
      return out;
    }
    out.failed = items.length;
    if (isBackpressureHttpError_(code, errBody)) {
      out.deferredItems = items.slice();
    } else {
      out.hardFailed = items.length;
    }
  } catch (err) {
    out.transportError = true;
    out.failed = items.length - out.started;
    out.hardFailed = items.length - out.started;
    out.unsentItems = items.slice(out.started);
    out.lastError = formatTransportError_(err);
  }
  return out;
}

function toBgQueueEntry_(it, action, lang, uiLang, trashShortcut) {
  var itemAction = (it && it.action) || action || 'replace';
  var entry = {
    fileId: (it && (it.fileId || it.id)) || '',
    title: String((it && it.title) || '').slice(0, MAX_TITLE_LEN),
    action: itemAction,
    lang: (it && it.lang) || lang || getUserLang_()
  };
  if (itemAction === 'flatten') {
    entry.uiLang = (it && it.uiLang) || uiLang || getUiLang_();
  }
  if (itemAction !== 'revert') {
    var scId = (it && it.shortcutId) || (trashShortcut && it && it._shortcutId) || '';
    if (scId) entry.shortcutId = scId;
  }
  return entry;
}

function reconcileBgStateFromJobs_(jobs, remoteStatuses) {
  var state = loadBgState_();
  if (!state || !state.activeJobIds) return state;
  var activeKeys = Object.keys(state.activeJobIds);
  if (!activeKeys.length) return state;
  var now = Date.now();
  var dirty = false;
  var byJobId = {};
  (jobs || []).forEach(function (j) {
    if (j && j.jobId) byJobId[j.jobId] = j;
  });
  activeKeys.forEach(function (jid) {
    var meta = state.activeJobIds[jid];
    var status = null;
    if (remoteStatuses && remoteStatuses[jid] && remoteStatuses[jid].status) {
      status = remoteStatuses[jid].status;
    } else if (byJobId[jid] && byJobId[jid].status) {
      status = byJobId[jid].status;
    } else if (meta && meta.startedAt && (now - meta.startedAt > JOB_TTL_MS)) {
      status = 'expired';
    }
    if (status === 'done') {
      state.done++;
      delete state.activeJobIds[jid];
      dirty = true;
    } else if (status === 'error' || status === 'expired') {
      state.failed++;
      delete state.activeJobIds[jid];
      dirty = true;
    }
  });
  if (dirty) saveBgState_(state);
  return state;
}

function syncBgStateActiveJobs_(token) {
  var state = loadBgState_();
  if (!state || !state.activeJobIds) return state;
  var activeIds = Object.keys(state.activeJobIds);
  if (!activeIds.length) return state;
  var authToken = token || ScriptApp.getOAuthToken();
  var remoteAll = {};
  var jobs = loadJobs_();
  var jobsById = {};
  jobs.forEach(function (j) { if (j && j.jobId) jobsById[j.jobId] = j; });
  var jobsDirty = false;
  for (var start = 0; start < activeIds.length; start += MAX_JOBS) {
    var slice = activeIds.slice(start, start + MAX_JOBS);
    var batchRes = executeRequestBatch_([{
      key: 'status',
      host: 'ocr',
      request: buildJobsStatusReq_(slice, authToken)
    }]);
    var statusResult = batchRes.status;
    if (!statusResult || statusResult.error || !statusResult.response) break;
    var code = statusResult.response.getResponseCode();
    if (code !== 200) break;
    var remoteJobs = (parseJsonSafe_(statusResult.response.getContentText()).jobs) || {};
    Object.keys(remoteJobs).forEach(function (jid) {
      var st = remoteJobs[jid];
      remoteAll[jid] = st;
      var localJob = jobsById[jid];
      if (localJob && !isTerminalStatus_(localJob.status) && st) {
        if (st.status === 'done' || st.status === 'error') {
          cacheTerminalJob_(localJob, st);
          jobsDirty = true;
        } else if (st.status === 'expired') {
          localJob.status = 'expired';
          localJob.finishedAt = Date.now();
          jobsDirty = true;
        }
      }
    });
  }
  if (jobsDirty) saveJobs_(jobs);
  return reconcileBgStateFromJobs_(jobs, remoteAll);
}

/**
 * Enqueues eligible items into the persistent chunked background queue, immediately submits the first batch
 * respecting server capacity, preserves any 503/429 backpressured items for the next trigger tick, and ensures
 * a single 1-minute time-driven trigger is registered whenever items remain queued.
 */
function enqueueAndFeedBgQueue_(eligibleItems, action, lang) {
  var emptyOut = {
    newJobs: [],
    started: 0,
    bgQueued: 0,
    totalBgQueued: 0,
    failed: 0,
    lastError: '',
    authFailed: false,
    staleLanguage: false,
    rateLimited: false,
    queueFull: false,
    triggerActive: false
  };
  if (!eligibleItems || !eligibleItems.length) return emptyOut;

  var lockRes = withUserLock_(BG_LOCK_TIMEOUT_MS, function () {
    var activeLang = lang || getUserLang_();
    var uiLang = action === 'flatten' ? getUiLang_() : null;
    var trashShortcut = action !== 'revert' && getTrashShortcut_();
    var existingQueue = loadBgQueue_();
    var existingState = loadBgState_();

    var existingKeys = {};
    existingQueue.forEach(function (q) {
      existingKeys[q.fileId + '|' + q.action] = true;
    });
    var newEntries = [];
    eligibleItems.forEach(function (it) {
      var entry = toBgQueueEntry_(it, action, activeLang, uiLang, trashShortcut);
      if (!entry.fileId) return;
      var key = entry.fileId + '|' + entry.action;
      if (existingKeys[key]) return;
      existingKeys[key] = true;
      newEntries.push(entry);
    });
    if (!newEntries.length) {
      return {
        newJobs: [],
        started: 0,
        bgQueued: 0,
        totalBgQueued: existingQueue.length,
        failed: 0,
        lastError: '',
        authFailed: false,
        staleLanguage: false,
        rateLimited: false,
        queueFull: false,
        triggerActive: !!(existingState && existingState.triggerActive)
      };
    }

    var combinedQueue = existingQueue.concat(newEntries);
    var batchEntries = combinedQueue.slice(0, BG_FEED_BATCH_SIZE);
    var tailQueue = combinedQueue.slice(BG_FEED_BATCH_SIZE);
    var batch = startJobsBatch_(batchEntries, action, activeLang);
    appendJobs_(batch.newJobs);

    if (batch.authFailed) {
      return {
        newJobs: batch.newJobs || [],
        started: batch.started,
        bgQueued: 0,
        totalBgQueued: existingQueue.length,
        failed: batch.hardFailed,
        lastError: batch.lastError,
        authFailed: true,
        staleLanguage: batch.staleLanguage,
        rateLimited: batch.rateLimited,
        queueFull: batch.queueFull,
        triggerActive: !!(existingState && existingState.triggerActive)
      };
    }

    var remainingQueue = (batch.deferredItems || []).concat(tailQueue);
    var useBgTracking = remainingQueue.length > 0 || existingQueue.length > 0 || !!existingState;
    var triggerActive = false;

    if (remainingQueue.length > 0) {
      saveBgQueue_(remainingQueue);
      triggerActive = ensureBgTrigger_();
    } else if (existingQueue.length > 0) {
      clearBgQueue_();
      deleteBgTriggers_();
    }

    if (useBgTracking) {
      var prevActiveCount = existingState && existingState.activeJobIds
        ? Object.keys(existingState.activeJobIds).length
        : 0;
      var state = (existingState && (existingQueue.length > 0 || prevActiveCount > 0))
        ? cloneBgState_(existingState)
        : {
          total: 0,
          submitted: 0,
          done: 0,
          failed: 0,
          activeJobIds: {},
          triggerActive: false,
          authFailed: false,
          lastError: ''
        };
      state.total += newEntries.length;
      state.submitted += batch.started;
      state.failed += batch.hardFailed;
      (batch.newJobs || []).forEach(function (job) {
        if (job && job.jobId) {
          state.activeJobIds[job.jobId] = {
            fileId: job.fileId,
            action: job.action,
            startedAt: job.startedAt
          };
        }
      });
      state.triggerActive = triggerActive;
      state.authFailed = false;
      if (batch.hardFailed > 0 && batch.lastError) state.lastError = batch.lastError;
      saveBgState_(state);
    }

    var newlyBgQueued = Math.max(0, remainingQueue.length - Math.max(0, existingQueue.length - batchEntries.length));
    return {
      newJobs: batch.newJobs || [],
      started: batch.started,
      bgQueued: remainingQueue.length > 0 ? Math.max(newlyBgQueued, (batch.deferredItems || []).length) : 0,
      totalBgQueued: remainingQueue.length,
      failed: batch.hardFailed,
      lastError: batch.hardFailed > 0 ? batch.lastError : '',
      authFailed: false,
      staleLanguage: batch.staleLanguage,
      rateLimited: batch.rateLimited,
      queueFull: batch.queueFull,
      triggerActive: triggerActive
    };
  });

  return lockRes.locked ? lockRes.value : emptyOut;
}

/**
 * 1-minute time-driven trigger entry point. Acquires a fresh OAuth token, reconciles active job counts,
 * feeds the next batch from the persistent background queue, preserves unsent items on 503/429 backpressure,
 * and deletes the trigger automatically once the queue is empty.
 */
function onBackgroundQueueTick() {
  var lockRes = withUserLock_(BG_LOCK_TIMEOUT_MS, function () {
    var queue = loadBgQueue_();
    var state = loadBgState_();
    if (!queue.length) {
      deleteBgTriggers_();
      if (state && state.triggerActive) {
        state.triggerActive = false;
        saveBgState_(state);
      }
      return { skipped: false, started: 0, deferred: 0, failed: 0, remaining: 0, triggerDeleted: true };
    }

    var token = ScriptApp.getOAuthToken();
    state = syncBgStateActiveJobs_(token) || state || {
      total: queue.length,
      submitted: 0,
      done: 0,
      failed: 0,
      activeJobIds: {},
      triggerActive: true,
      authFailed: false,
      lastError: ''
    };

    var batchEntries = queue.slice(0, BG_FEED_BATCH_SIZE);
    var tailQueue = queue.slice(BG_FEED_BATCH_SIZE);
    var batch = startJobsBatch_(batchEntries, batchEntries[0].action, batchEntries[0].lang, token);
    appendJobs_(batch.newJobs);

    (batch.newJobs || []).forEach(function (job) {
      if (job && job.jobId) {
        state.activeJobIds[job.jobId] = {
          fileId: job.fileId,
          action: job.action,
          startedAt: job.startedAt
        };
      }
    });
    state.submitted += batch.started;

    if (batch.authFailed) {
      var authRemaining = (batch.unsentItems || []).concat(tailQueue);
      saveBgQueue_(authRemaining);
      deleteBgTriggers_();
      state.triggerActive = false;
      state.authFailed = true;
      state.lastError = t_('err_auth');
      saveBgState_(state);
      return {
        skipped: false,
        started: batch.started,
        deferred: authRemaining.length,
        failed: 0,
        remaining: authRemaining.length,
        authFailed: true,
        triggerDeleted: true
      };
    }

    if (batch.transportError) {
      var transportRemaining = (batch.unsentItems || []).concat(tailQueue);
      saveBgQueue_(transportRemaining);
      state.triggerActive = ensureBgTrigger_();
      state.lastError = batch.lastError || t_('banner_server_unreachable');
      saveBgState_(state);
      return {
        skipped: false,
        started: batch.started,
        deferred: transportRemaining.length,
        failed: 0,
        remaining: transportRemaining.length,
        transportError: true,
        triggerDeleted: false
      };
    }

    state.failed += batch.hardFailed;
    state.authFailed = false;
    if (batch.hardFailed > 0 && batch.lastError) {
      state.lastError = batch.lastError;
    }

    var remaining = (batch.deferredItems || []).concat(tailQueue);
    var triggerDeleted = false;
    if (remaining.length > 0) {
      saveBgQueue_(remaining);
      state.triggerActive = ensureBgTrigger_();
    } else {
      clearBgQueue_();
      deleteBgTriggers_();
      state.triggerActive = false;
      triggerDeleted = true;
    }
    saveBgState_(state);
    return {
      skipped: false,
      started: batch.started,
      deferred: (batch.deferredItems || []).length,
      failed: batch.hardFailed,
      remaining: remaining.length,
      triggerDeleted: triggerDeleted
    };
  });

  if (!lockRes.locked) {
    return { skipped: true, reason: 'locked' };
  }
  return lockRes.value;
}

function buildDriveCard_(allItems, startedMessages, startedIds, remainingQueue, pendingAction, prefetchedOurResults, errorBanner, resolvedSelection, prefetchedSync) {
  allItems = allItems || [];
  startedMessages = startedMessages || [];
  startedIds = startedIds || {};
  if (remainingQueue == null) {
    var pending = loadPending_();
    remainingQueue = pending ? pending.ids : [];
    if (pendingAction == null) pendingAction = pending ? pending.action : 'replace';
  }
  pendingAction = pendingAction || 'replace';

  var input = allItems.slice();
  var hasResolvedSelection = !!(resolvedSelection && typeof resolvedSelection === 'object');
  var resolved = hasResolvedSelection ? resolvedSelection : null;
  if (resolved && resolved.authFailed) {
    return buildReauthCard_();
  }
  var shortcutIndexes = hasResolvedSelection ? [] : collectShortcutIndexes_(input);
  var baseItems = hasResolvedSelection ? resolved.items : input;

  var hasPrefetchedSync = !!(prefetchedSync && typeof prefetchedSync === 'object' && Array.isArray(prefetchedSync.jobs));
  var jobs = hasPrefetchedSync ? prefetchedSync.jobs : loadJobs_();
  var syncBanner = hasPrefetchedSync ? (prefetchedSync.banner || null) : null;
  var syncUnreachable = hasPrefetchedSync ? !!prefetchedSync.unreachable : false;
  var syncAuthFailed = hasPrefetchedSync ? Boolean(prefetchedSync.authFailed) : false;
  var syncPrep = null;
  var shouldSync = !hasPrefetchedSync && !Object.keys(startedIds).length && (
    shortcutIndexes.length
      ? (hasPendingJobForItems_(input, jobs, startedIds) || hasAnyPendingJob_(jobs))
      : hasPendingJobForItems_(baseItems, jobs, startedIds)
  );
  if (shouldSync) {
    syncPrep = prepareSyncActiveJobs_(jobs);
  }
  var willPollStatus = !!(syncPrep && syncPrep.activeIds.length > 0);
  var initialActiveFiles = activeFileActions_(syncPrep ? syncPrep.jobs : jobs);

  var ourResults = {};
  if (resolved && resolved.prefetchedOurResults) {
    Object.keys(resolved.prefetchedOurResults).forEach(function (id) {
      ourResults[id] = resolved.prefetchedOurResults[id];
    });
  }
  if (prefetchedOurResults) {
    Object.keys(prefetchedOurResults).forEach(function (id) {
      ourResults[id] = prefetchedOurResults[id];
    });
  }

  var missingIds = [];
  var missingSeen = {};
  baseItems.forEach(function (it) {
    if (!it || it.mimeType !== PDF || startedIds[it.id] || it.addonHasFileScopePermission !== true) return;
    if (Object.prototype.hasOwnProperty.call(ourResults, it.id) || missingSeen[it.id]) return;
    var blockingAction = blockingActionFor_(initialActiveFiles[it.id]);
    if (!blockingAction || willPollStatus || (syncUnreachable && blockingAction === 'replace')) {
      missingSeen[it.id] = true;
      missingIds.push(it.id);
    }
  });

  var cachedHealth = readCachedServerHealth_();
  var needHealth = !cachedHealth;
  var wave1Batch = [];
  var token = null;
  if (shortcutIndexes.length || missingIds.length || willPollStatus) {
    token = ScriptApp.getOAuthToken();
  }
  for (var si = 0; si < shortcutIndexes.length; si++) {
    wave1Batch.push({
      key: 'sc:' + si,
      host: 'drive',
      request: buildDriveShortcutReq_(input[shortcutIndexes[si]].id, token)
    });
  }
  for (var mi = 0; mi < missingIds.length; mi++) {
    wave1Batch.push({
      key: 'our:' + mi,
      host: 'drive',
      request: buildDriveOurResultReq_(missingIds[mi], token)
    });
  }
  if (willPollStatus) {
    wave1Batch.push({
      key: 'status',
      host: 'ocr',
      request: buildJobsStatusReq_(syncPrep.activeIds, token)
    });
  }
  if (needHealth) {
    wave1Batch.push({
      key: 'health',
      host: 'ocr',
      request: buildHealthReq_()
    });
  }

  var wave1Results = wave1Batch.length ? executeRequestBatch_(wave1Batch) : {};

  if (!hasResolvedSelection) {
    if (shortcutIndexes.length) {
      var scWave1ByPos = shortcutIndexes.map(function (_, pos) {
        var entryRes = wave1Results['sc:' + pos];
        return (entryRes && !entryRes.error) ? entryRes.response : null;
      });
      resolved = finishResolveSelectedItems_(input, shortcutIndexes, scWave1ByPos, token);
      if (resolved.authFailed) {
        return buildReauthCard_();
      }
      if (resolved.prefetchedOurResults) {
        Object.keys(resolved.prefetchedOurResults).forEach(function (id) {
          ourResults[id] = resolved.prefetchedOurResults[id];
        });
      }
    } else {
      resolved = finalizeResolvedSelection_(input, {}, {});
    }
  }

  for (var mo = 0; mo < missingIds.length; mo++) {
    var ourEntryRes = wave1Results['our:' + mo];
    ourResults[missingIds[mo]] = (ourEntryRes && !ourEntryRes.error) ? parseOurResultResponse_(ourEntryRes.response) : false;
  }

  if (syncPrep) {
    var sync = applySyncActiveJobsResponse_(syncPrep, willPollStatus ? wave1Results.status : null, token);
    jobs = sync.jobs;
    syncBanner = sync.banner;
    syncUnreachable = sync.unreachable;
    syncAuthFailed = Boolean(sync.authFailed);
  }

  var serverHealth = cachedHealth || parseServerHealthResponse_(
    (wave1Results.health && !wave1Results.health.error) ? wave1Results.health.response : null
  );

  var items = resolved.items;
  var queuedSet = {};
  remainingQueue.forEach(function (id) { queuedSet[id] = true; });
  var bgQueue = loadBgQueue_();
  var bgQueuedSet = {};
  bgQueue.forEach(function (entry) {
    if (entry && entry.fileId) bgQueuedSet[entry.fileId] = true;
  });
  var activeFiles = activeFileActions_(jobs);
  var latestJobs = latestJobByFile_(jobs);
  var activeJobCount = countActiveJobs_(jobs);

  ourResults = resolveOurResults_(items, activeFiles, {
    prefetched: [ourResults],
    startedIds: startedIds,
    syncUnreachable: syncUnreachable,
    token: token
  });

  var readyCount = 0, needsFlattenCount = 0, needAccessCount = 0, revertibleCount = 0, startedCount = 0, bgQueuedCount = 0, skippedCount = 0, lookupErrorCount = 0;
  var toStart = 0, toRevert = 0, toFlatten = 0;
  var runnableStart = 0, runnableFlatten = 0;
  var rows = items.map(function (it) {
    var state = classifyItem_(it, activeFiles, startedIds, ourResults, syncUnreachable);
    var activeEntry = (state === 'not_pdf' || state === 'lookup_error') ? null : activeFiles[it.id];
    var note;
    if (state === 'not_pdf') {
      note = t_('row_not_pdf');
      skippedCount++;
    } else if (state === 'lookup_error') {
      note = t_('row_shortcut_lookup_error');
      lookupErrorCount++;
    } else {
      var blockingAction = blockingActionFor_(activeEntry);
      if (state === 'started') {
        note = actionStartedLabel_(startedIds[it.id]);
        startedCount++;
      } else if (state === 'active') {
        note = blockingAction === 'revert' ? t_('row_revert_in_progress') : t_('row_ocr_in_progress');
        startedCount++;
      } else if (bgQueuedSet[it.id]) {
        note = t_('row_bg_queued');
        bgQueuedCount++;
      } else {
        var latestJob = latestJobs[it.id];
        var isFlattenRecoverable = state === 'ready'
          && !(activeEntry && activeEntry.flatten)
          && !!(latestJob
            && latestJob.status === 'error'
            && (!latestJob.action || latestJob.action === 'replace')
            && isFlattenRecoverableError_(latestJob.error));
        if (state === 'need_access') {
          note = t_('row_needs_permission');
          needAccessCount++;
        } else if (state === 'revertible') {
          note = t_('row_revertible');
          revertibleCount++;
        } else if (isFlattenRecoverable) {
          note = t_('row_ready');
          needsFlattenCount++;
        } else {
          note = t_('row_ready');
          readyCount++;
        }
        if (activeEntry && activeEntry.flatten) {
          var baseStatus = state === 'revertible' ? t_('row_ocr_done') : note;
          note = t_('row_flatten_in_progress', { base: baseStatus });
        } else {
          if (latestJob && latestJob.status === 'error') {
            var errInfo = formatJobError_(latestJob.error, latestJob.error_details);
            note = tAction_('rowLastFailed', latestJob.action, { title: escapeHtml_(errInfo.title) });
          }
        }
      }
    }
    var replaceElig = actionEligibility_(state, 'replace', activeEntry);
    if (replaceElig === 'run') {
      toStart++;
      runnableStart++;
    } else if (replaceElig === 'need_access' && !queuedSet[it.id]) {
      toStart++;
    }
    if (actionEligibility_(state, 'revert', activeEntry) === 'run') {
      toRevert++;
    }
    var flattenElig = actionEligibility_(state, 'flatten', activeEntry);
    if (flattenElig === 'run') {
      toFlatten++;
      runnableFlatten++;
    } else if (flattenElig === 'need_access' && !queuedSet[it.id]) {
      toFlatten++;
    }
    return { title: it.title, note: note };
  });

  var card = CardService.newCardBuilder()
    .setHeader(CardService.newCardHeader().setTitle(t_('app_title')).setSubtitle(t_('card_subtitle', { version: OCR_VERSION })));

  if (errorBanner) {
    card.addSection(CardService.newCardSection()
      .addWidget(CardService.newTextParagraph().setText('<b>' + escapeHtml_(errorBanner) + '</b>')));
  }

  if (syncBanner) {
    var syncBannerSection = CardService.newCardSection()
      .addWidget(CardService.newTextParagraph().setText('<b>' + escapeHtml_(syncBanner) + '</b>'));
    if (syncAuthFailed) {
      syncBannerSection.addWidget(CardService.newTextButton().setText(t_('btn_manage_permissions'))
        .setOpenLink(CardService.newOpenLink().setUrl(GOOGLE_PERMISSIONS_URL)));
    }
    syncBannerSection.addWidget(CardService.newTextButton().setText(t_('btn_refresh_status'))
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrDriveRefresh')));
    card.addSection(syncBannerSection);
  }

  if (lookupErrorCount > 0) {
    card.addSection(CardService.newCardSection()
      .addWidget(CardService.newTextParagraph().setText(
        '<b>' + escapeHtml_(plural_(lookupErrorCount, 'banner_shortcut_lookup_error_one', 'banner_shortcut_lookup_error_other')) + '</b>'
      ))
      .addWidget(CardService.newTextButton().setText(t_('btn_refresh'))
        .setOnClickAction(CardService.newAction().setFunctionName('onOcrDriveRefresh'))));
  }

  // Section 1: Selection Summary
  var summarySection = CardService.newCardSection()
    .setHeader(t_('section_selected_files', { count: items.length }));
  startedMessages.slice(0, MAX_VISIBLE_SELECTION_ROWS).forEach(function (m) {
    summarySection.addWidget(CardService.newTextParagraph().setText('<b>' + escapeHtml_(m) + '</b>'));
  });
  var summaryParts = [];
  if (readyCount) summaryParts.push(plural_(readyCount, 'summary_ready_one', 'summary_ready_other'));
  if (needsFlattenCount) summaryParts.push(plural_(needsFlattenCount, 'summary_needs_flatten_one', 'summary_needs_flatten_other'));
  if (needAccessCount) summaryParts.push(plural_(needAccessCount, 'summary_need_access_one', 'summary_need_access_other'));
  if (revertibleCount) summaryParts.push(plural_(revertibleCount, 'summary_revertible_one', 'summary_revertible_other'));
  if (startedCount) summaryParts.push(plural_(startedCount, 'summary_started_one', 'summary_started_other'));
  if (bgQueuedCount) summaryParts.push(plural_(bgQueuedCount, 'summary_bg_queued_one', 'summary_bg_queued_other'));
  if (skippedCount) summaryParts.push(plural_(skippedCount, 'summary_skipped_one', 'summary_skipped_other'));
  if (lookupErrorCount) summaryParts.push(plural_(lookupErrorCount, 'summary_lookup_error_one', 'summary_lookup_error_other'));
  summarySection.addWidget(CardService.newTextParagraph().setText(
    summaryParts.length ? summaryParts.join(', ') + '.' : t_('summary_none')
  ));
  var visibleRows = rows.slice(0, MAX_VISIBLE_SELECTION_ROWS);
  visibleRows.forEach(function (row) {
    summarySection.addWidget(CardService.newDecoratedText()
      .setText(escapeHtml_(row.title))
      .setBottomLabel(row.note)
      .setWrapText(true));
  });
  if (rows.length > MAX_VISIBLE_SELECTION_ROWS) {
    summarySection.addWidget(CardService.newTextParagraph().setText(
      t_('selection_rows_capped', { shown: MAX_VISIBLE_SELECTION_ROWS, total: items.length })
    ));
  }
  card.addSection(summarySection);

  var promoteFlatten = needsFlattenCount > 0 && toFlatten > 0;
  var freshStartCount = toStart - needsFlattenCount;
  var startInPrimary = toStart > 0 && (!promoteFlatten || freshStartCount > 0);
  var startInAdvanced = toStart > 0 && !startInPrimary;
  var flattenInAdvanced = toFlatten > 0 && !promoteFlatten;
  var showLangAboveActions = startInPrimary || promoteFlatten;
  var replaceNoticeText = (toStart + remainingQueue.length) === 1
    ? t_('replace_notice_one')
    : t_('replace_notice_other');
  var flattenHelperText = t_('flatten_helper');

  // Section 2: OCR Languages (rendered above Primary Actions only when Start OCR or promoted Flatten is in Primary Actions)
  if (showLangAboveActions) {
    card.addSection(buildLangSection_(serverHealth.languages));
  }

  // Section 3: Primary Actions
  var actionsSection = CardService.newCardSection();
  var hasActions = false;

  if (startInPrimary || (remainingQueue.length > 0 && pendingAction === 'replace')) {
    actionsSection.addWidget(CardService.newTextParagraph().setText(replaceNoticeText));
  }
  if (startInPrimary) {
    actionsSection.addWidget(CardService.newTextButton()
      .setText(t_('btn_start_ocr_count', { count: toStart }))
      .setTextButtonStyle(CardService.TextButtonStyle.FILLED)
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrStart')));
    hasActions = true;
  }
  if (promoteFlatten) {
    if (!startInPrimary) {
      actionsSection.addWidget(CardService.newTextParagraph().setText(flattenHelperText));
    }
    actionsSection.addWidget(CardService.newTextButton()
      .setText(t_('btn_flatten_count', { count: toFlatten }))
      .setTextButtonStyle(startInPrimary ? CardService.TextButtonStyle.TEXT : CardService.TextButtonStyle.FILLED)
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrFlatten')));
    hasActions = true;
  }
  if (remainingQueue.length > 0) {
    actionsSection.addWidget(CardService.newTextButton()
      .setText(t_('btn_grant_next', { count: remainingQueue.length }))
      .setTextButtonStyle(CardService.TextButtonStyle.FILLED)
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrContinue')));
    actionsSection.addWidget(CardService.newTextButton()
      .setText(t_('btn_cancel'))
      .setTextButtonStyle(CardService.TextButtonStyle.TEXT)
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrCancelQueue')));
    hasActions = true;
  }
  if (toRevert > 0) {
    actionsSection.addWidget(CardService.newTextButton()
      .setText(t_('btn_revert_count', { count: toRevert }))
      .setTextButtonStyle(CardService.TextButtonStyle.TEXT)
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrRevert')));
    hasActions = true;
  }
  if (!hasActions) {
    actionsSection.addWidget(CardService.newTextParagraph().setText(
      startedCount > 0
        ? t_('no_actions_running')
        : (lookupErrorCount > 0 ? t_('no_actions_lookup_error') : t_('no_actions_select'))
    ));
  }
  card.addSection(actionsSection);

  // Section 4: Collapsible Advanced Options
  if (flattenInAdvanced || startInAdvanced) {
    var advancedSection = CardService.newCardSection()
      .setHeader(t_('section_advanced'))
      .setCollapsible(true)
      .setNumUncollapsibleWidgets(0);
    if (flattenInAdvanced) {
      if (!showLangAboveActions) {
        advancedSection.addWidget(buildLangInput_(serverHealth.languages));
      }
      advancedSection
        .addWidget(CardService.newTextParagraph().setText(flattenHelperText))
        .addWidget(CardService.newTextButton()
          .setText(t_('btn_flatten_count', { count: toFlatten }))
          .setTextButtonStyle(CardService.TextButtonStyle.TEXT)
          .setOnClickAction(CardService.newAction().setFunctionName('onOcrFlatten')));
    }
    if (startInAdvanced) {
      advancedSection
        .addWidget(CardService.newTextParagraph().setText(replaceNoticeText))
        .addWidget(CardService.newTextButton()
          .setText(t_('btn_start_ocr_count', { count: toStart }))
          .setTextButtonStyle(CardService.TextButtonStyle.TEXT)
          .setOnClickAction(CardService.newAction().setFunctionName('onOcrStart')));
    }
    card.addSection(advancedSection);
  }

  // Fixed Footer: Status Navigation
  card.setFixedFooter(CardService.newFixedFooter()
    .setPrimaryButton(CardService.newTextButton()
      .setText(t_('btn_view_status'))
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrStatus'))));

  return card.build();
}

/** Shared card renderer that preserves any active pending permission queue unless an explicit queue is passed. */
function renderCurrentCard_(items, startedMessages, startedIds, remainingQueue, pendingAction, prefetchedOurResults, resolvedSelection) {
  items = items || [];
  if (items.length) {
    return buildDriveCard_(items, startedMessages, startedIds, remainingQueue, pendingAction, prefetchedOurResults, null, resolvedSelection);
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
  return buildDriveCard_(allItems, messages, rec.startedIds, rec.remainingQueue, rec.pendingAction, rec.prefetchedOurResults, null, rec.resolvedSelection);
}

function notify_(text) {
  return CardService.newActionResponseBuilder().setNotification(CardService.newNotification().setText(text)).build();
}

/**
 * Runs `action` on all selected PDFs the add-on can already touch (submitting the first batch immediately and
 * queuing any remaining or backpressured items into the persistent background queue). Selected PDFs without access
 * are stored in a chunked pending permission queue and requested one per click (Google Drive allows only one
 * requestFileScope dialog per user click); each granted PDF auto-starts or enqueues in onDriveItemsSelected.
 */
function runAction_(e, action) {
  var allItems = (e && e.drive && e.drive.selectedItems) || [];
  var input = allItems.slice();
  var shortcutIndexes = collectShortcutIndexes_(input);
  var formLangs = extractLangSelection_(e);
  var lang = (formLangs && formLangs.length) ? formLangs.join('+') : getUserLang_();
  var jobs = loadJobs_();
  var activeFiles = activeFileActions_(jobs);
  var needsSync = input.some(function (it) {
    if (!it || it.mimeType !== PDF) return false;
    var entry = activeFiles[it.id];
    if (!entry) return false;
    if (action === 'flatten') return !!(entry.flatten || blockingActionFor_(entry));
    return (action === 'replace' || action === 'revert') && !!blockingActionFor_(entry);
  });
  if (!needsSync && shortcutIndexes.length) {
    needsSync = Object.keys(activeFiles).some(function (fileId) {
      var entry = activeFiles[fileId];
      if (!entry) return false;
      if (action === 'flatten') return !!(entry.flatten || blockingActionFor_(entry));
      return (action === 'replace' || action === 'revert') && !!blockingActionFor_(entry);
    });
  }
  var syncPrep = needsSync ? prepareSyncActiveJobs_(jobs) : null;
  var willPollStatus = !!(syncPrep && syncPrep.activeIds.length > 0);
  var initialActiveFiles = activeFileActions_(syncPrep ? syncPrep.jobs : jobs);

  var needOurResults = (action === 'replace' || action === 'revert');
  var permittedIds = [];
  var permittedSeen = {};
  if (needOurResults) {
    input.forEach(function (it) {
      if (!it || it.mimeType !== PDF || it.addonHasFileScopePermission !== true || permittedSeen[it.id]) return;
      if (!blockingActionFor_(initialActiveFiles[it.id]) || willPollStatus) {
        permittedSeen[it.id] = true;
        permittedIds.push(it.id);
      }
    });
  }

  var wave1Batch = [];
  var token = null;
  if (shortcutIndexes.length || permittedIds.length || willPollStatus) {
    token = ScriptApp.getOAuthToken();
  }
  for (var si = 0; si < shortcutIndexes.length; si++) {
    wave1Batch.push({
      key: 'sc:' + si,
      host: 'drive',
      request: buildDriveShortcutReq_(input[shortcutIndexes[si]].id, token)
    });
  }
  for (var pi = 0; pi < permittedIds.length; pi++) {
    wave1Batch.push({
      key: 'our:' + pi,
      host: 'drive',
      request: buildDriveOurResultReq_(permittedIds[pi], token)
    });
  }
  if (willPollStatus) {
    wave1Batch.push({
      key: 'status',
      host: 'ocr',
      request: buildJobsStatusReq_(syncPrep.activeIds, token)
    });
  }
  var wave1Results = wave1Batch.length ? executeRequestBatch_(wave1Batch) : {};

  var resolved;
  if (shortcutIndexes.length) {
    var scWave1ByPos = shortcutIndexes.map(function (_, pos) {
      var entryRes = wave1Results['sc:' + pos];
      return (entryRes && !entryRes.error) ? entryRes.response : null;
    });
    resolved = finishResolveSelectedItems_(input, shortcutIndexes, scWave1ByPos, token);
  } else {
    resolved = finalizeResolvedSelection_(input, {}, {});
  }
  if (resolved.authFailed) {
    return CardService.newActionResponseBuilder()
      .setNavigation(CardService.newNavigation().pushCard(buildReauthCard_()))
      .build();
  }
  var items = resolved.items;

  var initialSync = null;
  if (syncPrep) {
    initialSync = applySyncActiveJobsResponse_(syncPrep, willPollStatus ? wave1Results.status : null, token);
    jobs = initialSync.jobs;
    activeFiles = activeFileActions_(jobs);
  }

  var counts = { started: 0, bgQueued: 0, queued: 0, skipped: 0, failed: 0, lastError: '', staleLanguage: false };
  var needAccessEntries = [];
  var wave1OurResults = {};
  for (var po = 0; po < permittedIds.length; po++) {
    var ourRes = wave1Results['our:' + po];
    wave1OurResults[permittedIds[po]] = (ourRes && !ourRes.error) ? parseOurResultResponse_(ourRes.response) : false;
  }
  var ourResults = resolveOurResults_(items, activeFiles, {
    prefetched: [resolved.prefetchedOurResults, wave1OurResults],
    shouldFetch: needOurResults,
    token: token
  });
  var eligible = [];
  items.forEach(function (it) {
    var decision = actionEligibility_(classifyItem_(it, activeFiles, null, ourResults), action, it ? activeFiles[it.id] : null);
    if (decision === 'need_access') {
      var pendingEntry = {
        id: it.id,
        title: String(it.title || '').slice(0, MAX_TITLE_LEN),
        source: it._pendingSource || 'selection'
      };
      if (it && it._shortcutId) pendingEntry.shortcutId = it._shortcutId;
      needAccessEntries.push(pendingEntry);
      return;
    }
    if (decision !== 'run') { counts.skipped++; return; }
    eligible.push(it);
  });
  var authFailed = false;
  var createdJobs = [];
  if (eligible.length) {
    var batch = enqueueAndFeedBgQueue_(eligible, action, lang);
    counts.started += batch.started;
    counts.bgQueued += batch.bgQueued || 0;
    counts.failed += batch.failed;
    if (batch.lastError) counts.lastError = batch.lastError;
    if (batch.staleLanguage) counts.staleLanguage = true;
    authFailed = batch.authFailed;
    createdJobs = batch.newJobs || [];
  }
  if (authFailed) {
    return CardService.newActionResponseBuilder()
      .setNavigation(CardService.newNavigation().pushCard(buildReauthCard_()))
      .build();
  }
  var currentJobs = createdJobs.length ? loadJobs_() : jobs;
  var mergedSync = initialSync ? mergeSyncSnapshotWithNewJobs_(initialSync, createdJobs, currentJobs) : null;
  if (needAccessEntries.length) {
    counts.queued = needAccessEntries.length;
    var batchNotice = (counts.started > 0 || counts.bgQueued > 0 || counts.failed > 0)
      ? formatBatchSummary_(action, {
        started: counts.started,
        bgQueued: counts.bgQueued,
        failed: counts.failed,
        skipped: counts.skipped,
        lastError: counts.lastError
      })
      : null;
    savePending_(needAccessEntries, action, lang, batchNotice);
    return CardService.newDriveItemsSelectedActionResponseBuilder().requestFileScope(needAccessEntries[0].id).build();
  }
  var summary = formatBatchSummary_(action, counts);
  if (counts.started > 0 || counts.bgQueued > 0) {
    var statusNotice = counts.failed > 0 ? formatBatchFailureNotice_(counts) : null;
    var freshOpts = mergedSync || buildFreshStatusOpts_(createdJobs);
    return CardService.newActionResponseBuilder()
      .setNotification(CardService.newNotification().setText(summary))
      .setNavigation(CardService.newNavigation().pushCard(buildStatusCard_(statusNotice, freshOpts)))
      .build();
  }
  if (counts.failed > 0) {
    var failureNotice = formatBatchFailureNotice_(counts);
    return CardService.newActionResponseBuilder()
      .setNotification(CardService.newNotification().setText(summary))
      .setNavigation(CardService.newNavigation().updateCard(
        buildDriveCard_(allItems, [], {}, [], action, ourResults, failureNotice, resolved, mergedSync)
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
      .setNotification(CardService.newNotification().setText(t_('notice_no_pending')))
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
      renderCurrentCard_(allItems, messages, rec.startedIds, [], rec.pendingAction, rec.prefetchedOurResults, rec.resolvedSelection)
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
    .setNotification(CardService.newNotification().setText(t_('notice_pending_cleared')))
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
    return CardService.newTextButton().setText(t_('btn_recover_flatten', { title: shortTitle }))
      .setTextButtonStyle(CardService.TextButtonStyle.FILLED)
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrRecover')
        .setParameters({ fileId: String(job.fileId), title: title, action: 'flatten', origAction: origAction }));
  }
  if (code === 'no_parents') {
    if (!job.fileId) return null;
    return CardService.newTextButton().setText(t_('btn_recover_start', { title: shortTitle }))
      .setTextButtonStyle(CardService.TextButtonStyle.FILLED)
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrRecover')
        .setParameters({ fileId: String(job.fileId), title: title, action: 'replace', origAction: origAction }));
  }
  if (code === 'drive_unreachable' || code === 'drive_error' || code === 'replace_failed' || code === 'internal' || code === 'file_changed' || code === 'ocr_timeout') {
    if (!job.fileId) return null;
    return CardService.newTextButton().setText(t_('btn_recover_retry', { title: shortTitle }))
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrRecover')
        .setParameters({ fileId: String(job.fileId), title: title, action: origAction, origAction: origAction }));
  }
  if (code === 'drive_not_found') {
    if (!job.fileId) return null;
    return CardService.newTextButton().setText(t_('btn_recover_grant', { title: shortTitle }))
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrRecover')
        .setParameters({ fileId: String(job.fileId), title: title, action: 'grant', origAction: origAction }));
  }
  if (code === 'drive_auth') {
    return CardService.newTextButton().setText(t_('btn_recover_reauth', { title: shortTitle }))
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
    lines.push(t_('status_pending_refresh'));
    return lines.join('<br>');
  }
  if (st.status === 'queued') {
    var actionLabel = getActionLabel_(st.action || job.action);
    var q = [t_('status_queued'), actionLabel];
    if (st.queue_pos) q.push(t_('status_queue_pos', { pos: st.queue_pos }));
    if (st.age_s !== undefined) q.push(formatDuration_(st.age_s));
    lines.push(q.join(' \u00b7 '));
    return lines.join('<br>');
  }
  if (st.status === 'running') {
    var stages = msg_().stages || {};
    var stageLabel = stages[st.stage] || t_('status_processing');
    if (st.stage === 'ocr' && st.pages_total > 0) {
      var done = st.pages_done || 0;
      var pct = Math.min(100, Math.round((done * 100) / st.pages_total));
      var progress = t_('status_ocr_progress', { done: done, total: st.pages_total, pct: pct });
      if (st.run_s !== undefined) progress += ' \u00b7 ' + formatDuration_(st.run_s);
      lines.push(progress);
    } else {
      var detail = stageLabel;
      if (st.run_s !== undefined) detail += ' \u00b7 ' + formatDuration_(st.run_s);
      lines.push(detail);
    }
    return lines.join('<br>');
  }
  lines.push(escapeHtml_(st.status || t_('status_processing')));
  return lines.join('<br>');
}

function formatRecentJobHtml_(job) {
  var lines = ['<b>' + escapeHtml_(job.title || 'PDF') + '</b>'];
  var relTime = formatRelativeTime_(job.finishedAt);
  var timeSuffix = relTime ? ' \u00b7 ' + relTime : '';
  if (job.status === 'done') {
    var action = job.action || 'replace';
    var doneLabels = msg_().done || {};
    var doneLabel = doneLabels[action] || t_('status_done_fallback');
    var meta = [];
    if (job.pages) meta.push(plural_(job.pages, 'meta_page_one', 'meta_page_other'));
    if (job.run_s !== undefined) meta.push(formatDuration_(job.run_s));
    if (action === 'replace') {
      if (job.rotated) meta.push(t_('meta_rotated', { deg: job.rotated }));
      if (job.split) meta.push(plural_(job.split, 'meta_split_one', 'meta_split_other'));
      if (job.upgraded) meta.push(plural_(job.upgraded, 'meta_improved_one', 'meta_improved_other'));
    }
    lines.push(escapeHtml_(doneLabel) + timeSuffix);
    if (meta.length) lines.push(escapeHtml_(meta.join(', ')));
  } else if (job.status === 'error') {
    var errInfo = formatJobError_(job.error, job.error_details, !!job.result_id);
    lines.push(t_('status_failed_prefix', { title: escapeHtml_(errInfo.title) }) + timeSuffix);
    lines.push(escapeHtml_(errInfo.detail));
  } else if (job.status === 'expired') {
    lines.push(t_('status_expired') + timeSuffix);
    lines.push(t_('status_expired_detail'));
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
  var authFailed = Boolean(sync.authFailed);
  var latestJobs = latestJobByFile_(jobs);
  var activeFiles = activeFileActions_(jobs);

  var activeJobs = [];
  var recentJobs = [];
  jobs.slice().reverse().forEach(function (j) {
    if (isTerminalStatus_(j.status)) recentJobs.push(j);
    else activeJobs.push(j);
  });

  var card = CardService.newCardBuilder()
    .setHeader(CardService.newCardHeader().setTitle(t_('status_title')).setSubtitle(t_('card_subtitle', { version: OCR_VERSION })));

  if (notice) {
    card.addSection(CardService.newCardSection()
      .addWidget(CardService.newTextParagraph().setText(escapeHtml_(notice))));
  }

  if (banner) {
    var bannerSection = CardService.newCardSection()
      .addWidget(CardService.newTextParagraph().setText('<b>' + escapeHtml_(banner) + '</b>'));
    if (authFailed) {
      bannerSection.addWidget(CardService.newTextButton().setText(t_('btn_manage_permissions'))
        .setOpenLink(CardService.newOpenLink().setUrl(GOOGLE_PERMISSIONS_URL)));
    }
    bannerSection.addWidget(CardService.newTextButton().setText(t_('btn_refresh'))
      .setOnClickAction(CardService.newAction().setFunctionName('onOcrStatusRefresh')));
    card.addSection(bannerSection);
  }

  var bgQueue = loadBgQueue_();
  var bgState = loadBgState_();
  var hasBgSummary = bgQueue.length > 0 || !!(bgState && (bgState.total > 0 || bgState.triggerActive || bgState.authFailed));

  if (hasBgSummary) {
    var queuedCount = bgQueue.length;
    var stateActiveCount = (bgState && bgState.activeJobIds) ? Object.keys(bgState.activeJobIds).length : 0;
    var runningCount = Math.max(activeJobs.length, stateActiveCount);
    var doneCount = bgState ? (bgState.done || 0) : 0;
    var failedCount = bgState ? (bgState.failed || 0) : 0;
    var bgStatusLine;
    if (bgState && bgState.authFailed) {
      bgStatusLine = t_('bg_status_paused_auth');
    } else if (queuedCount > 0 && (bgState ? bgState.triggerActive : true)) {
      bgStatusLine = t_('bg_status_active');
    } else if (queuedCount === 0 && runningCount === 0 && (doneCount > 0 || failedCount > 0)) {
      bgStatusLine = t_('bg_status_complete');
    } else {
      bgStatusLine = t_('bg_status_idle');
    }
    var bgSection = CardService.newCardSection()
      .setHeader(t_('section_bg_queue'))
      .addWidget(CardService.newTextParagraph().setText('<b>' + escapeHtml_(bgStatusLine) + '</b>'))
      .addWidget(CardService.newTextParagraph().setText(t_('bg_counts_summary', {
        queued: formatNumber_(queuedCount),
        running: formatNumber_(runningCount),
        done: formatNumber_(doneCount),
        failed: formatNumber_(failedCount)
      })));
    if (queuedCount > 0) {
      bgSection.addWidget(CardService.newTextButton()
        .setText(t_('btn_cancel_bg_queue'))
        .setTextButtonStyle(CardService.TextButtonStyle.TEXT)
        .setOnClickAction(CardService.newAction().setFunctionName('onOcrCancelBgQueue')));
    }
    card.addSection(bgSection);
  }

  if (!jobs.length && !hasBgSummary) {
    card.addSection(CardService.newCardSection()
      .addWidget(CardService.newTextParagraph().setText(
        '<b>' + t_('status_empty_title') + '</b><br>' +
        t_('status_empty_step1') + '<br>' +
        t_('status_empty_step2') + '<br>' +
        t_('status_empty_step3')
      )));
  } else if (jobs.length) {
    if (activeJobs.length) {
      var activeSection = CardService.newCardSection().setHeader(t_('section_active_jobs'));
      activeJobs.forEach(function (j) {
        activeSection.addWidget(CardService.newTextParagraph().setText(formatActiveJobHtml_(j, liveStates[j.jobId])));
      });
      activeSection.addWidget(CardService.newTextParagraph().setText(t_('active_jobs_refresh_hint')));
      card.addSection(activeSection);
    }
    if (recentJobs.length) {
      var recentSection = CardService.newCardSection().setHeader(t_('section_recent_jobs'));
      recentJobs.forEach(function (j) {
        recentSection.addWidget(CardService.newTextParagraph().setText(formatRecentJobHtml_(j)));
        if (j.status === 'error') {
          if (j.error === 'created_elsewhere' && j.result_id) {
            recentSection.addWidget(CardService.newTextButton().setText(t_('btn_open_file', { title: formatButtonFileName_(j.title) }))
              .setOpenLink(CardService.newOpenLink().setUrl('https://drive.google.com/file/d/' + encodeURIComponent(j.result_id) + '/view')));
          }
          var targetAction = recoveryActionForError_(j);
          if (canRecoverRecentJob_(j, latestJobs, activeFiles, targetAction)) {
            var recoverBtn = buildRecoveryButton_(j);
            if (recoverBtn) recentSection.addWidget(recoverBtn);
          }
        } else if (j.result_id && j.status === 'done') {
          recentSection.addWidget(CardService.newTextButton().setText(t_('btn_open_file', { title: formatButtonFileName_(j.title) }))
            .setOpenLink(CardService.newOpenLink().setUrl('https://drive.google.com/file/d/' + j.result_id + '/view')));
        } else if (j.status === 'expired' && j.fileId) {
          var expTitle = String(j.title || 'PDF');
          var expShortTitle = formatButtonFileName_(j.title);
          var expOrigAction = String(j.action || 'replace');
          recentSection.addWidget(CardService.newTextButton().setText(t_('btn_open_file', { title: expShortTitle }))
            .setOpenLink(CardService.newOpenLink().setUrl('https://drive.google.com/file/d/' + encodeURIComponent(j.fileId) + '/view')));
          if (canRecoverRecentJob_(j, latestJobs, activeFiles, expOrigAction)) {
            recentSection.addWidget(CardService.newTextButton().setText(t_('btn_recover_retry', { title: expShortTitle }))
              .setOnClickAction(CardService.newAction().setFunctionName('onOcrRecover')
                .setParameters({ fileId: String(j.fileId), title: expTitle, action: expOrigAction, origAction: expOrigAction })));
          }
        }
      });
      card.addSection(recentSection);
    }
  }

  if (jobs.length || hasBgSummary) {
    var footer = CardService.newFixedFooter()
      .setPrimaryButton(CardService.newTextButton().setText(t_('btn_refresh'))
        .setOnClickAction(CardService.newAction().setFunctionName('onOcrStatusRefresh')));
    if (recentJobs.length || (hasBgSummary && bgQueue.length === 0 && activeJobs.length === 0)) {
      footer.setSecondaryButton(CardService.newTextButton().setText(t_('btn_clear_finished'))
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
      return notify_(t_('notice_grant_in_drive'));
    }
    var origAction = p.origAction || 'replace';
    savePending_([{ id: fileId, title: String(title || 'PDF').slice(0, MAX_TITLE_LEN), source: 'recovery' }], origAction);
    return CardService.newDriveItemsSelectedActionResponseBuilder()
      .requestFileScope(fileId)
      .build();
  }
  if (!fileId) {
    return notify_(t_('notice_select_in_drive'));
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
  var bgQueue = loadBgQueue_();
  if (!bgQueue.length && !remaining.length) {
    clearBgState_();
  }
  return CardService.newActionResponseBuilder()
    .setNavigation(CardService.newNavigation().updateCard(buildStatusCard_())).build();
}

function onOcrCancelBgQueue() {
  withUserLock_(BG_LOCK_TIMEOUT_MS, function () {
    clearBgQueue_();
    deleteBgTriggers_();
    var state = loadBgState_();
    if (state) {
      state.triggerActive = false;
      var hasActive = state.activeJobIds && Object.keys(state.activeJobIds).length > 0;
      if (!hasActive && !state.done && !state.failed) {
        clearBgState_();
      } else {
        saveBgState_(state);
      }
    }
  });
  return CardService.newActionResponseBuilder()
    .setNotification(CardService.newNotification().setText(t_('notice_bg_queue_cleared')))
    .setNavigation(CardService.newNavigation().updateCard(buildStatusCard_()))
    .build();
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
