"""Offline WCAG 2.2 accessibility regression tests for static docs pages."""

from __future__ import annotations

import re
import unittest
from html.parser import HTMLParser
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
DOCS_PAGES = (
    REPO_ROOT / "docs" / "index.html",
    REPO_ROOT / "docs" / "privacy.html",
)
MIN_NON_TEXT_CONTRAST = 3.0
EXPECTED_SWITCHER_BUTTONS = {
    "en": "English",
    "pt-BR": "Português (Brasil)",
}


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
        self._in_style = False
        self._style_chunks: list[str] = []
        self._in_lang_nav = False
        self._nav_depth = 0
        self._in_button = False
        self._current_button_attrs: dict[str, str | None] = {}
        self._current_button_text: list[str] = []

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

    def handle_data(self, data: str) -> None:
        if self._in_style:
            self._style_chunks.append(data)
        if self._in_button:
            self._current_button_text.append(data)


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


if __name__ == "__main__":
    unittest.main()
