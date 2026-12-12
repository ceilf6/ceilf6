"""Static template and CSS guardrails for templates/account/base.html."""

from __future__ import annotations

import re
from pathlib import Path

from django.conf import settings
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.core.exceptions import BadRequest, PermissionDenied
from django.template import Context, engines
from django.test import (
    Client,
    RequestFactory,
    SimpleTestCase,
    TestCase,
    override_settings,
)
from django.urls import clear_url_caches, path, reverse
from django.views.defaults import bad_request, permission_denied

import config.urls as root_urlconf
from accounts.tests.helpers import gen_test_credential
from config.middleware import NO_STORE_CACHE_CONTROL
from config.views import server_error_view

STYLE_BLOCK_RE = re.compile(r"<style\b[^>]*>.*?</style>", re.DOTALL)


def _extract_css_block(css: str, header_regex: str) -> str | None:
    """Extract a balanced {...} CSS block without coupling to indentation."""
    match = re.search(header_regex + r"\s*\{", css)
    if not match:
        return None
    depth = 1
    idx = match.end()
    start = idx
    while idx < len(css) and depth > 0:
        if css[idx] == "{":
            depth += 1
        elif css[idx] == "}":
            depth -= 1
        idx += 1
    return css[start : idx - 1] if depth == 0 else None


class AccountBaseTemplateGuardrailTests(SimpleTestCase):
    """Guardrail checks on account/base.html CSS and markup invariants."""

    def _read_base_template(self) -> str:
        base_path = Path(settings.BASE_DIR) / "templates" / "account" / "base.html"
        return base_path.read_text(encoding="utf-8")

    def test_10_base_html_css_guardrails_for_centering_keyframes_and_reduced_motion(
        self,
    ) -> None:
        raw = self._read_base_template()
        style_match = STYLE_BLOCK_RE.search(raw)
        self.assertIsNotNone(style_match)
        assert style_match is not None
        css = style_match.group(0)

        # 1) .auth-toasts outer container never uses translateX(-50%) or animation
        toasts_rule_match = re.search(
            r"\.auth-toasts\s*\{([^}]*)\}",
            css,
            re.DOTALL,
        )
        self.assertIsNotNone(toasts_rule_match)
        assert toasts_rule_match is not None
        toasts_decl = toasts_rule_match.group(1)
        self.assertNotIn("translateX(-50%)", toasts_decl)
        self.assertNotIn("animation", toasts_decl)
        self.assertIn("inset-inline: 0", toasts_decl)
        self.assertIn("width: fit-content", toasts_decl)
        self.assertIn("margin-inline: auto", toasts_decl)
        self.assertIn("pointer-events: none", toasts_decl)

        # 2) Keyframe animation attaches to inner .auth-toast, and neither auth-toast-* keyframe touches pointer-events
        keyframe_names = re.findall(r"@keyframes\s+([A-Za-z0-9_-]+)", css)
        self.assertGreaterEqual(len(keyframe_names), 2)
        toast_keyframes = [name for name in keyframe_names if name.startswith("auth-toast-")]
        self.assertEqual(len(toast_keyframes), 2)
        for kf_name in toast_keyframes:
            kf_block = _extract_css_block(css, rf"@keyframes\s+{re.escape(kf_name)}")
            self.assertIsNotNone(kf_block)
            assert kf_block is not None
            self.assertNotIn("pointer-events", kf_block)

        inner_toast_match = re.search(
            r"\.auth-toast\s*\{([^}]*)\}",
            css,
            re.DOTALL,
        )
        self.assertIsNotNone(inner_toast_match)
        assert inner_toast_match is not None
        inner_toast_decl = inner_toast_match.group(1)
        self.assertIn("animation:", inner_toast_decl)
        self.assertTrue(
            any(name in inner_toast_decl for name in keyframe_names),
            f"Expected one of {keyframe_names} in .auth-toast rule",
        )

        # 3) Hover pause rule exists on .auth-toast:hover without stale :focus-within
        self.assertNotIn(":focus-within", css)
        hover_decl = _extract_css_block(css, r"\.auth-toast:hover")
        self.assertIsNotNone(hover_decl)
        assert hover_decl is not None
        self.assertIn("animation-play-state: paused", hover_decl)

        # 4) prefers-reduced-motion never uses animation: none and uses step-end keyframes
        reduced_block = _extract_css_block(
            css,
            r"@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)",
        )
        self.assertIsNotNone(reduced_block)
        assert reduced_block is not None
        self.assertNotIn("animation: none", reduced_block)
        self.assertNotIn("animation:none", reduced_block)
        self.assertIn(".auth-toast", reduced_block)
        self.assertIn("step-end", reduced_block)
        self.assertIn("forwards", reduced_block)

    def test_18_base_template_has_no_toast_icon_close_or_script(self) -> None:
        raw = self._read_base_template()
        for forbidden in ("auth-toast-icon", "auth-toast-close", "✓", "关闭提示"):
            self.assertNotIn(forbidden, raw)

        toasts_block_match = re.search(
            r"\{%\s*block\s+toasts\s*%\}(.*?)\{%\s*endblock(?:\s+toasts)?\s*%\}",
            raw,
            re.DOTALL,
        )
        self.assertIsNotNone(toasts_block_match)
        assert toasts_block_match is not None
        self.assertNotIn("<script", toasts_block_match.group(1).lower())

    def test_19_auth_page_top_padding_clears_toast(self) -> None:
        raw = self._read_base_template()
        style_match = STYLE_BLOCK_RE.search(raw)
        self.assertIsNotNone(style_match)
        assert style_match is not None
        css = re.sub(r"/\*[\s\S]*?\*/", "", style_match.group(0))

        pre_media_css = css.split("@media", 1)[0]
        base_body_decl = _extract_css_block(pre_media_css, r"(?:^|\s)body")
        self.assertIsNotNone(base_body_decl)
        assert base_body_decl is not None
        self.assertRegex(base_body_decl, r"padding:\s*4\.25rem\b")

        media_480_block = _extract_css_block(
            css,
            r"@media\s*\(\s*max-width:\s*480px\s*\)",
        )
        self.assertIsNotNone(media_480_block)
        assert media_480_block is not None
        narrow_body_decl = _extract_css_block(media_480_block, r"(?:^|\s)body")
        self.assertIsNotNone(narrow_body_decl)
        assert narrow_body_decl is not None
        self.assertRegex(narrow_body_decl, r"padding:\s*4\.25rem\b")


