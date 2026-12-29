#!/usr/bin/env bash
# Shared i18n helper (en / pt-BR) for interactive deploy scripts.
# Intended to be sourced by deploy/init-self-host.sh, deploy/setup.sh,
# deploy/push-addon.sh, and deploy/update.sh.

I18N_LANG="${I18N_LANG:-en}"

# Normalize a raw locale string into 'en', 'pt-BR', or empty (fallback).
# Prints normalized value on stdout.
# Returns:
#   0 -> recognized ('en' or 'pt-BR')
#   1 -> empty or C/POSIX (caller should fall back to 'en')
#   2 -> unsupported locale
i18n_normalize_locale() {
  local raw="${1:-}"
  local norm
  # Strip charset (.UTF-8) and modifier (@euro), trim whitespace, lowercase, '_' -> '-'
  norm="${raw%%.*}"
  norm="${norm%%@*}"
  norm="$(printf '%s' "$norm" | tr -d '[:space:]' | tr '[:upper:]_' '[:lower:]-')"
  case "$norm" in
    '')
      return 1
      ;;
    c|posix)
      return 1
      ;;
    en|en-us)
      printf 'en'
      return 0
      ;;
    pt|pt-br)
      printf 'pt-BR'
      return 0
      ;;
    *)
      return 2
      ;;
  esac
}

# Resolve active UI language in strict precedence order:
#   1. explicit --lang <value> (argument $1)
#   2. OCR_UI_LANG
#   3. LC_ALL
#   4. LANG
#   5. default 'en'
# Fails with return code 2 if an explicit --lang value is unsupported.
i18n_init() {
  local explicit="${1:-}"
  local resolved=""

  if [ -n "$explicit" ]; then
    if resolved="$(i18n_normalize_locale "$explicit")"; then
      I18N_LANG="$resolved"
      return 0
    else
      echo "Unsupported language: '$explicit'. Supported values: en, pt-BR." >&2
      return 2
    fi
  fi

  local candidate=""
  for candidate in "${OCR_UI_LANG:-}" "${LC_ALL:-}" "${LANG:-}"; do
    if [ -n "$candidate" ]; then
      if resolved="$(i18n_normalize_locale "$candidate")"; then
        I18N_LANG="$resolved"
      else
        # Empty, C/POSIX, or unsupported environment locales fall back to 'en'.
        I18N_LANG="en"
      fi
      return 0
    fi
  done

  I18N_LANG="en"
  return 0
}

# Parse --lang <value> or --lang=<value> from CLI arguments.
# Args: <lang_var> <shift_var> <arg1> [arg2 ...]
# Sets <lang_var> to the parsed language and <shift_var> to the number of arguments consumed (1 or 2).
# Returns:
#   0 -> matched and parsed a non-empty language value
#   1 -> arg1 is not --lang or --lang=*
#   2 -> missing or empty value (localized error printed to stderr)
i18n_parse_lang_opt() {
  local _lang_var="$1" _shift_var="$2"
  shift 2
  printf -v "$_shift_var" '%s' 0
  case "${1:-}" in
    --lang)
      if [ "$#" -lt 2 ] || [ -z "${2:-}" ]; then
        printf '%s\n' "$(i18n_msg err_lang_missing)" >&2
        return 2
      fi
      printf -v "$_lang_var" '%s' "$2"
      printf -v "$_shift_var" '%s' 2
      return 0
      ;;
    --lang=*)
      local _val="${1#--lang=}"
      if [ -z "$_val" ]; then
        printf '%s\n' "$(i18n_msg err_lang_missing)" >&2
        return 2
      fi
      printf -v "$_lang_var" '%s' "$_val"
      printf -v "$_shift_var" '%s' 1
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

_i18n_lookup() {
  local lang="$1"
  local key="$2"
  _I18N_TMPL=""
  case "$lang:$key" in
    # --- Shared CLI / prompt messages ---
    en:err_lang_missing) _I18N_TMPL='--lang requires a value (en or pt-BR)' ;;
    pt-BR:err_lang_missing) _I18N_TMPL='--lang exige um valor (en ou pt-BR)' ;;

    en:err_unknown_option) _I18N_TMPL='unknown option: %s' ;;
    pt-BR:err_unknown_option) _I18N_TMPL='opção desconhecida: %s' ;;

    en:prompt_yn_invalid) _I18N_TMPL='Please answer y or n.' ;;
    pt-BR:prompt_yn_invalid) _I18N_TMPL='Responda com s ou n.' ;;

    en:save_env_prompt) _I18N_TMPL='Save these values to %s (mode 600)?' ;;
    pt-BR:save_env_prompt) _I18N_TMPL='Salvar estes valores em %s (modo 600)?' ;;

    # --- deploy/init-self-host.sh ---
    en:init_usage)
      _I18N_TMPL="usage: ./deploy/init-self-host.sh [options]

