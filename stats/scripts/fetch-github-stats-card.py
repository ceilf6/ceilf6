#!/usr/bin/env python3
"""Fetch the upstream GitHub stats SVG, sanitize it fail-closed, rewrite theme variables, and add the S badge."""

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
SVG_TAG_PREFIX = f"{{{SVG_NS}}}"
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

# 与前端 site/src/components/readmeCardSvg.ts 严格对齐的唯一允许元素与精确大小写属性集合
ALLOWED_CHILD_ELEMENTS = frozenset({"style", "g", "rect", "circle", "path", "text", "tspan"})

ALLOWED_SVG_ATTRS = frozenset({
    "width",
    "height",
    "viewBox",
    "preserveAspectRatio",
    "x",
    "y",
    "dx",
    "dy",
    "rx",
    "ry",
    "cx",
    "cy",
    "r",
    "d",
    "transform",
    "fill",
    "stroke",
    "fill-rule",
    "clip-rule",
    "stroke-width",
    "stroke-linecap",
    "stroke-linejoin",
    "stroke-miterlimit",
    "stroke-dasharray",
    "stroke-dashoffset",
    "opacity",
    "fill-opacity",
    "stroke-opacity",
    "text-anchor",
    "alignment-baseline",
    "dominant-baseline",
    "font-size",
    "font-weight",
    "font-family",
    "class",
    "style",
    "data-hugging-face-mark",
})

ALLOWED_CSS_PROPS = frozenset({
    "--gpsc-i",
    "fill",
    "stroke",
    "font-family",
    "font-size",
    "font-weight",
    "opacity",
    "fill-opacity",
    "stroke-opacity",
    "stroke-width",
})

SAFE_CHILD_CLASS_RE = re.compile(r"^(?:rc|gpsc)-[A-Za-z0-9_-]+$")
FORBIDDEN_CSS_VALUE_RE = re.compile(
    r"(?:\\|(?:url|image-set|-webkit-image-set|src|expression)\s*\(|javascript:|data:|@import|[<>{}])",
    re.IGNORECASE,
)
SAFE_PAINT_VALUE_RE = re.compile(
    r"^(?:none|transparent|currentcolor|#[0-9a-f]{3,8}|(?:rgba?|hsla?)\(\s*[0-9.,\s%/+-]+\)|var\(\s*--rc-[a-z0-9-]+(?:\s*,\s*#[0-9a-f]{3,8})?\s*\)|[a-z]{3,20})$",
    re.IGNORECASE,
)
SAFE_SELECTOR_CHAR_RE = re.compile(r"^[A-Za-z0-9_.*#:\-\s>+~]+$")


def svg_local_name(tag):
    """Return local element name only if `tag` belongs to the official SVG namespace."""
    if tag.startswith(SVG_TAG_PREFIX):
        return tag[len(SVG_TAG_PREFIX):]
    return None


def qualified_tag(name):
    return f"{SVG_TAG_PREFIX}{name}"


def load_source(input_path, url):
    if input_path is not None:
        return input_path.read_bytes()

    request = Request(url, headers={"User-Agent": "ceilf6-github-stats-card"})
    with urlopen(request, timeout=30) as response:
        return response.read()


def find_right_side_group(root):
    matches = []
    for parent in root.iter():
        if svg_local_name(parent.tag) is None:
            continue
        for child in parent:
            if svg_local_name(child.tag) == "g" and child.get("transform") == RIGHT_SIDE_TRANSFORM:
                matches.append((parent, child))
    if len(matches) != 1:
        raise ValueError("Could not find the expected right-side group")
    return matches[0]


def text_values(element):
    return {
        "".join(child.itertext()).strip()
        for child in element.iter()
        if svg_local_name(child.tag) == "text"
    }


def validate_card(root):
    if svg_local_name(root.tag) != "svg":
        raise ValueError("Upstream card root is not an SVG in http://www.w3.org/2000/svg")

    dimensions = (root.get("width"), root.get("height"), root.get("viewBox"))
    if dimensions != ("340", "200", "0 0 340 200"):
        raise ValueError("Upstream card dimensions do not match the expected 340x200 layout")

    title_matches = [
        element
        for element in root.iter()
        if svg_local_name(element.tag) == "text" and "".join(element.itertext()).strip() == "Stats"
    ]
    if len(title_matches) != 1:
        raise ValueError("Upstream card title does not match the expected Stats title")

    label_groups = [
        element
        for element in root.iter()
        if svg_local_name(element.tag) == "g" and element.get("transform") == LEFT_SIDE_TRANSFORM
    ]
    labels = text_values(label_groups[0]) if len(label_groups) == 1 else set()
    if not set(EXPECTED_LABELS).issubset(labels) or labels.isdisjoint(COMMITS_LABELS):
        raise ValueError("Upstream card field labels do not match the expected stats layout")

    parent, target = find_right_side_group(root)
    if list(parent)[-1] is not target:
        raise ValueError("Upstream card right-side group is not the final group")
    return title_matches[0], parent, target, label_groups[0]


