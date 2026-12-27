[English](README.md) | **Português (Brasil)**

# OCR for Drive

[![CI](https://img.shields.io/github/actions/workflow/status/luascfl/drive-ocr-addon/ci.yml?branch=main&label=CI)](https://github.com/luascfl/drive-ocr-addon/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Um complemento para o Google Drive que torna PDFs digitalizados pesquisáveis. Selecione um PDF no Drive e clique em **Iniciar OCR**: o complemento endireita páginas deitadas, executa OCR em cada folha dupla intacta, divide digitalizações de página dupla ao meio e **substitui o arquivo** pela versão pesquisável. O resultado preserva as imagens originais e adiciona uma camada invisível de texto, ficando cerca de 1% maior que o original em vez de recodificar todas as páginas. Depois disso, o botão **Reverter OCR** aparece no lugar de Iniciar OCR e restaura o arquivo original byte por byte. **Criar cópia pesquisável** gera um arquivo separado `<nome> (flatten).pdf` para permitir comparar um OCR já existente com o nosso.

**Status: fase de testes.** O complemento ainda não passou pela verificação OAuth do Google, portanto o Google exibe a tela de "aplicativo não verificado". Ele funciona na conta do próprio desenvolvedor e não está publicado no Marketplace.

## Como funciona

```
Cartão do Drive (Apps Script)   Servidor OCR (VM Oracle Always Free)
  "Iniciar OCR"  ── id do arquivo + ação + token OAuth ──►  POST /jobs   (202, retorna na hora)
                                                      │ valida token (aud + drive.file), identifica usuário
                                                      │ baixa o PDF do Drive usando o token do usuário
                                                      │ endireita páginas deitadas
                                                      │ por folha: pdftoppm → tesseract (apenas camada de texto)
                                                      │ qpdf --overlay e divisão conjunta da imagem e camada de texto
                                                      └ fixa a revisão original e substitui o arquivo
  "Reverter OCR" ── ação revert ─────────────────────────►  restaura a revisão fixada (somente se o arquivo ainda for o nosso resultado)
  "Ver status do OCR" ───────────────────────────────────►  GET /jobs/<id>   (somente o dono vê o job)
```

- O callback do cartão nunca transporta o PDF: callbacks do Apps Script têm limite de 30 s, então o complemento envia apenas o ID do arquivo e retorna em cerca de um segundo.
- Um único botão faz tudo. Se o complemento ainda não tiver acesso ao arquivo, **Iniciar OCR** abre a janela de permissão do Drive e o OCR começa automaticamente assim que você autorizar.
- Ordem das etapas, escolhida para executar as verificações mais baratas primeiro: (1) recusar um PDF que já possui texto em todas as páginas; (2) endireitar páginas deitadas (detecção de orientação do Tesseract em até 5 páginas amostradas, por voto majoritário); (3) encontrar divisões de página dupla (uma sombra escura de lombada ou uma faixa de baixa tinta com pelo menos 3% da largura, relativa à densidade de texto da página, localizada em renderização a 60 DPI); (4) executar OCR em cada folha dupla intacta; (5) sobrepor a camada de texto com `qpdf` (sem recodificar); (6) dividir a imagem e a camada de texto juntas; (7) substituir o arquivo.
- A detecção de divisão tolera granulação e sombras de dobra. Quando pelo menos três e pelo menos metade das páginas em paisagem têm uma divisão detectada, cortes ausentes ou discrepantes usam a mediana; as demais mantêm sua posição detectada. Isso assume uma digitalização uniforme de livro: documentos com layout misto podem ser divididos incorretamente. Caso contrário, apenas páginas com divisão detectada são divididas.
- **A substituição é reversível.** Antes de substituir, o servidor fixa a revisão original (`keepForever`) e grava o ID dela, o MD5 do resultado e a data em `appProperties` do arquivo. **Reverter OCR** restaura essa revisão, mas apenas enquanto o arquivo continuar exatamente igual ao nosso resultado: nenhuma edição feita após o OCR é descartada. Se não for possível fixar o original, nada é substituído.
- Travas de segurança: o arquivo mudou durante o processamento (`file_changed`), falta permissão de edição (`drive_forbidden`) ou o PDF não permite sobrepor a camada de texto sem recodificar as páginas (CropBox diferente da MediaBox) fica intacto (`overlay_unavailable`); use **Criar cópia pesquisável** nesses casos.
- **Criar cópia pesquisável** ignora qualquer texto já presente no PDF, rasteriza todas as páginas, executa o OCR novamente e grava um novo arquivo ao lado do original, somente quando o Drive confirma a pasta do original (`no_parents` caso contrário).

## Privacidade

O conteúdo do documento nunca é armazenado pelo servidor: o PDF e as páginas renderizadas ficam em um diretório temporário apenas durante a execução do job e são removidos ao final (exclusão comum, não apagamento seguro). O token do usuário permanece apenas em memória durante o job. No próprio Drive do usuário, substituir o arquivo mantém o original como versão anterior fixada (que conta na cota de armazenamento até ser revertida) e adiciona três pequenas propriedades privadas ao arquivo (`ocrPrevRev`, `ocrMd5`, `ocrAt`). Os logs registram apenas tamanhos, contagens de páginas, tempos e códigos de erro — nunca nomes de arquivo, IDs, e-mails ou texto. Veja [a política de privacidade](docs/privacy.html).

## Limites

Cada instância auto-hospedada é projetada para um único usuário, portanto não há cotas ativas ou diárias por usuário — os limites refletem a capacidade de hardware da própria instância. Por arquivo: 50 MB e um limite de páginas ajustado automaticamente (`deploy/setup.sh` detecta a quantidade de CPUs e RAM da VM OCI e ajusta `OCR_MAX_PAGES` de **60 páginas** em VMs Always Free de 1 GB até **300 páginas** em VMs de 16+ GB, `OCR_PARALLEL_BATCHES` de `1` a `4` e `OCR_QUEUE_MAX` de `5` a `20`; todos podem ser sobrescritos por variáveis de ambiente; ao executar `server/ocr_server.py` diretamente, o padrão de `OCR_MAX_PAGES` é **100** páginas e `OCR_QUEUE_MAX` é **5**). Apenas um job de OCR roda por vez enquanto os demais aguardam na fila. Medido na menor VM Oracle Always Free (1/8 OCPU, 1 GB): cerca de 15 s por página, 51 páginas em 12,6 minutos, usando cerca de 550 MB de RAM.

## Estrutura do repositório

| Caminho | Conteúdo |
|---|---|
| `addon/` | Complemento Apps Script (`Code.gs`, `appsscript.json`) e testes offline em Node (`test_addon.js`). `__OCR_URL__` é substituído automaticamente por `deploy/push-addon.sh` (ou manualmente ao colar no editor do Apps Script) |
| `deploy/` | Assistente interativo de instalação (`init-self-host.sh`), provisionamento do servidor (`setup.sh`), atualização do servidor (`update.sh`), envio do Apps Script (`push-addon.sh`) e testes offline de contrato |
| `server/` | Serviço OCR (`ocr_server.py`, apenas biblioteca padrão do Python) e seus testes |
| `scripts/` | Pipeline local, geradores de amostras sintéticas, verificação de versão e ferramentas de precisão (CER e WER) |
| `web/` | Experimento de OCR no navegador (PDF.js, Tesseract.js, pdf-lib) mantido como alternativa medida |
| `samples/` | PDFs sintéticos de amostra |
| `docs/` | Guia de instalação self-hosted ([`docs/SETUP.md`](docs/SETUP.md)), referência de configuração do servidor ([`docs/CONFIGURATION.md`](docs/CONFIGURATION.md)), guia de desenvolvimento e testes ([`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md)) e páginas HTML públicas ([`docs/index.html`](docs/index.html), [`docs/privacy.html`](docs/privacy.html)) |
| `LICENSE` | Licença MIT |

## Contexto do Stitch Loop

Requer Node.js 20+ e `@google/stitch` (`npm install -g @google/stitch`). Ative o Loop com `stitch enable loop`; configure o workspace do projeto com `stitch config set workspace <workspace-id>`. O vínculo local `.stitch.json` é ignorado pelo Git.

O utilitário de envio aceita um payload JSON na entrada padrão, valida-o primeiro com o modo dry-run do Stitch e não envia nada a menos que `--send` seja especificado.

```bash
cat <<'JSON' | scripts/stitch-context.sh create
{"dataSource":"drive-ocr-addon","description":"Descrição factual dos registros selecionados","data":{"records":[]}}
JSON
```

Para enviar após revisar a prévia, adicione `--send` depois de `create`. Para atualizar um contexto existente, use `scripts/stitch-context.sh edit <context-id> [--send]`. Para arquivos locais, valide com `stitch upload file <path> --dry-run` antes de enviar. Não envie conteúdo de documentos OCR, credenciais, tokens de acesso ou dados pessoalmente identificáveis sem seleção explícita e revisão de privacidade.

Para métricas do Drive OCR, `scripts/stitch-ocr-metrics.sh` lê apenas o journal do servidor via SSH somente leitura e envia agregados diários, nunca eventos brutos. Configure `OCR_SSH_KEY`, `OCR_SSH_HOST` e, opcionalmente, `OCR_SSH_JUMP` no `.env` ignorado pelo Git. Pré-visualize com `scripts/stitch-ocr-metrics.sh`; após revisar o payload, use `scripts/stitch-ocr-metrics.sh --send` para criar ou atualizar um contexto contínuo de 30 dias. O servidor retém até 14 dias de dados do journal, portanto o primeiro contexto começa com essa janela disponível e cresce até 30 dias por meio de atualizações diárias. Após a primeira criação bem-sucedida do contexto, instale o timer local diário das 03:30 com `scripts/install-stitch-ocr-metrics-timer.sh --install`. O estado local contém apenas agregados diários e o ID do contexto do Stitch.

## Testes e desenvolvimento

Todas as suítes de teste rodam offline, sem acesso à rede e sem conta Google, espelhando os seis jobs paralelos em [`.github/workflows/ci.yml`](.github/workflows/ci.yml).

Para uma verificação estática rápida localmente, ative o hook de pre-commit versionado e execute-o:

```bash
git config core.hooksPath .githooks
./.githooks/pre-commit
```

Para os comandos completos de testes do servidor, web, complemento, contratos de deploy, scripts, sintaxe e pre-commit, consulte **[`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md)** (em inglês).

## Instalação self-hosted (assistente guiado e guia)

Para um passo a passo completo cobrindo criação do projeto no Google Cloud, ativação da Drive API, configuração da tela de consentimento OAuth, login no `clasp`, descoberta de `OCR_ALLOWED_AUD` e solução de problemas, leia **[`docs/SETUP.md`](docs/SETUP.md)** (em inglês).

### Início rápido com o assistente interativo

Execute o assistente idempotente a partir da raiz do repositório:

```bash
./deploy/init-self-host.sh
```

O assistente verifica pré-requisitos, detecta configurações existentes em `/etc/ocr/env`, `~/.cache/ocr_host`, `~/.cache/ocr_micro_ip` e `.clasp.json`, ajuda a extrair `OCR_ALLOWED_AUD` dos logs `auth_rejected` do servidor, grava a configuração local de deploy, chama `deploy/setup.sh` e envia o complemento Apps Script via `deploy/push-addon.sh`. Executá-lo novamente preserva o `OCR_TOKEN` atual e atualiza apenas o que você alterar.

### Configurando o servidor diretamente

Em uma VM Ubuntu 24.04 limpa (com as portas TCP 80 e 443 liberadas no firewall da nuvem):

```bash
# Interativo (solicita OCR_ALLOWED_AUD se não estiver definido)
sudo ./deploy/setup.sh

# Não interativo (automação / CI / testes em contêiner)
sudo OCR_ALLOWED_AUD=<oauth-client-id> ./deploy/setup.sh
```

O `deploy/setup.sh` instala os quatro pacotes de idioma do Tesseract (`por`, `eng`, `ara`, `heb`) mais `osd`, Poppler, `qpdf`, `python3-pypdf`, um arquivo de swap de 2 GB, a unidade systemd (ajustando automaticamente `OCR_MAX_PAGES`, `OCR_PARALLEL_BATCHES` e `OCR_QUEUE_MAX` conforme CPU/RAM detectadas do host OCI, salvo sobrescrita explícita), retenção de 14 dias no journal e Caddy com HTTPS automático (`OCR_HOST` sobrescreve o padrão `<ip-com-hifens>.nip.io`). Pode ser executado novamente com segurança: preserva o `OCR_TOKEN` existente. Para contêineres ou testes offline, `SETUP_SKIP_SYSTEMD=1` e `SETUP_SKIP_CADDY=1` são suportados.

## Atualizando o servidor e o complemento implantados

Copie `.env.example` para `.env` (`chmod 600 .env`) e preencha `OCR_PUBLIC_IP`, `OCR_HOST` e `OCR_SSH_KEY` (ou exporte-os no ambiente). Execute a partir de uma release clonada:

```bash
./deploy/update.sh --check          # apenas saúde e versão
./deploy/update.sh                  # implanta apenas se o serviço estiver ocioso
./deploy/update.sh --wait 600       # aguarda até 10 minutos para os jobs terminarem
./deploy/push-addon.sh              # prepara Code.gs (substituindo __OCR_URL__) + appsscript.json e envia via clasp
```

O `deploy/update.sh` lê a configuração primeiro das variáveis de ambiente, depois de `.env` e por fim de `OCR_IP_FILE` / `OCR_HOST_FILE`. Em um terminal interativo, ele solicita valores obrigatórios ausentes e oferece salvá-los de forma idempotente em `.env` (permissão `600`); em shells não interativos, encerra imediatamente com uma mensagem clara de erro. Ele recusa reiniciar enquanto houver OCR em execução ou na fila, compila o novo arquivo Python antes de instalar, restaura o arquivo anterior se o systemd não subir e fixa a verificação pública de saúde no IP do servidor. `--dry-run` verifica as três constantes de versão sem usar a rede. Execute `./deploy/test_update.sh` para testar o script com comandos simulados de rede e SSH.

As implantações do servidor e do complemento são etapas separadas: após atualizar o servidor, execute `./deploy/push-addon.sh` (usando `clasp` com `.clasp.json` ou `CLASP_SCRIPT_ID` e `OCR_HOST`, ou `--dry-run` para pré-visualizar sem enviar). Se preferir não usar o `clasp`, você pode copiar manualmente `addon/Code.gs` (substituindo `__OCR_URL__` por `https://<seu-host>`) e `addon/appsscript.json` no editor do Apps Script como alternativa.

## Executando o servidor manualmente

```bash
cp .env.example .env
chmod 600 .env
# Edite .env com seu OCR_TOKEN, OCR_ALLOWED_AUD e ajustes opcionais, ou exporte diretamente:
OCR_TOKEN=<24+ caracteres aleatórios, protege apenas /process> \
OCR_ALLOWED_AUD=<ID do cliente OAuth do projeto Cloud do complemento> \
python3 server/ocr_server.py
```

Coloque um proxy reverso HTTPS na frente dele. Ao executar diretamente, `OCR_MAX_PAGES` tem padrão `100` (enquanto `deploy/setup.sh` ajusta automaticamente conforme a RAM do host OCI, começando em `60` em VMs de 1 GB). Tokens rejeitados são registrados como `auth_rejected` com o `aud` público e os nomes de escopo (nunca o token); extraia candidatos com `sudo journalctl -u ocr | ./deploy/init-self-host.sh --extract-aud -`.

Para a referência completa de todas as 34 variáveis de ambiente `OCR_*` do servidor e seus padrões, consulte **[`docs/CONFIGURATION.md`](docs/CONFIGURATION.md)** (em inglês; também espelhadas em [`.env.example`](.env.example)).

## Configurando o complemento

Veja [`docs/SETUP.md`](docs/SETUP.md) para o passo a passo detalhado. Em resumo:

1. Crie um projeto no Google Cloud, ative a **Google Drive API** e configure a **tela de consentimento OAuth** (Externo / Testes, adicionando sua conta como usuária de teste e os três escopos de `addon/appsscript.json`).
2. Crie um projeto no Apps Script, configure o **Script ID** copiando `.clasp.json.example` para `.clasp.json` (ou definindo `CLASP_SCRIPT_ID` em `.env` / ambiente), defina `OCR_HOST` em `.env` / ambiente e vincule ao **Número do projeto** do Google Cloud nas Configurações do Projeto.
3. Envie `addon/Code.gs` e `addon/appsscript.json` usando `./deploy/push-addon.sh` (que prepara `addon/Code.gs` substituindo `__OCR_URL__` por `https://$OCR_HOST` sem alterar sua árvore de trabalho; requer `npm install -g @google/clasp && clasp login`), ou cole manualmente no editor substituindo `__OCR_URL__` por `https://<seu-host>`.
4. Execute `authorize()` uma vez no editor do Apps Script para conceder todos os escopos, depois implante como complemento de teste (**Implantar -> Implantações de teste -> Instalar**) e abra o Drive.
5. Se `OCR_ALLOWED_AUD` ainda não estiver definido, acione **Iniciar OCR** uma vez, extraia o `aud` dos logs `auth_rejected` do servidor com `./deploy/init-self-host.sh --extract-aud -` e execute novamente `./deploy/init-self-host.sh` (ou `sudo OCR_ALLOWED_AUD=<aud> ./deploy/setup.sh`).

A versão instalada do complemento aparece abaixo do título nos cartões inicial, de arquivo selecionado e de status do job. Reabra o painel ou atualize o Drive após atualizar o script se um cartão antigo ainda estiver visível. Esse rótulo identifica o código do complemento instalado; o servidor informa sua própria versão em `/health`. Ao preparar uma release, mantenha alinhados `OCR_VERSION` em `addon/Code.gs`, `VERSION` e o `VERSION` do servidor.

Idiomas: escolha um ou mais idiomas de OCR instalados na barra lateral do Drive (português e inglês por padrão, além de árabe e hebraico). Sua seleção é salva por usuário e validada com os idiomas informados pelo servidor em `/health`.

Atalhos do Drive: em **Idioma e configurações**, você pode opcionalmente ativar **Mover atalho para a lixeira após o OCR** (desativado por padrão). Quando ativado e você executa OCR (`Iniciar OCR` ou `Criar cópia pesquisável`) em um PDF aberto por um atalho do Google Drive, o atalho é movido para a lixeira após o OCR concluir com sucesso, mantendo o PDF de destino intacto.

## Como contribuir

Contribuições são muito bem-vindas! Para propor uma correção ou melhoria:

1. **Faça um fork e crie uma branch**: Faça um fork do repositório e crie uma branch de funcionalidade ou correção a partir de `main`.
2. **Ative o hook de pre-commit**: Configure o Git uma vez por clone para que [`.githooks/pre-commit`](.githooks/pre-commit) seja executado automaticamente antes de cada commit:
   ```bash
   git config core.hooksPath .githooks
   ```
3. **Execute as suítes de teste offline**: Siga **[`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md)** para rodar localmente os testes do servidor, web, complemento, contratos de deploy, scripts e verificações estáticas (o CI exige zero testes ignorados).
4. **Abra um pull request**: Envie sua branch e abra um pull request para `main` com um resumo claro das alterações e de como elas foram verificadas. Mantenha `server/ocr_server.py` usando apenas a biblioteca padrão do Python e nunca faça commit de documentos reais de usuários.

## Licença

[MIT](LICENSE). Observe que Tesseract (Apache-2.0), Poppler (GPL) e qpdf (Apache-2.0) são programas separados chamados pelo servidor; eles não estão embutidos neste repositório.