Interactive, idempotent setup wizard for self-hosting OCR for Drive.

Options:
  --non-interactive   Use environment variables and detected defaults without prompting
  --dry-run           Validate inputs and print planned actions without writing files or running setup/push
  --skip-server       Skip running deploy/setup.sh (configure local cache and/or push add-on only)
  --skip-addon        Skip pushing the Apps Script add-on via deploy/push-addon.sh
  --allow-dirty       Pass --allow-dirty to deploy/push-addon.sh
  --extract-aud FILE  Extract OCR_ALLOWED_AUD candidates from a log file (or '-' for stdin) and exit
  --lang LANG         UI language: en (default) or pt-BR
  -h, --help          Show this help message

Environment overrides:
  OCR_PUBLIC_IP, OCR_HOST, OCR_ALLOWED_AUD, OCR_MAX_PAGES, CLASP_SCRIPT_ID
  OCR_UI_LANG, OCR_ENV_FILE, DEPLOY_ENV_FILE, OCR_HOST_FILE, OCR_IP_FILE, CLASP_CONFIG_FILE, CLASP_BIN
  SETUP_SKIP_SYSTEMD=1, SETUP_SKIP_CADDY=1"
      ;;
    pt-BR:init_usage)
      _I18N_TMPL="uso: ./deploy/init-self-host.sh [opções]

Assistente interativo e idempotente para configurar o OCR for Drive em servidor próprio.

Opções:
  --non-interactive   Usa variáveis de ambiente e padrões detectados sem perguntar
  --dry-run           Valida entradas e exibe o plano sem gravar arquivos nem executar setup/push
  --skip-server       Pula a execução de deploy/setup.sh (configura apenas cache local e/ou complemento)
  --skip-addon        Pula o envio do complemento Apps Script via deploy/push-addon.sh
  --allow-dirty       Repassa --allow-dirty para deploy/push-addon.sh
  --extract-aud FILE  Extrai candidatos a OCR_ALLOWED_AUD de um arquivo de log (ou '-' para stdin) e sai
  --lang LANG         Idioma da interface: en (padrão) ou pt-BR
  -h, --help          Exibe esta mensagem de ajuda