def replace_title(title):
    title.text = OUTPUT_TITLE
    title.set("style", OUTPUT_TITLE_STYLE)


def replace_right_side_group(parent, target):
    replacement = ElementTree.Element(
        qualified_tag("g"), {"transform": RIGHT_SIDE_TRANSFORM}
    )
    ElementTree.SubElement(
        replacement,
        qualified_tag("circle"),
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
        qualified_tag("text"),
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
    val = " ".join(raw_val.strip().split())
    if not val or FORBIDDEN_CSS_VALUE_RE.search(val):
        return None
    lower = val.lower()
    if lower in COLOR_TOKEN_MAP:
        return COLOR_TOKEN_MAP[lower]
    if not SAFE_PAINT_VALUE_RE.match(val):
        return None
    if val.startswith("#"):
        return lower
    return val


def _is_contained_in_rc_card(scoped_sel):
    """Ensure the selector matches `.rc-card` itself or its descendants, never `.rc-card + *` / `~ *`."""
    if not scoped_sel.startswith(".rc-card"):
        return False
    rest = scoped_sel[len(".rc-card"):]
    idx = 0
    while idx < len(rest) and rest[idx] not in (" ", "\t", "\n", "\r", ">", "+", "~"):
        idx += 1
    if idx >= len(rest):
        return True
    has_space = False
    while idx < len(rest) and rest[idx] in (" ", "\t", "\n", "\r"):
        has_space = True
        idx += 1
    if idx >= len(rest):
        return True
    if rest[idx] in ("+", "~"):
        return False
    if rest[idx] == ">":
        return len(rest[idx + 1:].strip()) > 0
    return has_space


def _scope_single_selector(raw_branch):
    sel = " ".join(raw_branch.strip().split())
    if not sel or "\\" in sel or not SAFE_SELECTOR_CHAR_RE.match(sel):
        return None
    if sel == "*":
        return [".rc-card text", ".rc-card tspan"]
    if sel in ("svg", ":root"):
        return [".rc-card"]
    if sel.startswith("svg") and sel[3:4] in (" ", ">", ".", ":", "+", "~"):
        candidate = f".rc-card{sel[3:]}"
    elif sel == ".rc-card" or (
        sel.startswith(".rc-card") and sel[8:9] in (" ", ">", ".", ":", "#", "+", "~")
    ):
        candidate = sel
    else:
        candidate = f".rc-card {sel}"
    return [candidate] if _is_contained_in_rc_card(candidate) else None


def _sanitize_css_declaration(raw_decl, rewrite_colors=True):
    if ":" not in raw_decl:
        return None
    prop, val = raw_decl.split(":", 1)
    prop_raw = prop.strip()
    prop_key = prop_raw if prop_raw.startswith("--") else prop_raw.lower()
    val_clean = " ".join(val.strip().split())
    if (
        prop_key not in ALLOWED_CSS_PROPS
        or not val_clean
        or FORBIDDEN_CSS_VALUE_RE.search(val_clean)
    ):
        return None
    if prop_key == "--gpsc-i":
        return (prop_key, val_clean) if re.match(r"^-?\d+(?:\.\d+)?$", val_clean) else None
    if prop_key in ("fill", "stroke"):
        if rewrite_colors:
            rewritten = rewrite_color_value(val_clean)
            return (prop_key, rewritten) if rewritten is not None else None
        return (prop_key, val_clean) if SAFE_PAINT_VALUE_RE.match(val_clean) else None
    return (prop_key, val_clean)


def _sanitize_css_rules(cleaned, allow_fallback, rewrite_colors=True, dropped_paint_attrs=None):
    rules_out = []
    n = len(cleaned)
    i = 0

    while i < n:
        while i < n and cleaned[i].isspace():
            i += 1
        if i >= n:
            break

        if cleaned[i] == "@":
            header_end = i
            quote = None
            while header_end < n:
                ch = cleaned[header_end]
                if quote:
                    if ch == "\\" and header_end + 1 < n:
                        header_end += 2
                        continue
                    if ch == quote:
                        quote = None
                    header_end += 1
                    continue
                if ch in ('"', "'"):
                    quote = ch
                elif ch in (";", "{"):
                    break
                header_end += 1
            if header_end >= n:
                break
            if cleaned[header_end] == ";":
                i = header_end + 1
                continue
            at_header = " ".join(cleaned[i:header_end].strip().split())
            depth = 1
            cursor = header_end + 1
            quote = None
            while cursor < n and depth > 0:
                ch = cleaned[cursor]
                if quote:
                    if ch == "\\" and cursor + 1 < n:
                        cursor += 2
                        continue
                    if ch == quote:
                        quote = None
                    cursor += 1
                    continue
                if ch in ('"', "'"):
                    quote = ch
                elif ch == "{":
                    depth += 1
                elif ch == "}":
                    depth -= 1
                cursor += 1
            if depth != 0:
                break
            inner = cleaned[header_end + 1:cursor - 1]
            i = cursor
            if (
                not FORBIDDEN_CSS_VALUE_RE.search(at_header)
                and re.match(r"^@(?:media|supports)\b", at_header, re.IGNORECASE)
            ):
                scoped_inner = _sanitize_css_rules(
                    inner,
                    allow_fallback=False,
                    rewrite_colors=rewrite_colors,
                    dropped_paint_attrs=dropped_paint_attrs,
                )
                if scoped_inner:
                    rules_out.append(f"{at_header} {{ {scoped_inner} }}")
            continue

        open_idx = cleaned.find("{", i)
        if open_idx == -1:
            break
        raw_selectors = cleaned[i:open_idx].strip()
        close_idx = cleaned.find("}", open_idx + 1)
        if close_idx == -1:
            break
        raw_body = cleaned[open_idx + 1:close_idx].strip()
        i = close_idx + 1

        if not raw_selectors or not raw_body:
            continue
        scoped_branches = []
        for branch in raw_selectors.split(","):
            expanded = _scope_single_selector(branch)
            if expanded:
                scoped_branches.extend(expanded)
        if not scoped_branches:
            continue

        safe_decls = []
        for part in raw_body.split(";"):
            parsed = _sanitize_css_declaration(part, rewrite_colors=rewrite_colors)
            if parsed is not None:
                safe_decls.append(f"{parsed[0]}: {parsed[1]}")
            elif ":" in part and dropped_paint_attrs is not None:
                prop_candidate = part.split(":", 1)[0].strip().lower()
                if prop_candidate in ("fill", "stroke"):
                    dropped_paint_attrs.append(f"stylesheet.{prop_candidate}")
        if safe_decls:
            rules_out.append(f"{', '.join(scoped_branches)} {{ {'; '.join(safe_decls)}; }}")

    if rules_out:
        return " ".join(rules_out)
    return DEFAULT_SCOPED_STYLE if allow_fallback else ""


def sanitize_style_sheet(css_text, *, allow_fallback=True, rewrite_colors=True, dropped_paint_attrs=None):
    cleaned = re.sub(r"/\*[\s\S]*?\*/", "", css_text or "")
    return _sanitize_css_rules(
        cleaned,
        allow_fallback=allow_fallback,
        rewrite_colors=rewrite_colors,
        dropped_paint_attrs=dropped_paint_attrs,
    )


def sanitize_inline_style_and_colors(elem, *, rewrite_colors=True, dropped_paint_attrs=None):
    raw_style = re.sub(r"/\*[\s\S]*?\*/", "", elem.get("style") or "")
    style_pairs = []
    seen_props = {}

    def set_style_prop(prop_name, val_str):
        if prop_name in seen_props:
            style_pairs[seen_props[prop_name]] = (prop_name, val_str)
        else:
            seen_props[prop_name] = len(style_pairs)
            style_pairs.append((prop_name, val_str))

    for part in raw_style.split(";"):
        parsed = _sanitize_css_declaration(part, rewrite_colors=rewrite_colors)
        if parsed is not None:
            set_style_prop(parsed[0], parsed[1])
        elif ":" in part:
            prop_candidate = part.split(":", 1)[0].strip().lower()
            if prop_candidate in ("fill", "stroke") and dropped_paint_attrs is not None:
                dropped_paint_attrs.append(f"style.{prop_candidate}")

    for paint_attr in ("fill", "stroke"):
        if paint_attr not in elem.attrib:
            continue
        raw_paint = elem.attrib[paint_attr].strip()
        if raw_paint.lower() == "none":
            # Rule #3: 严禁把 fill="none" / stroke="none" 当成颜色改写或挪走
            elem.set(paint_attr, "none")
            continue
        if not rewrite_colors:
            if SAFE_PAINT_VALUE_RE.match(raw_paint) and not FORBIDDEN_CSS_VALUE_RE.search(raw_paint):
                continue
            del elem.attrib[paint_attr]
            if dropped_paint_attrs is not None:
                dropped_paint_attrs.append(paint_attr)
            continue

        # 先计算安全替换值，确认可用后再移除原表现属性；若上游使用非法 paint（如 url(#grad)）则记录供 fail-closed 拦截
        rewritten = rewrite_color_value(raw_paint)
        if rewritten is None:
            del elem.attrib[paint_attr]
            if dropped_paint_attrs is not None:
                dropped_paint_attrs.append(paint_attr)
            continue
        if paint_attr not in seen_props:
            set_style_prop(paint_attr, rewritten)
        del elem.attrib[paint_attr]

    if style_pairs:
        elem.set("style", "; ".join(f"{k}: {v}" for k, v in style_pairs) + ";")
    elif "style" in elem.attrib:
        del elem.attrib["style"]


def _sanitize_subtree(
    elem,
    *,
    is_root=False,
    rewrite_colors=True,
    allow_style_fallback=True,
    dropped_elements=None,
    dropped_paint_attrs=None,
):
    tag = svg_local_name(elem.tag)
    if tag is None:
        if dropped_elements is not None:
            dropped_elements.append(elem.tag)
        return False
    if is_root:
        if tag != "svg":
            return False
    elif tag not in ALLOWED_CHILD_ELEMENTS:
        if dropped_elements is not None:
            dropped_elements.append(tag)
        return False

    for child in list(elem):
        if not _sanitize_subtree(
            child,
            is_root=False,
            rewrite_colors=rewrite_colors,
            allow_style_fallback=allow_style_fallback,
            dropped_elements=dropped_elements,
            dropped_paint_attrs=dropped_paint_attrs,
        ):
            elem.remove(child)

    for attr_key in list(elem.attrib.keys()):
        attr_val = elem.attrib[attr_key]
        if attr_key.startswith("{") or attr_key not in ALLOWED_SVG_ATTRS:
            del elem.attrib[attr_key]
            continue
        if attr_key in ("style", "class"):
            continue
        if FORBIDDEN_CSS_VALUE_RE.search(attr_val):
            del elem.attrib[attr_key]
            if attr_key in ("fill", "stroke") and dropped_paint_attrs is not None:
                dropped_paint_attrs.append(attr_key)

    if "class" in elem.attrib:
        if is_root:
            del elem.attrib["class"]
        else:
            safe_classes = [
                token for token in elem.attrib["class"].split() if SAFE_CHILD_CLASS_RE.match(token)
            ]
            if safe_classes:
                elem.set("class", " ".join(safe_classes))
            else:
                del elem.attrib["class"]

    sanitize_inline_style_and_colors(
        elem,
        rewrite_colors=rewrite_colors,
        dropped_paint_attrs=dropped_paint_attrs,
    )

    if tag == "style":
        elem.text = sanitize_style_sheet(
            elem.text or "",
            allow_fallback=allow_style_fallback,
            rewrite_colors=rewrite_colors,
            dropped_paint_attrs=dropped_paint_attrs,
        )
        for child in list(elem):
            elem.remove(child)

    return True


def validate_sanitized_invariants(root, *, expected_left_paths=0, expected_gpsc_items=0):
    """Fail-closed invariant check ensuring sanitized output never publishes degraded cards."""
    if svg_local_name(root.tag) != "svg" or root.get("class") != "rc-card":
        raise ValueError("Sanitized card root lost svg/rc-card contract")

    rects = [el for el in root.iter() if svg_local_name(el.tag) == "rect"]
    if not rects or "fill:" not in (rects[0].get("style") or ""):
        raise ValueError("Sanitized card outer rect is missing fill style")

    titles = [
        el
        for el in root.iter()
        if svg_local_name(el.tag) == "text" and "".join(el.itertext()).strip() == OUTPUT_TITLE
    ]
    if len(titles) != 1:
        raise ValueError("Sanitized card is missing the expected title")

    left_groups = [
        el
        for el in root.iter()
        if svg_local_name(el.tag) == "g" and el.get("transform") == LEFT_SIDE_TRANSFORM
    ]
    if len(left_groups) != 1:
        raise ValueError("Sanitized card is missing the left-side stats group")
    labels = text_values(left_groups[0])
    if not set(EXPECTED_LABELS).issubset(labels) or labels.isdisjoint(COMMITS_LABELS):
        raise ValueError("Sanitized card lost required stats field labels")

    _, right_group = find_right_side_group(root)
    circles = [
        el
        for el in right_group.iter()
        if svg_local_name(el.tag) == "circle" and el.get("fill") == "none"
    ]
    badge_texts = [
        el
        for el in right_group.iter()
        if svg_local_name(el.tag) == "text" and "".join(el.itertext()).strip() == "S"
    ]
    if len(circles) != 1 or len(badge_texts) != 1:
        raise ValueError("Sanitized card lost S-badge circle or glyph")

    if expected_left_paths > 0:
        actual_paths = [el for el in left_groups[0].iter() if svg_local_name(el.tag) == "path"]
        if len(actual_paths) != expected_left_paths:
            raise ValueError(
                f"Sanitized card icon path count changed ({len(actual_paths)} != {expected_left_paths})"
            )

    if expected_gpsc_items > 0:
        gpsc_count = sum(
            1 for el in left_groups[0].iter() if "--gpsc-i:" in (el.get("style") or "")
        )
        if gpsc_count != expected_gpsc_items:
            raise ValueError(
                f"Sanitized card --gpsc-i count changed ({gpsc_count} != {expected_gpsc_items})"
            )


def sanitize_and_theme_card(root, *, strict=True):
    dropped_elements = []
    dropped_paint_attrs = []
    if not _sanitize_subtree(
        root,
        is_root=True,
        rewrite_colors=True,
        allow_style_fallback=True,
        dropped_elements=dropped_elements,
        dropped_paint_attrs=dropped_paint_attrs,
    ):
        raise ValueError("Root SVG failed whitelist sanitization")

    if strict and dropped_elements:
        raise ValueError(
            f"Upstream card contains unsupported SVG elements (fail-closed): {dropped_elements}"
        )
    if strict and dropped_paint_attrs:
        raise ValueError(
            f"Upstream card contains unsupported paint values (fail-closed): {dropped_paint_attrs}"
        )

    root.set("class", "rc-card")

    has_style = any(svg_local_name(child.tag) == "style" for child in root)
    if not has_style:
        style_el = ElementTree.Element(qualified_tag("style"))
        style_el.text = DEFAULT_SCOPED_STYLE
        root.insert(0, style_el)


def sanitize_runtime_equivalent(raw_svg):
    """Mirror frontend `parseAndSanitizeCardSvg` policy for cross-language parity tests."""
    ElementTree.register_namespace("", SVG_NS)
    root = ElementTree.fromstring(raw_svg)
    if not _sanitize_subtree(
        root,
        is_root=True,
        rewrite_colors=False,
        allow_style_fallback=False,
    ):
        return None
    root.set("class", "rc-card")
    root.set("aria-hidden", "true")
    root.set("focusable", "false")
    return ElementTree.tostring(root, encoding="unicode")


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
    parser.add_argument(
        "--allow-strip",
        action="store_true",
        help="Strip disallowed elements/paint values instead of failing closed (for sanitizer unit tests).",
    )
    return parser


def main():
    args = build_parser().parse_args()
    try:
        ElementTree.register_namespace("", SVG_NS)
        root = ElementTree.fromstring(load_source(args.input, args.url))
        title, parent, target, left_group = validate_card(root)
        pre_left_paths = sum(1 for el in left_group.iter() if svg_local_name(el.tag) == "path")
        pre_gpsc_items = sum(
            1
            for el in left_group.iter()
            if "--gpsc-i" in (el.get("style") or "")
        )
        replace_title(title)
        replace_right_side_group(parent, target)
        sanitize_and_theme_card(root, strict=not args.allow_strip)
        validate_sanitized_invariants(
            root,
            expected_left_paths=pre_left_paths,
            expected_gpsc_items=pre_gpsc_items,
        )
        write_atomically(args.output, ElementTree.tostring(root, encoding="unicode"))
        print(f"GitHub stats card written to {args.output}")
        return 0
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
