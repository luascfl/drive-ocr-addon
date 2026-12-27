"""Offline WCAG 2.2 accessibility regression tests for static docs pages."""

from __future__ import annotations

import json
import re
import subprocess
import unittest
from html.parser import HTMLParser
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
DOCS_PAGES = (
    REPO_ROOT / "docs" / "index.html",
    REPO_ROOT / "docs" / "privacy.html",
)
SETUP_DOC = REPO_ROOT / "docs" / "SETUP.md"
README_EN = REPO_ROOT / "README.md"
README_PT_BR = REPO_ROOT / "README.pt-BR.md"
PT_BR_REQUIRED_README_TOKENS = (
    "Iniciar OCR",
    "Reverter OCR",
    "Criar cópia pesquisável",
    "Ver status do OCR",
    "scripts/stitch-context.sh",
    "scripts/stitch-ocr-metrics.sh",
    "scripts/install-stitch-ocr-metrics-timer.sh",
)
PT_BR_FORBIDDEN_README_TOKENS = (
    "Start OCR",
    "Revert OCR",
    "Flatten and re-OCR",
    "View OCR status",
)
GITHUB_REPO_URL = "https://github.com/luascfl/drive-ocr-addon"
GITHUB_ISSUES_URL = f"{GITHUB_REPO_URL}/issues"
RETIRED_LABELS = (
    "Flatten and re-OCR",
    "Achatar e refazer OCR",
)
INTERNAL_SERVER_TOKENS = (
    "OCR_MAX_PAGES",
    "deploy/setup.sh",
    "server/ocr_server.py",
)
MIN_NON_TEXT_CONTRAST = 3.0
EXPECTED_SWITCHER_BUTTONS = {
    "en": "English",
    "pt-BR": "Português (Brasil)",
}


def _markdown_heading_counts(markdown: str) -> dict[int, int]:
    """Count ## and ### Markdown headings outside fenced code blocks."""
    counts = {2: 0, 3: 0}
    active_fence_char: str | None = None
    active_fence_len = 0

    for line in markdown.splitlines():
        stripped = line.lstrip()
        fence_match = re.match(r"^(`{3,}|~{3,})(.*)$", stripped)
        if fence_match:
            fence = fence_match.group(1)
            trailing = fence_match.group(2)
            if active_fence_char is None:
                active_fence_char = fence[0]
                active_fence_len = len(fence)
                continue
            if (
                fence[0] == active_fence_char
                and len(fence) >= active_fence_len
                and not trailing.strip()
            ):
                active_fence_char = None
                active_fence_len = 0
                continue
        if active_fence_char is not None:
            continue

        heading_match = re.match(r"^(#{2,3}) \S", line)
        if heading_match:
            counts[len(heading_match.group(1))] += 1

    return counts


def _channel_luminance(channel_8bit: int) -> float:
    srgb = channel_8bit / 255.0
    if srgb <= 0.04045:
        return srgb / 12.92
    return ((srgb + 0.055) / 1.055) ** 2.4


def relative_luminance(hex_color: str) -> float:
    cleaned = hex_color.strip().lstrip("#")
    if len(cleaned) == 3:
        cleaned = "".join(ch * 2 for ch in cleaned)
    if len(cleaned) != 6:
        raise ValueError(f"Unsupported hex color: {hex_color!r}")
    red = int(cleaned[0:2], 16)
    green = int(cleaned[2:4], 16)
    blue = int(cleaned[4:6], 16)
    return (
        0.2126 * _channel_luminance(red)
        + 0.7152 * _channel_luminance(green)
        + 0.0722 * _channel_luminance(blue)
    )


def contrast_ratio(hex_a: str, hex_b: str) -> float:
    lum_a = relative_luminance(hex_a)
    lum_b = relative_luminance(hex_b)
    lighter = max(lum_a, lum_b)
    darker = min(lum_a, lum_b)
    return (lighter + 0.05) / (darker + 0.05)