Variáveis de ambiente:
  OCR_PUBLIC_IP, OCR_HOST, OCR_ALLOWED_AUD, OCR_MAX_PAGES, CLASP_SCRIPT_ID
  OCR_UI_LANG, OCR_ENV_FILE, DEPLOY_ENV_FILE, OCR_HOST_FILE, OCR_IP_FILE, CLASP_CONFIG_FILE, CLASP_BIN
  SETUP_SKIP_SYSTEMD=1, SETUP_SKIP_CADDY=1"
      ;;

    en:init_err_extract_aud_missing) _I18N_TMPL="--extract-aud requires a file path or '-' for stdin" ;;
    pt-BR:init_err_extract_aud_missing) _I18N_TMPL="--extract-aud exige o caminho de um arquivo ou '-' para stdin" ;;

    en:init_err_missing_cmd) _I18N_TMPL='missing required command: %s' ;;
    pt-BR:init_err_missing_cmd) _I18N_TMPL='comando obrigatório ausente: %s' ;;

    en:init_err_cannot_read_log) _I18N_TMPL='cannot read log file: %s' ;;
    pt-BR:init_err_cannot_read_log) _I18N_TMPL='não foi possível ler o arquivo de log: %s' ;;

    en:init_title) _I18N_TMPL='=== OCR for Drive: Self-Host Setup Wizard ===' ;;
    pt-BR:init_title) _I18N_TMPL='=== OCR for Drive: Assistente de Configuração Própria ===' ;;

    en:init_step1) _I18N_TMPL='1. Checking prerequisites' ;;
    pt-BR:init_step1) _I18N_TMPL='1. Verificando pré-requisitos' ;;

    en:init_prereq_missing) _I18N_TMPL='   [missing] %s (required)' ;;
    pt-BR:init_prereq_missing) _I18N_TMPL='   [ausente] %s (obrigatório)' ;;

    en:init_prereq_clasp_opt) _I18N_TMPL='   [optional] %s not found (install with: npm install -g @google/clasp && clasp login)' ;;
    pt-BR:init_prereq_clasp_opt) _I18N_TMPL='   [opcional] %s não encontrado (instale com: npm install -g @google/clasp && clasp login)' ;;

    en:init_prereq_ssh_opt) _I18N_TMPL='   [optional] ssh not found (needed later for deploy/update.sh)' ;;
    pt-BR:init_prereq_ssh_opt) _I18N_TMPL='   [opcional] ssh não encontrado (necessário depois para deploy/update.sh)' ;;

    en:init_step2) _I18N_TMPL='2. Detected existing configuration' ;;
    pt-BR:init_step2) _I18N_TMPL='2. Configuração existente detectada' ;;

    en:init_env_token_found) _I18N_TMPL='   - %s: existing OCR_TOKEN found (will be preserved)' ;;
    pt-BR:init_env_token_found) _I18N_TMPL='   - %s: OCR_TOKEN existente encontrado (será preservado)' ;;

    en:init_env_unreadable) _I18N_TMPL='   - %s: exists (root-readable only; deploy/setup.sh preserves existing OCR_TOKEN)' ;;
    pt-BR:init_env_unreadable) _I18N_TMPL='   - %s: existe (legível apenas como root; deploy/setup.sh preserva o OCR_TOKEN existente)' ;;

    en:init_env_not_found) _I18N_TMPL='   - %s: not found yet (deploy/setup.sh will generate OCR_TOKEN)' ;;
    pt-BR:init_env_not_found) _I18N_TMPL='   - %s: ainda não encontrado (deploy/setup.sh irá gerar OCR_TOKEN)' ;;

    en:init_detected_host) _I18N_TMPL='   - Host (%s): %s' ;;
    pt-BR:init_detected_host) _I18N_TMPL='   - Host (%s): %s' ;;

    en:init_detected_ip) _I18N_TMPL='   - Public IP (%s): %s' ;;
    pt-BR:init_detected_ip) _I18N_TMPL='   - IP público (%s): %s' ;;

    en:init_detected_script_id) _I18N_TMPL='   - Apps Script ID (%s): %s' ;;
    pt-BR:init_detected_script_id) _I18N_TMPL='   - ID do Apps Script (%s): %s' ;;

    en:init_step3) _I18N_TMPL='3. Server and host configuration' ;;
    pt-BR:init_step3) _I18N_TMPL='3. Configuração do servidor e host' ;;

    en:init_ip_hint) _I18N_TMPL='   Leave Public IP blank if you do not need OCR_PUBLIC_IP in .env for deploy/update.sh.' ;;
    pt-BR:init_ip_hint) _I18N_TMPL='   Deixe o IP público em branco se você não precisar de OCR_PUBLIC_IP no .env para deploy/update.sh.' ;;

    en:init_prompt_ip) _I18N_TMPL='Server public IPv4 (optional)' ;;
    pt-BR:init_prompt_ip) _I18N_TMPL='IPv4 público do servidor (opcional)' ;;

    en:init_err_ip) _I18N_TMPL="   Invalid IPv4 address: '%s'. Example: 203.0.113.10" ;;
    pt-BR:init_err_ip) _I18N_TMPL="   Endereço IPv4 inválido: '%s'. Exemplo: 203.0.113.10" ;;

    en:init_prompt_host) _I18N_TMPL='Public hostname for HTTPS (no https:// prefix)' ;;
    pt-BR:init_prompt_host) _I18N_TMPL='Hostname público para HTTPS (sem prefixo https://)' ;;

    en:init_err_host) _I18N_TMPL="   Invalid hostname: '%s'. Enter hostname only (for example, ocr.example.com or 203-0-113-10.nip.io)." ;;
    pt-BR:init_err_host) _I18N_TMPL="   Hostname inválido: '%s'. Informe apenas o hostname (por exemplo, ocr.example.com ou 203-0-113-10.nip.io)." ;;

    en:init_max_pages_note) _I18N_TMPL='   Note: deploy/setup.sh auto-tunes OCR_MAX_PAGES from host RAM/CPU (60 on 1 GB OCI VMs; server/ocr_server.py defaults to 100).' ;;
    pt-BR:init_max_pages_note) _I18N_TMPL='   Nota: deploy/setup.sh ajusta OCR_MAX_PAGES automaticamente conforme RAM/CPU do host (60 em VMs OCI de 1 GB; server/ocr_server.py usa 100).' ;;

    en:init_prompt_max_pages) _I18N_TMPL='Max pages per PDF (OCR_MAX_PAGES)' ;;
    pt-BR:init_prompt_max_pages) _I18N_TMPL='Máximo de páginas por PDF (OCR_MAX_PAGES)' ;;

    en:init_err_max_pages) _I18N_TMPL="   Invalid OCR_MAX_PAGES: '%s'. Enter a positive integer (for example, 60)." ;;
    pt-BR:init_err_max_pages) _I18N_TMPL="   OCR_MAX_PAGES inválido: '%s'. Informe um número inteiro positivo (por exemplo, 60)." ;;

    en:init_step4) _I18N_TMPL='4. OAuth client ID (OCR_ALLOWED_AUD)' ;;
    pt-BR:init_step4) _I18N_TMPL='4. ID do cliente OAuth (OCR_ALLOWED_AUD)' ;;

    en:init_aud_desc) _I18N_TMPL="   This is the 'aud' claim of OAuth tokens issued by your Apps Script add-on's Google Cloud project." ;;
    pt-BR:init_aud_desc) _I18N_TMPL="   Esta é a claim 'aud' dos tokens OAuth emitidos pelo projeto Google Cloud do seu complemento Apps Script." ;;

    en:init_aud_bootstrap_hint)
      _I18N_TMPL="   First-time setup: if you have not discovered your client ID yet, press Enter to use
   '%s' for initial server bootstrap, then authorize the add-on and
   re-run this wizard with the real 'aud' from auth_rejected logs (OCR_TOKEN is preserved)."
      ;;
    pt-BR:init_aud_bootstrap_hint)
      _I18N_TMPL="   Primeira configuração: se você ainda não descobriu o ID do cliente, pressione Enter para usar
   '%s' na inicialização do servidor; depois autorize o complemento e
   execute este assistente novamente com o 'aud' real dos logs auth_rejected (OCR_TOKEN é preservado)."
      ;;

    en:init_prompt_scan_logs) _I18N_TMPL="Scan server logs for 'auth_rejected' entries to discover OCR_ALLOWED_AUD?" ;;
    pt-BR:init_prompt_scan_logs) _I18N_TMPL="Procurar entradas 'auth_rejected' nos logs do servidor para descobrir OCR_ALLOWED_AUD?" ;;

    en:init_prompt_log_path) _I18N_TMPL='No auth_rejected entries found in journalctl; enter a log file path (or press Enter to skip)' ;;
    pt-BR:init_prompt_log_path) _I18N_TMPL='Nenhuma entrada auth_rejected encontrada no journalctl; informe o caminho de um arquivo de log (ou pressione Enter para pular)' ;;

    en:init_err_read_log) _I18N_TMPL='   Could not read log file: %s' ;;
    pt-BR:init_err_read_log) _I18N_TMPL='   Não foi possível ler o arquivo de log: %s' ;;

    en:init_discovered_auds) _I18N_TMPL='   Discovered candidate OCR_ALLOWED_AUD value(s):' ;;
    pt-BR:init_discovered_auds) _I18N_TMPL='   Valor(es) candidato(s) de OCR_ALLOWED_AUD descoberto(s):' ;;

    en:init_no_auds_found) _I18N_TMPL='   No auth_rejected entries found yet. You can run ./deploy/init-self-host.sh again after authorizing the add-on.' ;;
    pt-BR:init_no_auds_found) _I18N_TMPL='   Nenhuma entrada auth_rejected encontrada ainda. Você pode executar ./deploy/init-self-host.sh novamente após autorizar o complemento.' ;;

    en:init_prompt_aud) _I18N_TMPL='OCR_ALLOWED_AUD (comma-separated for multiple)' ;;
    pt-BR:init_prompt_aud) _I18N_TMPL='OCR_ALLOWED_AUD (separado por vírgula para múltiplos)' ;;

    en:init_err_aud) _I18N_TMPL="   Invalid OCR_ALLOWED_AUD: '%s'. Use letters, digits, '.', '_', '-', comma-separated for multiple." ;;
    pt-BR:init_err_aud) _I18N_TMPL="   OCR_ALLOWED_AUD inválido: '%s'. Use letras, dígitos, '.', '_', '-', separados por vírgula para múltiplos." ;;

    en:init_step5) _I18N_TMPL='5. Apps Script add-on (clasp)' ;;
    pt-BR:init_step5) _I18N_TMPL='5. Complemento Apps Script (clasp)' ;;

    en:init_clasp_hint1) _I18N_TMPL='   Find your Script ID in Apps Script: Project Settings -> IDs -> Script ID.' ;;
    pt-BR:init_clasp_hint1) _I18N_TMPL='   Encontre o Script ID no Apps Script: Configurações do projeto -> IDs -> Código do script.' ;;

    en:init_clasp_hint2) _I18N_TMPL='   Leave blank to skip writing .clasp.json and pushing the add-on.' ;;
    pt-BR:init_clasp_hint2) _I18N_TMPL='   Deixe em branco para pular a gravação de .clasp.json e o envio do complemento.' ;;

    en:init_prompt_script_id) _I18N_TMPL='Apps Script ID (CLASP_SCRIPT_ID, optional)' ;;
    pt-BR:init_prompt_script_id) _I18N_TMPL='ID do Apps Script (CLASP_SCRIPT_ID, opcional)' ;;

    en:init_err_script_id) _I18N_TMPL="   Invalid Script ID: '%s'. Use letters, digits, '_', or '-'." ;;
    pt-BR:init_err_script_id) _I18N_TMPL="   Script ID inválido: '%s'. Use letras, dígitos, '_' ou '-'." ;;

    en:init_plan_title) _I18N_TMPL='=== Setup Plan ===' ;;
    pt-BR:init_plan_title) _I18N_TMPL='=== Plano de Configuração ===' ;;

    en:init_plan_host) _I18N_TMPL='  Public host:      %s (URL: https://%s)' ;;
    pt-BR:init_plan_host) _I18N_TMPL='  Host público:     %s (URL: https://%s)' ;;

    en:init_plan_ip) _I18N_TMPL='  Public IP:        %s' ;;
    pt-BR:init_plan_ip) _I18N_TMPL='  IP público:       %s' ;;

    en:init_plan_server_run) _I18N_TMPL='  Server setup:     run %s (OCR_MAX_PAGES=%s, OCR_ALLOWED_AUD=%s)' ;;
    pt-BR:init_plan_server_run) _I18N_TMPL='  Servidor:         executar %s (OCR_MAX_PAGES=%s, OCR_ALLOWED_AUD=%s)' ;;

    en:init_plan_token_preserve) _I18N_TMPL='  OCR_TOKEN:        preserve existing value in %s' ;;
    pt-BR:init_plan_token_preserve) _I18N_TMPL='  OCR_TOKEN:        preservar valor existente em %s' ;;

    en:init_plan_token_generate) _I18N_TMPL='  OCR_TOKEN:        generate new token in %s' ;;
    pt-BR:init_plan_token_generate) _I18N_TMPL='  OCR_TOKEN:        gerar novo token em %s' ;;

    en:init_plan_server_skip) _I18N_TMPL='  Server setup:     skipped (--skip-server)' ;;
    pt-BR:init_plan_server_skip) _I18N_TMPL='  Servidor:         ignorado (--skip-server)' ;;

    en:init_plan_deploy_env) _I18N_TMPL='  Local deploy env: write %s (%s; mode 600)' ;;
    pt-BR:init_plan_deploy_env) _I18N_TMPL='  Env de deploy:    gravar %s (%s; modo 600)' ;;

    en:init_plan_cache_host) _I18N_TMPL='  Local cache:      write %s' ;;
    pt-BR:init_plan_cache_host) _I18N_TMPL='  Cache local:      gravar %s' ;;

    en:init_plan_cache_ip) _I18N_TMPL='                    write %s' ;;
    pt-BR:init_plan_cache_ip) _I18N_TMPL='                    gravar %s' ;;

    en:init_plan_addon_write) _I18N_TMPL='  Apps Script:      write %s (scriptId: %s)' ;;
    pt-BR:init_plan_addon_write) _I18N_TMPL='  Apps Script:      gravar %s (scriptId: %s)' ;;

    en:init_plan_addon_push) _I18N_TMPL='                    run %s' ;;
    pt-BR:init_plan_addon_push) _I18N_TMPL='                    executar %s' ;;

    en:init_plan_addon_noclisp) _I18N_TMPL='                    clasp not installed (will write .clasp.json and print push instructions)' ;;
    pt-BR:init_plan_addon_noclisp) _I18N_TMPL='                    clasp não instalado (gravará .clasp.json e exibirá instruções de envio)' ;;

    en:init_plan_addon_skip) _I18N_TMPL='  Apps Script:      skipped' ;;
    pt-BR:init_plan_addon_skip) _I18N_TMPL='  Apps Script:      ignorado' ;;

    en:init_dry_run_done) _I18N_TMPL='Dry run complete. No files were written and no setup or push commands were executed.' ;;
    pt-BR:init_dry_run_done) _I18N_TMPL='Simulação concluída. Nenhum arquivo foi gravado e nenhum comando de setup ou push foi executado.' ;;

    en:init_prompt_apply) _I18N_TMPL='Apply these settings now?' ;;
    pt-BR:init_prompt_apply) _I18N_TMPL='Aplicar estas configurações agora?' ;;

    en:init_cancelled) _I18N_TMPL='Setup cancelled. No files were modified.' ;;
    pt-BR:init_cancelled) _I18N_TMPL='Configuração cancelada. Nenhum arquivo foi modificado.' ;;

    en:init_wrote_file) _I18N_TMPL='Wrote %s' ;;
    pt-BR:init_wrote_file) _I18N_TMPL='Gravado %s' ;;

    en:init_wrote_env) _I18N_TMPL='Wrote %s (mode 600)' ;;
    pt-BR:init_wrote_env) _I18N_TMPL='Gravado %s (modo 600)' ;;

    en:init_running_setup) _I18N_TMPL='=== Running server setup ===' ;;
    pt-BR:init_running_setup) _I18N_TMPL='=== Executando configuração do servidor ===' ;;

    en:init_pushing_addon) _I18N_TMPL='=== Pushing Apps Script add-on ===' ;;
    pt-BR:init_pushing_addon) _I18N_TMPL='=== Enviando complemento Apps Script ===' ;;

    en:init_skip_clasp_1) _I18N_TMPL="Skipping clasp push because '%s' is not installed." ;;
    pt-BR:init_skip_clasp_1) _I18N_TMPL="Pulando clasp push porque '%s' não está instalado." ;;

    en:init_skip_clasp_2) _I18N_TMPL='After installing and logging into clasp (npm install -g @google/clasp && clasp login), run:' ;;
    pt-BR:init_skip_clasp_2) _I18N_TMPL='Após instalar e fazer login no clasp (npm install -g @google/clasp && clasp login), execute:' ;;

    en:init_skip_clasp_3) _I18N_TMPL='Or see docs/SETUP.md for the manual copy-paste fallback.' ;;
    pt-BR:init_skip_clasp_3) _I18N_TMPL='Ou consulte docs/SETUP.md para a alternativa manual de copiar e colar.' ;;

    en:init_next_title) _I18N_TMPL='=== Next Steps ===' ;;
    pt-BR:init_next_title) _I18N_TMPL='=== Próximos Passos ===' ;;

    en:init_next_1) _I18N_TMPL='1. Verify the server health endpoint:' ;;
    pt-BR:init_next_1) _I18N_TMPL='1. Verifique o endpoint de saúde do servidor:' ;;

    en:init_next_2) _I18N_TMPL='2. In Apps Script, link the project to your Google Cloud project and run authorize() once.' ;;
    pt-BR:init_next_2) _I18N_TMPL='2. No Apps Script, vincule o projeto ao seu projeto Google Cloud e execute authorize() uma vez.' ;;

    en:init_next_3) _I18N_TMPL='3. Deploy as a test add-on in Apps Script, open Google Drive, and test Start OCR on a scanned PDF.' ;;
    pt-BR:init_next_3) _I18N_TMPL='3. Implante como complemento de teste no Apps Script, abra o Google Drive e teste Iniciar OCR em um PDF escaneado.' ;;

    en:init_next_4) _I18N_TMPL='4. Full guide and troubleshooting: docs/SETUP.md' ;;
    pt-BR:init_next_4) _I18N_TMPL='4. Guia completo e solução de problemas: docs/SETUP.md' ;;

    en:init_next_4_bootstrap)
      _I18N_TMPL="4. Bootstrap OAuth reminder: OCR_ALLOWED_AUD is set to '%s'.
   After authorizing and testing the add-on, extract your real 'aud' from auth_rejected logs:
     sudo journalctl -u ocr -n 200 --no-pager | ./deploy/init-self-host.sh --extract-aud -
   Then re-run the wizard to save the real OCR_ALLOWED_AUD (OCR_TOKEN is preserved):
     ./deploy/init-self-host.sh --skip-addon