class AccountThemeCookieRenderingTests(TestCase):
    """Verify /accounts/* pages honor whitelisted `wjh_theme` cookies and fall back to `shore`."""

    def test_20_login_and_signup_render_whitelisted_site_theme_and_reject_invalid_cookies(
        self,
    ) -> None:
        client = Client()

        # 1) No cookie -> explicit data-theme="shore"
        res_default = client.get("/accounts/login/")
        self.assertEqual(res_default.status_code, 200)
        html_default = res_default.content.decode("utf-8")
        self.assertIn('<html lang="zh-CN" data-theme="shore">', html_default)
        self.assertIn("Cookie", res_default.headers.get("Vary", ""))

        # 2) Valid `shore`, `forest`, and `midnight` cookies -> matching data-theme + CSS block / :root baseline
        for valid_theme in ("shore", "forest", "midnight"):
            client.cookies["wjh_theme"] = valid_theme
            for path in ("/accounts/login/", "/accounts/signup/", "/accounts/password/reset/"):
                res_valid = client.get(path)
                self.assertEqual(res_valid.status_code, 200)
                html_valid = res_valid.content.decode("utf-8")
                self.assertIn(f'<html lang="zh-CN" data-theme="{valid_theme}">', html_valid)
                if valid_theme == "midnight":
                    self.assertIn("--bg-void-rgb: 11, 18, 38;", html_valid)
                    self.assertNotIn(':root[data-theme="midnight"]', html_valid)
                else:
                    self.assertIn(f':root[data-theme="{valid_theme}"]', html_valid)

        # 3) Unknown themes, prototype keys, traversal, XSS, malformed percent-encoding, empty, and overlong values -> `shore`
        for bad_val in (
            "solarized",
            "__proto__",
            "constructor",
            "../../evil",
            "<script>alert(1)</script>",
            "%ZZ",
            "",
            "x" * 200,
        ):
            client.cookies["wjh_theme"] = bad_val
            res_bad = client.get("/accounts/login/")
            self.assertEqual(res_bad.status_code, 200)
            html_bad = res_bad.content.decode("utf-8")
            self.assertIn(
                '<html lang="zh-CN" data-theme="shore">',
                html_bad,
                f"Expected fallback to shore for cookie={bad_val!r}",
            )
            self.assertNotIn("<script>alert(1)</script>", html_bad)

    def test_21_non_accounts_403_template_inherits_whitelisted_site_theme(self) -> None:
        rf = RequestFactory()

        for valid_theme in ("shore", "forest", "midnight"):
            req_valid = rf.get("/blog/restricted/")
            req_valid.COOKIES["wjh_theme"] = valid_theme
            res_valid = permission_denied(req_valid, PermissionDenied("forbidden"))
            self.assertEqual(res_valid.status_code, 403)
            html_valid = res_valid.content.decode("utf-8")
            self.assertIn(f'<html lang="zh-CN" data-theme="{valid_theme}">', html_valid)
            self.assertIn("403 · 无访问权限", html_valid)
            if valid_theme == "midnight":
                self.assertIn("--bg-void-rgb: 11, 18, 38;", html_valid)
                self.assertNotIn(':root[data-theme="midnight"]', html_valid)
            else:
                self.assertIn(f':root[data-theme="{valid_theme}"]', html_valid)

        req_bad = rf.get("/blog/restricted/")
        req_bad.COOKIES["wjh_theme"] = "__proto__"
        res_bad = permission_denied(req_bad, PermissionDenied("forbidden"))
        self.assertEqual(res_bad.status_code, 403)
        self.assertIn(
            '<html lang="zh-CN" data-theme="shore">',
            res_bad.content.decode("utf-8"),
        )

    def _assert_head_has_theme_favicons(self, html: str, expected_theme: str) -> None:
        head_match = re.search(r"<head\b[^>]*>([\s\S]*?)</head>", html, re.IGNORECASE)
        self.assertIsNotNone(head_match, "HTML missing <head>...</head>")
        assert head_match is not None
        head_html = head_match.group(1)
        self.assertIn('<link rel="icon" href="/favicon.ico" sizes="32x32">', head_html)
        self.assertIn(
            f'<link rel="icon" id="favicon" type="image/svg+xml" sizes="any" href="/favicon-{expected_theme}.svg">',
            head_html,
        )

    def test_22_all_server_html_surfaces_and_authenticated_admin_emit_theme_linked_favicons(
        self,
    ) -> None:
        rf = RequestFactory()
        client = Client()
        csrf_client = Client(enforce_csrf_checks=True)

        # 1) /accounts/*, 404, 400, 403, 403_csrf, and handler500 across default, valid themes, and dirty cookies
        cases: list[tuple[str | None, str]] = [
            (None, "shore"),
            ("shore", "shore"),
            ("forest", "forest"),
            ("midnight", "midnight"),
            ("__proto__", "shore"),
            ("<script>", "shore"),
        ]
        for cookie_val, expected_theme in cases:
            if cookie_val is None:
                client.cookies.pop("wjh_theme", None)
                csrf_client.cookies.pop("wjh_theme", None)
            else:
                client.cookies["wjh_theme"] = cookie_val
                csrf_client.cookies["wjh_theme"] = cookie_val

            for auth_path in ("/accounts/login/", "/accounts/signup/", "/accounts/password/reset/"):
                res_auth = client.get(auth_path)
                self.assertEqual(res_auth.status_code, 200)
                self._assert_head_has_theme_favicons(res_auth.content.decode("utf-8"), expected_theme)

            # Nonexistent route under /accounts/ -> 404.html
            res_404 = client.get("/accounts/nonexistent-favicon-probe/")
            self.assertEqual(res_404.status_code, 404)
            self._assert_head_has_theme_favicons(res_404.content.decode("utf-8"), expected_theme)

            # Form POST without CSRF token -> 403_csrf.html
            res_csrf = csrf_client.post("/accounts/login/", data={"login": "a@example.com"})
            self.assertEqual(res_csrf.status_code, 403)
            self._assert_head_has_theme_favicons(res_csrf.content.decode("utf-8"), expected_theme)

            # 400, 403, and handler500 via RequestFactory
            req = rf.get("/probe/")
            if cookie_val is not None:
                req.COOKIES["wjh_theme"] = cookie_val

            res_400 = bad_request(req, BadRequest("bad"))
            self.assertEqual(res_400.status_code, 400)
            self._assert_head_has_theme_favicons(res_400.content.decode("utf-8"), expected_theme)

            res_403 = permission_denied(req, PermissionDenied("denied"))
            self.assertEqual(res_403.status_code, 403)
            self._assert_head_has_theme_favicons(res_403.content.decode("utf-8"), expected_theme)

            with self.assertNumQueries(0):
                res_500 = server_error_view(req)
            self.assertEqual(res_500.status_code, 500)
            self.assertEqual(res_500["Cache-Control"], NO_STORE_CACHE_CONTROL)
            self.assertIn("cookie", {v.strip().lower() for v in res_500.get("Vary", "").split(",")})
            self._assert_head_has_theme_favicons(res_500.content.decode("utf-8"), expected_theme)

        # 1b) Real URLconf handler500 end-to-end dispatch under DEBUG=False with zero DB queries
        def _controlled_crash(_request):
            raise RuntimeError("controlled exception to exercise config.urls.handler500")

        orig_urlpatterns = list(root_urlconf.urlpatterns)
        root_urlconf.urlpatterns = orig_urlpatterns + [
            path("__probe_handler500__/", _controlled_crash),
        ]
        clear_url_caches()
        try:
            with override_settings(DEBUG=False):
                crash_client = Client(raise_request_exception=False)
                for cookie_val, expected_theme in cases:
                    if cookie_val is None:
                        crash_client.cookies.pop("wjh_theme", None)
                    else:
                        crash_client.cookies["wjh_theme"] = cookie_val
                    with self.assertNumQueries(0):
                        res_crash = crash_client.get("/__probe_handler500__/")
                    self.assertEqual(res_crash.status_code, 500)
                    self.assertEqual(res_crash["Cache-Control"], NO_STORE_CACHE_CONTROL)
                    vary_set = {
                        v.strip().lower()
                        for v in res_crash.get("Vary", "").split(",")
                        if v.strip()
                    }
                    self.assertIn("cookie", vary_set)
                    crash_html = res_crash.content.decode("utf-8")
                    self.assertIn(f'<html lang="zh-CN" data-theme="{expected_theme}">', crash_html)
                    self._assert_head_has_theme_favicons(crash_html, expected_theme)
        finally:
            root_urlconf.urlpatterns = orig_urlpatterns
            clear_url_caches()

        # 2) Bare 500.html rendered with completely empty Context() safely falls back to shore
        tpl_500 = engines["django"].engine.get_template("500.html")
        bare_500_html = tpl_500.render(Context())
        self._assert_head_has_theme_favicons(bare_500_html, "shore")

        # 3) Allauth rate-limit 429.html across default, valid themes, and dirty cookies
        with override_settings(DEBUG=False, ACCOUNT_RATE_LIMITS={"signup": "1/m/ip"}):
            for cookie_val, expected_theme in cases:
                cache.clear()
                rl_client = Client()
                if cookie_val is not None:
                    rl_client.cookies["wjh_theme"] = cookie_val
                first_res = rl_client.post("/accounts/signup/", data={})
                self.assertEqual(first_res.status_code, 200)
                second_res = rl_client.post("/accounts/signup/", data={})
                self.assertEqual(second_res.status_code, 429)
                rl_html = second_res.content.decode("utf-8")
                self.assertIn(f'<html lang="zh-CN" data-theme="{expected_theme}">', rl_html)
                self._assert_head_has_theme_favicons(rl_html, expected_theme)
            cache.clear()

        # 4) Authenticated staff/superuser hitting reverse("admin:index") and admin popup_response.html
        user_model = get_user_model()
        staff = user_model.objects.create_user(
            username="u_fav_admin_staff",
            email="fav_admin_staff@example.com",
            password=gen_test_credential(),
            is_staff=True,
            is_superuser=True,
            is_active=True,
        )
        admin_client = Client()
        admin_client.force_login(staff)
        admin_index_url = reverse("admin:index")
        group_add_popup_url = f'{reverse("admin:auth_group_add")}?_popup=1'
        for idx, (cookie_val, expected_theme) in enumerate(cases):
            if cookie_val is None:
                admin_client.cookies.pop("wjh_theme", None)
            else:
                admin_client.cookies["wjh_theme"] = cookie_val
            res_admin = admin_client.get(admin_index_url)
            self.assertEqual(res_admin.status_code, 200)
            admin_html = res_admin.content.decode("utf-8")
            self.assertIn('<div id="site-name">', admin_html)
            self._assert_head_has_theme_favicons(admin_html, expected_theme)

            res_popup = admin_client.post(
                group_add_popup_url,
                data={"_popup": "1", "name": f"fav_popup_grp_{idx}"},
            )
            self.assertEqual(res_popup.status_code, 200)
            popup_html = res_popup.content.decode("utf-8")
            self.assertIn('id="django-admin-popup-response-constants"', popup_html)
            self._assert_head_has_theme_favicons(popup_html, expected_theme)