class _DocsHTMLParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.styles: list[str] = []
        self.lang_buttons: list[tuple[dict[str, str | None], str]] = []
        self.lang_block_texts: dict[str, str] = {}
        self.lang_block_links: dict[str, list[str]] = {}
        self._in_style = False
        self._style_chunks: list[str] = []
        self._in_lang_nav = False
        self._nav_depth = 0
        self._in_button = False
        self._current_button_attrs: dict[str, str | None] = {}
        self._current_button_text: list[str] = []
        self._current_lang_block: str | None = None
        self._current_lang_chunks: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attr_map = dict(attrs)
        if tag == "style":
            self._in_style = True
            self._style_chunks = []
        elif tag == "nav":
            classes = (attr_map.get("class") or "").split()
            if "lang-switch" in classes:
                self._in_lang_nav = True
                self._nav_depth = 1
            elif self._in_lang_nav:
                self._nav_depth += 1
        elif tag == "button" and self._in_lang_nav:
            self._in_button = True
            self._current_button_attrs = attr_map
            self._current_button_text = []
        elif tag == "main" and attr_map.get("data-lang-block"):
            lang_block = attr_map["data-lang-block"]
            assert lang_block is not None
            self._current_lang_block = lang_block
            self._current_lang_chunks = []
            self.lang_block_links.setdefault(lang_block, [])
        elif tag == "a" and self._current_lang_block is not None:
            href = attr_map.get("href")
            if href is not None:
                self.lang_block_links[self._current_lang_block].append(href)

    def handle_endtag(self, tag: str) -> None:
        if tag == "style" and self._in_style:
            self.styles.append("".join(self._style_chunks))
            self._in_style = False
        elif tag == "button" and self._in_button:
            text = "".join(self._current_button_text).strip()
            self.lang_buttons.append((self._current_button_attrs, text))
            self._in_button = False
        elif tag == "nav" and self._in_lang_nav:
            self._nav_depth -= 1
            if self._nav_depth == 0:
                self._in_lang_nav = False
        elif tag == "main" and self._current_lang_block is not None:
            self.lang_block_texts[self._current_lang_block] = "".join(
                self._current_lang_chunks
            )
            self._current_lang_block = None
            self._current_lang_chunks = []

    def handle_data(self, data: str) -> None:
        if self._in_style:
            self._style_chunks.append(data)
        if self._in_button:
            self._current_button_text.append(data)
        if self._current_lang_block is not None:
            self._current_lang_chunks.append(data)


def _parse_custom_properties(css_block: str) -> dict[str, str]:
    return {
        name: value.strip()
        for name, value in re.findall(r"(--[a-zA-Z0-9_-]+)\s*:\s*([^;]+);", css_block)
    }


def _extract_color_scheme_tokens(css: str) -> tuple[dict[str, str], dict[str, str]]:
    dark_media_pattern = re.compile(
        r"@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)\s*\{\s*:root\s*\{([^}]*)\}\s*\}",
        re.DOTALL,
    )
    dark_match = dark_media_pattern.search(css)
    if dark_match is None:
        raise AssertionError("Missing @media (prefers-color-scheme: dark) :root block")
    dark_tokens = _parse_custom_properties(dark_match.group(1))

    css_without_dark = dark_media_pattern.sub("", css)
    light_match = re.search(r":root\s*\{([^}]*)\}", css_without_dark, re.DOTALL)
    if light_match is None:
        raise AssertionError("Missing light-mode :root block")
    light_tokens = _parse_custom_properties(light_match.group(1))

    merged_dark = dict(light_tokens)
    merged_dark.update(dark_tokens)
    return light_tokens, merged_dark


def _extract_rule_body(css: str, selector: str) -> str:
    pattern = re.compile(rf"{re.escape(selector)}\s*\{{([^}}]*)\}}", re.DOTALL)
    match = pattern.search(css)
    if match is None:
        raise AssertionError(f"Missing CSS rule for selector: {selector}")
    return match.group(1)


class ContrastCalculationTest(unittest.TestCase):
    def test_known_wcag_contrast_ratios(self) -> None:
        self.assertLess(contrast_ratio("#dadce0", "#ffffff"), MIN_NON_TEXT_CONTRAST)
        self.assertLess(contrast_ratio("#3c4043", "#121212"), MIN_NON_TEXT_CONTRAST)
        self.assertGreaterEqual(contrast_ratio("#767676", "#ffffff"), 4.5)
        self.assertGreaterEqual(contrast_ratio("#8e918f", "#121212"), 5.8)