5. Full guide and troubleshooting: docs/SETUP.md"
      ;;
    pt-BR:init_next_4_bootstrap)
      _I18N_TMPL="4. Lembrete de bootstrap OAuth: OCR_ALLOWED_AUD está definido como '%s'.
   Após autorizar e testar o complemento, extraia o 'aud' real dos logs auth_rejected:
     sudo journalctl -u ocr -n 200 --no-pager | ./deploy/init-self-host.sh --extract-aud -
   Depois execute o assistente novamente para salvar o OCR_ALLOWED_AUD real (OCR_TOKEN é preservado):
     ./deploy/init-self-host.sh --skip-addon
5. Guia completo e solução de problemas: docs/SETUP.md"
      ;;

    # --- deploy/setup.sh ---
    en:setup_aud_intro)
      _I18N_TMPL='OCR_ALLOWED_AUD is not set.
Enter the OAuth 2.0 client ID (the "aud" claim) of your Apps Script add-on'\''s Google Cloud project.
You can provide multiple client IDs separated by commas.
Tip: If you do not have it yet, check server logs for "auth_rejected" after authorizing the add-on,
or run ./deploy/init-self-host.sh to discover it from logs.'
      ;;
    pt-BR:setup_aud_intro)
      _I18N_TMPL='OCR_ALLOWED_AUD não está definido.
