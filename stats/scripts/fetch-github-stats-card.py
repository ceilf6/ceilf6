#!/usr/bin/env python3
"""Fetch the upstream GitHub stats SVG, sanitize it, rewrite theme variables, and add the S badge."""

import argparse
import os
import re
import sys
import xml.etree.ElementTree as ElementTree
from datetime import datetime, timezone
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.request import Request, urlopen


SVG_NS = "http://www.w3.org/2000/svg"
ElementTree.register_namespace("", SVG_NS)

DEFAULT_URL = (
    "https://github-profile-summary-cards.vercel.app/api/cards/stats?"
    "username=ceilf6&theme=tokyonight"
)
DEFAULT_OUTPUT = Path(__file__).resolve().parents[2] / "assets" / "github-stats-card.svg"
RIGHT_SIDE_TRANSFORM = "translate(220,20)"
LEFT_SIDE_TRANSFORM = "translate(30,20)"
EXPECTED_LABELS = (
    "Total Stars:",
    "Total PRs:",
    "Total Issues:",
    "Contributed to:",
)
# Upstream renders the commits row either per calendar year or as an all-time total.
COMMITS_LABELS = (
    f"{datetime.now(timezone.utc).year} Commits:",
    "Total Commits:",
)
OUTPUT_TITLE = "ceilf6's Github Stats"
OUTPUT_TITLE_STYLE = "font-size: 18px; fill: var(--rc-title, #70a5fd);"
DEFAULT_SCOPED_STYLE = (
    '.rc-card text, .rc-card tspan { font-family: \'Segoe UI\', Ubuntu, "Helvetica Neue", Sans-Serif; }'
)

COLOR_TOKEN_MAP = {
    "#1a1b27": "var(--rc-bg, #1a1b27)",
    "#70a5fd": "var(--rc-title, #70a5fd)",
    "#bf91f3": "var(--rc-icon, #bf91f3)",
    "#38bdae": "var(--rc-text, #38bdae)",
    "#ffffff": "var(--rc-badge-fg, #ffffff)",
    "#fff": "var(--rc-badge-fg, #ffffff)",
}

ALLOWED_ELEMENTS_AND_ATTRS = {
    "svg": frozenset({"width", "height", "viewBox", "class"}),
    "style": frozenset(),
    "g": frozenset({"class", "transform", "width", "height", "style", "fill", "stroke", "fill-rule", "opacity"}),
    "rect": frozenset({
        "x", "y", "rx", "ry", "width", "height", "class", "transform",
        "style", "fill", "stroke", "stroke-width", "stroke-opacity", "fill-opacity", "opacity",
    }),
    "path": frozenset({
        "d", "fill-rule", "clip-rule", "class", "transform",
        "style", "fill", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin",
        "stroke-opacity", "fill-opacity", "opacity",
    }),
    "circle": frozenset({
        "cx", "cy", "r", "class", "transform",
        "style", "fill", "stroke", "stroke-width", "stroke-opacity", "fill-opacity", "opacity",
    }),
    "text": frozenset({
        "x", "y", "dx", "dy", "text-anchor", "alignment-baseline", "dominant-baseline",
        "class", "transform", "style", "fill", "stroke", "font-size", "font-weight", "font-family", "opacity",
    }),
    "tspan": frozenset({
        "x", "y", "dx", "dy", "text-anchor", "alignment-baseline", "dominant-baseline",
        "class", "style", "fill", "stroke", "font-size", "font-weight", "font-family", "opacity",
    }),
}

ALLOWED_INLINE_STYLE_PROPS = frozenset({
    "--gpsc-i",
    "font-size",
    "font-family",
    "font-weight",
    "fill",
    "stroke",
    "opacity",
    "fill-opacity",
    "stroke-opacity",
    "stroke-width",
})

ALLOWED_SHEET_STYLE_PROPS = frozenset({
    "font-family",
    "font-size",
    "font-weight",
    "opacity",
})

FORBIDDEN_VALUE_RE = re.compile(r"(?:url\s*\(|expression\s*\(|javascript:|data:|@import|[<>])", re.IGNORECASE)
ALREADY_THEMED_COLOR_RE = re.compile(
    r"^var\(--rc-(?:bg|title|icon|text|badge-fg),\s*#[0-9a-fA-F]{3,6}\)$"
)
SAFE_HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{3,6}$")
SAFE_SELECTOR_CHAR_RE = re.compile(r"^[A-Za-z0-9_.*#:\-\s>+~]+$")


def local_name(tag):
    return tag.rsplit("}", 1)[-1]


def qualified_tag(root, name):
    if root.tag.startswith("{"):
        return f"{root.tag.split('}', 1)[0]}}}{name}"
    return name


def register_default_namespace(root):
    if root.tag.startswith("{"):
        ElementTree.register_namespace("", root.tag[1:].split("}", 1)[0])
    else:
        ElementTree.register_namespace("", SVG_NS)


def load_source(input_path, url):
    if input_path is not None:
        return input_path.read_bytes()

    request = Request(url, headers={"User-Agent": "ceilf6-github-stats-card"})
    with urlopen(request, timeout=30) as response:
        return response.read()