class DocsAccessibilityTest(unittest.TestCase):
    def test_language_switcher_buttons_declare_bcp47_lang_attributes(self) -> None:
        for page in DOCS_PAGES:
            with self.subTest(page=page.name):
                parser = _DocsHTMLParser()
                parser.feed(page.read_text(encoding="utf-8"))

                self.assertEqual(
                    len(parser.lang_buttons),
                    len(EXPECTED_SWITCHER_BUTTONS),
                    f"Expected {len(EXPECTED_SWITCHER_BUTTONS)} switcher buttons in {page.name}",
                )

                seen: dict[str, str] = {}
                for attrs, label in parser.lang_buttons:
                    data_lang = attrs.get("data-lang-btn")
                    lang_attr = attrs.get("lang")
                    self.assertIn(data_lang, EXPECTED_SWITCHER_BUTTONS)
                    self.assertEqual(
                        lang_attr,
                        data_lang,
                        f"Button {label!r} in {page.name} must set lang={data_lang!r}",
                    )
                    self.assertEqual(label, EXPECTED_SWITCHER_BUTTONS[data_lang])
                    seen[data_lang] = label

                self.assertEqual(seen, EXPECTED_SWITCHER_BUTTONS)

    def test_inactive_language_button_border_meets_wcag_non_text_contrast(self) -> None:
        for page in DOCS_PAGES:
            with self.subTest(page=page.name):
                parser = _DocsHTMLParser()
                parser.feed(page.read_text(encoding="utf-8"))
                css = "\n".join(parser.styles)

                light_tokens, dark_tokens = _extract_color_scheme_tokens(css)
                button_rule = _extract_rule_body(css, ".lang-switch button")

                border_match = re.search(
                    r"border\s*:\s*1px\s+solid\s+var\((--[a-zA-Z0-9_-]+)\)",
                    button_rule,
                )
                self.assertIsNotNone(
                    border_match,
                    f".lang-switch button in {page.name} must define a 1px solid CSS variable border",
                )
                assert border_match is not None
                border_token = border_match.group(1)

                bg_match = re.search(
                    r"background-color\s*:\s*var\((--[a-zA-Z0-9_-]+)\)",
                    button_rule,
                )
                self.assertIsNotNone(
                    bg_match,
                    f".lang-switch button in {page.name} must define a CSS variable background-color",
                )
                assert bg_match is not None
                bg_token = bg_match.group(1)

                for scheme, tokens in (("light", light_tokens), ("dark", dark_tokens)):
                    with self.subTest(scheme=scheme):
                        self.assertIn(border_token, tokens)
                        self.assertIn(bg_token, tokens)
                        ratio = contrast_ratio(tokens[border_token], tokens[bg_token])
                        self.assertGreaterEqual(
                            ratio,
                            MIN_NON_TEXT_CONTRAST,
                            (
                                f"{page.name} {scheme} mode {border_token} ({tokens[border_token]}) "
                                f"against {bg_token} ({tokens[bg_token]}) has contrast {ratio:.2f}:1 "
                                f"< {MIN_NON_TEXT_CONTRAST:.1f}:1"
                            ),
                        )

                # Ensure active state and keyboard focus indicator rules remain intact.
                active_rule = _extract_rule_body(css, '.lang-switch button[aria-pressed="true"]')
                self.assertIn("background-color", active_rule)
                focus_rule = _extract_rule_body(css, ".lang-switch button:focus-visible")
                self.assertIn("outline", focus_rule)


def _extract_inline_script(html: str) -> str:
    match = re.search(r"<script>(.*?)</script>", html, re.DOTALL)
    if match is None:
        raise AssertionError("Missing inline <script> block in docs page")
    return match.group(1)