Informe o ID do cliente OAuth 2.0 (a claim "aud") do projeto Google Cloud do seu complemento Apps Script.
Você pode informar vários IDs de cliente separados por vírgula.
Dica: se você ainda não tiver esse valor, verifique "auth_rejected" nos logs do servidor após autorizar o complemento,
ou execute ./deploy/init-self-host.sh para descobri-lo a partir dos logs.'
      ;;

    en:setup_aud_aborted) _I18N_TMPL='Aborted: OCR_ALLOWED_AUD is required.' ;;
    pt-BR:setup_aud_aborted) _I18N_TMPL='Cancelado: OCR_ALLOWED_AUD é obrigatório.' ;;

    en:setup_aud_invalid) _I18N_TMPL="Invalid OCR_ALLOWED_AUD. Use a non-empty OAuth client ID (letters, digits, '.', '_', '-', comma-separated for multiple)." ;;
    pt-BR:setup_aud_invalid) _I18N_TMPL="OCR_ALLOWED_AUD inválido. Informe um ID de cliente OAuth não vazio (letras, dígitos, '.', '_', '-', separados por vírgula para múltiplos)." ;;

    # --- deploy/push-addon.sh ---
    en:push_usage)
      _I18N_TMPL="usage: ./deploy/push-addon.sh [--dry-run] [--allow-dirty] [--lang LANG]

  --dry-run       validate release files and stage contents without calling clasp
  --allow-dirty   allow pushing from a dirty git working tree (prints a warning)
  --lang LANG     UI language: en (default) or pt-BR"
      ;;
    pt-BR:push_usage)
      _I18N_TMPL="uso: ./deploy/push-addon.sh [--dry-run] [--allow-dirty] [--lang LANG]

  --dry-run       valida os arquivos de release e prepara o staging sem chamar o clasp
  --allow-dirty   permite enviar a partir de uma árvore git com alterações não commitadas (exibe aviso)
  --lang LANG     idioma da interface: en (padrão) ou pt-BR"
      ;;

    en:push_prompt_host) _I18N_TMPL='Public HTTPS hostname (OCR_HOST): ' ;;
    pt-BR:push_prompt_host) _I18N_TMPL='Hostname HTTPS público (OCR_HOST): ' ;;

    en:push_prompt_script_id) _I18N_TMPL='Apps Script project ID (CLASP_SCRIPT_ID): ' ;;
    pt-BR:push_prompt_script_id) _I18N_TMPL='ID do projeto Apps Script (CLASP_SCRIPT_ID): ' ;;

    en:push_saved_env) _I18N_TMPL='Saved add-on configuration to %s (mode 600).' ;;
    pt-BR:push_saved_env) _I18N_TMPL='Configuração do complemento salva em %s (modo 600).' ;;

    # --- deploy/update.sh ---
    en:update_usage)
      _I18N_TMPL="usage: ./deploy/update.sh [--check] [--dry-run] [--wait SECONDS] [--allow-dirty] [--lang LANG]

  --check          inspect the release and server health; never uploads or restarts
  --dry-run        validate local release files and print the deployment plan; no network action
  --wait SECONDS   wait up to SECONDS for busy=false and queued=0 before deploying (default: fail immediately)
  --allow-dirty    allow deploying from a dirty git working tree (prints a warning)
  --lang LANG      UI language: en (default) or pt-BR"
      ;;
    pt-BR:update_usage)
      _I18N_TMPL="uso: ./deploy/update.sh [--check] [--dry-run] [--wait SECONDS] [--allow-dirty] [--lang LANG]

  --check          inspeciona o release e a saúde do servidor; nunca faz upload nem reinicia
  --dry-run        valida os arquivos locais e exibe o plano de deploy; sem ações de rede
  --wait SECONDS   aguarda até SECONDS por busy=false e queued=0 antes de implantar (padrão: falha imediata)
  --allow-dirty    permite implantar a partir de uma árvore git com alterações não commitadas (exibe aviso)
  --lang LANG      idioma da interface: en (padrão) ou pt-BR"
      ;;

    en:update_prompt_ip) _I18N_TMPL='Public server IP (OCR_PUBLIC_IP): ' ;;
    pt-BR:update_prompt_ip) _I18N_TMPL='IP público do servidor (OCR_PUBLIC_IP): ' ;;

    en:update_prompt_host_default) _I18N_TMPL='Public HTTPS hostname (OCR_HOST) [%s]: ' ;;
    pt-BR:update_prompt_host_default) _I18N_TMPL='Hostname HTTPS público (OCR_HOST) [%s]: ' ;;

    en:update_prompt_host) _I18N_TMPL='Public HTTPS hostname (OCR_HOST): ' ;;
    pt-BR:update_prompt_host) _I18N_TMPL='Hostname HTTPS público (OCR_HOST): ' ;;

    en:update_prompt_ssh_key) _I18N_TMPL='SSH private key path (OCR_SSH_KEY) [%s]: ' ;;
    pt-BR:update_prompt_ssh_key) _I18N_TMPL='Caminho da chave privada SSH (OCR_SSH_KEY) [%s]: ' ;;

    en:update_saved_env) _I18N_TMPL='Saved deploy configuration to %s (mode 600).' ;;
    pt-BR:update_saved_env) _I18N_TMPL='Configuração de deploy salva em %s (modo 600).' ;;
  esac
}