def find_right_side_group(root):
    matches = []
    for parent in root.iter():
        for child in parent:
            if local_name(child.tag) == "g" and child.get("transform") == RIGHT_SIDE_TRANSFORM:
                matches.append((parent, child))
    if len(matches) != 1:
        raise ValueError("Could not find the expected right-side group")
    return matches[0]


def text_values(element):
    return {
        "".join(child.itertext()).strip()
        for child in element.iter()
        if local_name(child.tag) == "text"
    }


def validate_card(root):
    if local_name(root.tag) != "svg":
        raise ValueError("Upstream card root is not an SVG")

    dimensions = (root.get("width"), root.get("height"), root.get("viewBox"))
    if dimensions != ("340", "200", "0 0 340 200"):
        raise ValueError("Upstream card dimensions do not match the expected 340x200 layout")

    title_matches = [
        element
        for element in root.iter()
        if local_name(element.tag) == "text" and "".join(element.itertext()).strip() == "Stats"
    ]
    if len(title_matches) != 1:
        raise ValueError("Upstream card title does not match the expected Stats title")

    label_groups = [
        element
        for element in root.iter()
        if local_name(element.tag) == "g" and element.get("transform") == LEFT_SIDE_TRANSFORM
    ]
    labels = text_values(label_groups[0]) if len(label_groups) == 1 else set()
    if not set(EXPECTED_LABELS).issubset(labels) or labels.isdisjoint(COMMITS_LABELS):
        raise ValueError("Upstream card field labels do not match the expected stats layout")

    parent, target = find_right_side_group(root)
    if list(parent)[-1] is not target:
        raise ValueError("Upstream card right-side group is not the final group")
    return title_matches[0], parent, target


def replace_title(title):
    title.text = OUTPUT_TITLE
    title.set("style", OUTPUT_TITLE_STYLE)


def replace_right_side_group(root, parent, target):
    replacement = ElementTree.Element(
        qualified_tag(root, "g"), {"transform": RIGHT_SIDE_TRANSFORM}
    )
    ElementTree.SubElement(
        replacement,
        qualified_tag(root, "circle"),
        {
            "cx": "48",
            "cy": "48",
            "r": "40",
            "fill": "none",
            "stroke-width": "6",
            "style": "stroke: var(--rc-icon, #bf91f3);",
        },
    )
    badge_text = ElementTree.SubElement(
        replacement,
        qualified_tag(root, "text"),
        {
            # Center the badge glyph on the ring's exact geometric center (cx=48, cy=48).
            # We borrow github-readme-stats' rendering technique -- 800-weight Segoe UI,
            # plus BOTH alignment-baseline and dominant-baseline (different SVG renderers,
            # GitHub's included, honor different ones) -- but NOT its anchor coordinates:
            # grs anchors the letter at (x=-5, y=3) against a ring centered at (cx=-10,
            # cy=8), i.e. +5 right / -5 up from center, which is visibly off at this
            # circle size. text-anchor=middle + both central baselines put the glyph's
            # optical center on (48, 48) with no manual nudges, so it cannot drift.
            "x": "48",
            "y": "48",
            "text-anchor": "middle",
            "alignment-baseline": "central",
            "dominant-baseline": "central",
            "style": "font-family: 'Segoe UI', Ubuntu, Sans-Serif; font-size: 24px; font-weight: 800; fill: var(--rc-badge-fg, #ffffff);",
        },
    )
    badge_text.text = "S"

    parent.insert(list(parent).index(target), replacement)
    parent.remove(target)


def rewrite_color_value(raw_val):
    val = raw_val.strip()
    lower = val.lower()
    if lower == "none":
        return "none"
    if lower in COLOR_TOKEN_MAP:
        return COLOR_TOKEN_MAP[lower]
    if ALREADY_THEMED_COLOR_RE.match(val):
        return val
    if SAFE_HEX_COLOR_RE.match(val):
        return lower
    return None


def sanitize_style_sheet(css_text):
    cleaned = re.sub(r"/\*[\s\S]*?\*/", "", css_text or "")
    rules_out = []
    for match in re.finditer(r"([^{}]+)\{([^{}]*)\}", cleaned):
        raw_selectors, raw_body = match.group(1).strip(), match.group(2).strip()
        if not raw_selectors or raw_selectors.startswith("@") or FORBIDDEN_VALUE_RE.search(raw_selectors):
            continue
        scoped_branches = []
        for branch in raw_selectors.split(","):
            sel = branch.strip()
            if not sel or not SAFE_SELECTOR_CHAR_RE.match(sel):
                continue
            if sel == "*":
                scoped_branches.append(".rc-card text, .rc-card tspan")
            elif sel in ("svg", ":root"):
                scoped_branches.append(".rc-card")
            elif sel == ".rc-card" or sel.startswith(".rc-card ") or sel.startswith(".rc-card>"):
                scoped_branches.append(sel)
            else:
                scoped_branches.append(f".rc-card {sel}")
        if not scoped_branches:
            continue

        safe_decls = []
        for part in raw_body.split(";"):
            if ":" not in part:
                continue
            prop, val = part.split(":", 1)
            prop_name = prop.strip().lower()
            val_clean = " ".join(val.strip().split())
            if (
                prop_name not in ALLOWED_SHEET_STYLE_PROPS
                or not val_clean
                or FORBIDDEN_VALUE_RE.search(val_clean)
            ):
                continue
            safe_decls.append(f"{prop_name}: {val_clean}")
        if safe_decls:
            rules_out.append(f"{', '.join(scoped_branches)} {{ {'; '.join(safe_decls)}; }}")

    return " ".join(rules_out) if rules_out else DEFAULT_SCOPED_STYLE