def _run_docs_script(
    page: Path,
    *,
    search: str = "",
    initial_storage: dict[str, str] | None = None,
    click_lang: str | None = None,
) -> dict[str, object]:
    script = _extract_inline_script(page.read_text(encoding="utf-8"))
    target_link = "privacy.html" if page.name == "index.html" else "index.html"
    harness = r"""
const [scriptSrc, search, initialStorageJson, targetLink, clickLang] = process.argv.slice(1);
const storage = Object.assign({}, JSON.parse(initialStorageJson));

function makeEl(attrs) {
  const map = Object.assign({}, attrs);
  const listeners = {};
  return {
    hidden: false,
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null; },
    setAttribute(k, v) { map[k] = String(v); },
    addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
    click() { (listeners.click || []).forEach((fn) => fn()); },
    _attrs: map,
  };
}

const nav = makeEl({ 'aria-label': 'Language' });
const buttons = [
  makeEl({ 'data-lang-btn': 'en', lang: 'en', 'aria-pressed': 'true' }),
  makeEl({ 'data-lang-btn': 'pt-BR', lang: 'pt-BR', 'aria-pressed': 'false' }),
];
const blocks = [
  makeEl({ 'data-lang-block': 'en' }),
  makeEl({ 'data-lang-block': 'pt-BR' }),
];
blocks[1].hidden = true;
const docLinks = [
  makeEl({ href: targetLink, 'data-doc-link': targetLink }),
  makeEl({ href: targetLink + '?lang=pt-BR', 'data-doc-link': targetLink }),
];

global.document = {
  documentElement: { lang: 'en' },
  title: '',
  querySelector(sel) { return sel === '.lang-switch' ? nav : null; },
  querySelectorAll(sel) {
    if (sel === '[data-lang-btn]') return buttons;
    if (sel === '[data-lang-block]') return blocks;
    if (sel === 'a[data-doc-link]') return docLinks;
    return [];
  },
};
global.window = {
  location: { search },
  localStorage: {
    getItem(k) { return Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null; },
    setItem(k, v) { storage[k] = String(v); },
  },
};

eval(scriptSrc);
if (clickLang) {
  const btn = buttons.find((b) => b.getAttribute('data-lang-btn') === clickLang);
  if (btn) btn.click();
}

process.stdout.write(JSON.stringify({
  lang: global.document.documentElement.lang,
  title: global.document.title,
  navLabel: nav.getAttribute('aria-label'),
  storage,
  hrefs: docLinks.map((l) => l.getAttribute('href')),
  hidden: blocks.map((b) => ({ lang: b.getAttribute('data-lang-block'), hidden: b.hidden })),
  pressed: buttons.map((b) => ({ lang: b.getAttribute('data-lang-btn'), pressed: b.getAttribute('aria-pressed') })),
}));
"""
    proc = subprocess.run(
        [
            "node",
            "-e",
            harness,
            script,
            search,
            json.dumps(initial_storage or {}),
            target_link,
            click_lang or "",
        ],
        check=True,
        capture_output=True,
        text=True,
    )
    return json.loads(proc.stdout)


class DocsLanguageLinkTest(unittest.TestCase):
    def test_query_lang_persistence_and_cross_page_link_rewriting(self) -> None:
        for page, expected_target in (
            (REPO_ROOT / "docs" / "index.html", "privacy.html"),
            (REPO_ROOT / "docs" / "privacy.html", "index.html"),
        ):
            with self.subTest(page=page.name):
                html = page.read_text(encoding="utf-8")
                self.assertIn(f'data-doc-link="{expected_target}"', html)

                # Default: English, localStorage untouched, plain link without ?lang=
                default_state = _run_docs_script(page)
                self.assertEqual(default_state["lang"], "en")
                self.assertEqual(default_state["storage"], {})
                self.assertEqual(default_state["hrefs"], [expected_target, expected_target])

                # ?lang=pt-BR persists pt-BR in localStorage and rewrites cross-page links
                pt_state = _run_docs_script(page, search="?lang=pt-BR")
                self.assertEqual(pt_state["lang"], "pt-BR")
                self.assertEqual(pt_state["storage"], {"ocr_drive_ui_lang": "pt-BR"})
                self.assertEqual(
                    pt_state["hrefs"],
                    [f"{expected_target}?lang=pt-BR", f"{expected_target}?lang=pt-BR"],
                )

                # ?lang=en overrides saved pt-BR, persists en, and strips ?lang=pt-BR from links
                en_override = _run_docs_script(
                    page,
                    search="?lang=en",
                    initial_storage={"ocr_drive_ui_lang": "pt-BR"},
                )
                self.assertEqual(en_override["lang"], "en")
                self.assertEqual(en_override["storage"], {"ocr_drive_ui_lang": "en"})
                self.assertEqual(en_override["hrefs"], [expected_target, expected_target])

                # Invalid ?lang= does not overwrite saved preference or write localStorage
                invalid_with_saved = _run_docs_script(
                    page,
                    search="?lang=fr",
                    initial_storage={"ocr_drive_ui_lang": "pt-BR"},
                )
                self.assertEqual(invalid_with_saved["lang"], "pt-BR")
                self.assertEqual(invalid_with_saved["storage"], {"ocr_drive_ui_lang": "pt-BR"})

                invalid_empty = _run_docs_script(page, search="?lang=fr")
                self.assertEqual(invalid_empty["lang"], "en")
                self.assertEqual(invalid_empty["storage"], {})

                # Clicking language switcher buttons updates localStorage and cross-page links
                clicked_pt = _run_docs_script(page, click_lang="pt-BR")
                self.assertEqual(clicked_pt["lang"], "pt-BR")
                self.assertEqual(clicked_pt["storage"], {"ocr_drive_ui_lang": "pt-BR"})
                self.assertEqual(
                    clicked_pt["hrefs"],
                    [f"{expected_target}?lang=pt-BR", f"{expected_target}?lang=pt-BR"],
                )

                clicked_en = _run_docs_script(page, search="?lang=pt-BR", click_lang="en")
                self.assertEqual(clicked_en["lang"], "en")
                self.assertEqual(clicked_en["storage"], {"ocr_drive_ui_lang": "en"})
                self.assertEqual(clicked_en["hrefs"], [expected_target, expected_target])