# Print a localized message by key, optionally formatting with printf args.
i18n_msg() {
  local key="$1"
  shift
  _I18N_TMPL=""
  _i18n_lookup "${I18N_LANG:-en}" "$key"
  if [ -z "$_I18N_TMPL" ] && [ "${I18N_LANG:-en}" != "en" ]; then
    _i18n_lookup "en" "$key"
  fi
  if [ "$#" -gt 0 ]; then
    # shellcheck disable=SC2059
    printf "$_I18N_TMPL" "$@"
  else
    printf '%s' "$_I18N_TMPL"
  fi
}

# Localized yes/no prompt.
# Args: <label> <default_ans ('y' or 'n')>
# Returns 0 for yes, 1 for no (or EOF).
prompt_yes_no() {
  local label="$1"
  local default_ans="$2" # y or n
  local suffix=""
  if [ "${I18N_LANG:-en}" = "pt-BR" ]; then
    if [ "$default_ans" = "y" ]; then
      suffix="[S/n]"
    else
      suffix="[s/N]"
    fi
  else
    if [ "$default_ans" = "y" ]; then
      suffix="[Y/n]"
    else
      suffix="[y/N]"
    fi
  fi

  while :; do
    printf '%s %s: ' "$label" "$suffix" >&2
    local reply=""
    if ! IFS= read -r reply; then
      echo >&2
      return 1
    fi
    reply="${reply//Ã/ã}"
    reply="$(printf '%s' "$reply" | tr -d '\r' | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
    [ -z "$reply" ] && reply="$default_ans"
    if [ "${I18N_LANG:-en}" = "pt-BR" ]; then
      case "$reply" in
        s|sim|y|yes) return 0 ;;
        n|nao|não|no) return 1 ;;
        *) printf '%s\n' "$(i18n_msg prompt_yn_invalid)" >&2 ;;
      esac
    else
      case "$reply" in
        y|yes) return 0 ;;
        n|no) return 1 ;;
        *) printf '%s\n' "$(i18n_msg prompt_yn_invalid)" >&2 ;;
      esac
    fi
  done
}