def sanitize_inline_style_and_colors(elem):
    raw_style = elem.get("style") or ""
    style_pairs = []
    seen_props = {}

    def set_style_prop(prop_name, val_str):
        if prop_name in seen_props:
            style_pairs[seen_props[prop_name]] = (prop_name, val_str)
        else:
            seen_props[prop_name] = len(style_pairs)
            style_pairs.append((prop_name, val_str))

    for part in raw_style.split(";"):
        if ":" not in part:
            continue
        prop, val = part.split(":", 1)
        prop_name = prop.strip()
        prop_key = prop_name if prop_name.startswith("--") else prop_name.lower()
        val_clean = val.strip()
        if (
            prop_key not in ALLOWED_INLINE_STYLE_PROPS
            or not val_clean
            or FORBIDDEN_VALUE_RE.search(val_clean)
        ):
            continue
        if prop_key == "--gpsc-i":
            if not re.match(r"^-?\d+(?:\.\d+)?$", val_clean):
                continue
            set_style_prop(prop_key, val_clean)
        elif prop_key in ("fill", "stroke"):
            rewritten = rewrite_color_value(val_clean)
            if rewritten is not None:
                set_style_prop(prop_key, rewritten)
        else:
            set_style_prop(prop_key, val_clean)

    for paint_attr in ("fill", "stroke"):
        if paint_attr not in elem.attrib:
            continue
        raw_paint = elem.attrib[paint_attr].strip()
        if raw_paint.lower() == "none":
            # Rule #3: 严禁把 fill="none" / stroke="none" 当成颜色改写或挪走
            elem.set(paint_attr, "none")
            continue
        del elem.attrib[paint_attr]
        if paint_attr not in seen_props:
            rewritten = rewrite_color_value(raw_paint)
            if rewritten is not None:
                set_style_prop(paint_attr, rewritten)

    if style_pairs:
        elem.set("style", "; ".join(f"{k}: {v}" for k, v in style_pairs) + ";")
    elif "style" in elem.attrib:
        del elem.attrib["style"]


def _sanitize_subtree(elem):
    tag = local_name(elem.tag)
    allowed_attrs = ALLOWED_ELEMENTS_AND_ATTRS.get(tag)
    if allowed_attrs is None:
        return False

    for child in list(elem):
        if not _sanitize_subtree(child):
            elem.remove(child)

    for attr_key in list(elem.attrib.keys()):
        attr_local = local_name(attr_key)
        attr_val = elem.attrib[attr_key]
        if (
            attr_key.startswith("{")
            or attr_local not in allowed_attrs
            or FORBIDDEN_VALUE_RE.search(attr_val)
        ):
            del elem.attrib[attr_key]

    if tag == "style":
        elem.text = sanitize_style_sheet(elem.text or "")
        for child in list(elem):
            elem.remove(child)
    else:
        sanitize_inline_style_and_colors(elem)

    return True


def sanitize_and_theme_card(root):
    if not _sanitize_subtree(root):
        raise ValueError("Root SVG failed whitelist sanitization")

    existing_classes = (root.get("class") or "").split()
    if "rc-card" not in existing_classes:
        existing_classes.insert(0, "rc-card")
    root.set("class", " ".join(existing_classes))

    has_style = any(local_name(child.tag) == "style" for child in root)
    if not has_style:
        style_el = ElementTree.Element(qualified_tag(root, "style"))
        style_el.text = DEFAULT_SCOPED_STYLE
        root.insert(0, style_el)


def write_atomically(output, content):
    output.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile("w", encoding="utf-8", dir=output.parent, delete=False) as handle:
        handle.write(content)
        temporary_path = Path(handle.name)
    try:
        os.replace(temporary_path, output)
    except Exception:
        temporary_path.unlink(missing_ok=True)
        raise


def build_parser():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", type=Path, help="Use a local upstream SVG instead of downloading it.")
    parser.add_argument("--url", default=DEFAULT_URL, help="Upstream stats card URL.")
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    return parser


def main():
    args = build_parser().parse_args()
    try:
        root = ElementTree.fromstring(load_source(args.input, args.url))
        title, parent, target = validate_card(root)
        replace_title(title)
        replace_right_side_group(root, parent, target)
        sanitize_and_theme_card(root)
        register_default_namespace(root)
        write_atomically(args.output, ElementTree.tostring(root, encoding="unicode"))
        print(f"GitHub stats card written to {args.output}")
        return 0
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