class DocsCopyRegressionTest(unittest.TestCase):
    def test_retired_labels_absent_from_docs(self) -> None:
        for doc_path in (*DOCS_PAGES, SETUP_DOC):
            content = doc_path.read_text(encoding="utf-8")
            for retired_label in RETIRED_LABELS:
                with self.subTest(doc=doc_path.name, label=retired_label):
                    self.assertNotIn(
                        retired_label,
                        content,
                        f"Retired label {retired_label!r} must not appear in {doc_path.name}",
                    )

    def test_public_html_docs_hide_internal_server_settings_and_paths(self) -> None:
        for page in DOCS_PAGES:
            content = page.read_text(encoding="utf-8")
            for token in INTERNAL_SERVER_TOKENS:
                with self.subTest(page=page.name, token=token):
                    self.assertNotIn(
                        token,
                        content,
                        f"Internal server token {token!r} must not appear in {page.name}",
                    )

    def test_public_html_docs_match_live_labels_and_batch_limit(self) -> None:
        expected_labels = {
            "en": "Create searchable copy",
            "pt-BR": "Criar cópia pesquisável",
        }
        for page in DOCS_PAGES:
            parser = _DocsHTMLParser()
            parser.feed(page.read_text(encoding="utf-8"))
            self.assertEqual(
                set(parser.lang_block_texts),
                set(expected_labels),
                f"{page.name} must define en and pt-BR data-lang-block sections",
            )
            for lang, expected_label in expected_labels.items():
                with self.subTest(page=page.name, lang=lang):
                    block_text = parser.lang_block_texts[lang]
                    self.assertIn(expected_label, block_text)
                    self.assertIn("10 PDFs", block_text)

    def test_setup_doc_uses_live_searchable_copy_label(self) -> None:
        setup_text = SETUP_DOC.read_text(encoding="utf-8")
        self.assertIn("**Create searchable copy**", setup_text)

    def test_public_html_docs_link_github_support_in_both_languages(self) -> None:
        index_parser = _DocsHTMLParser()
        index_parser.feed((REPO_ROOT / "docs" / "index.html").read_text(encoding="utf-8"))
        for lang in ("en", "pt-BR"):
            with self.subTest(page="index.html", lang=lang):
                links = index_parser.lang_block_links[lang]
                self.assertIn(GITHUB_ISSUES_URL, links)
                self.assertIn(GITHUB_REPO_URL, links)

        privacy_parser = _DocsHTMLParser()
        privacy_parser.feed((REPO_ROOT / "docs" / "privacy.html").read_text(encoding="utf-8"))
        for lang in ("en", "pt-BR"):
            with self.subTest(page="privacy.html", lang=lang):
                links = privacy_parser.lang_block_links[lang]
                self.assertGreaterEqual(
                    links.count(GITHUB_ISSUES_URL),
                    2,
                    f"privacy.html ({lang}) must link GitHub issues in both contact sections",
                )

    def test_readme_pt_br_matches_english_heading_counts(self) -> None:
        en_counts = _markdown_heading_counts(README_EN.read_text(encoding="utf-8"))
        pt_br_counts = _markdown_heading_counts(README_PT_BR.read_text(encoding="utf-8"))
        self.assertGreater(en_counts[2], 0)
        self.assertGreater(en_counts[3], 0)
        self.assertEqual(
            pt_br_counts,
            en_counts,
            "README.pt-BR.md must match README.md ## and ### heading counts outside fenced code blocks",
        )

    def test_readme_pt_br_uses_localized_labels_and_stitch_scripts(self) -> None:
        content = README_PT_BR.read_text(encoding="utf-8")
        for token in PT_BR_REQUIRED_README_TOKENS:
            with self.subTest(required=token):
                self.assertIn(
                    token,
                    content,
                    f"Expected localized label or Stitch script path {token!r} in README.pt-BR.md",
                )
        for token in PT_BR_FORBIDDEN_README_TOKENS:
            with self.subTest(forbidden=token):
                self.assertNotIn(
                    token,
                    content,
                    f"English or legacy label {token!r} must not appear in README.pt-BR.md",
                )


if __name__ == "__main__":
    unittest.main()
