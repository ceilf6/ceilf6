"""Tests for site/deploy/analytics_manage.py property parity with wangjinghong-api.service and sandbox execution."""

from __future__ import annotations

import dataclasses
import fcntl
import io
import os
import re
import secrets
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
import unittest.mock
import uuid
from contextlib import redirect_stderr
from pathlib import Path

from deploy import analytics_manage, remote_server, runtime
from deploy.tests.helpers import DEPLOY_DIR, SERVER_SRC_DIR, DeploySandbox

API_SERVICE_UNIT = DEPLOY_DIR / "wangjinghong-api.service"

_FAKE_SYSTEMD_RUN_TEMPLATE = r"""#!/usr/bin/env python3
from __future__ import annotations
import os, sys
from pathlib import Path

SANDBOX_ROOT = Path({sandbox_root!r}).resolve()

def _remap_fhs(val: str) -> str:
    for prefix in ("/var/lib/wangjinghong", "/opt/wangjinghong", "/etc/wangjinghong"):
        if val == prefix or val.startswith(prefix + "/"):
            rel = val.lstrip("/")
            return str(SANDBOX_ROOT / rel)
    return val

def _parse_env_file(path: Path) -> dict[str, str]:
    out: dict[str, str] = {{}}
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k, v = k.strip(), v.strip()
        if len(v) >= 2 and v[0] == v[-1] and v[0] in {{"'", '"'}}:
            v = v[1:-1]
        if k:
            out[k] = v
    return out

argv = sys.argv[1:]
if "--" not in argv:
    sys.stderr.write("fake-systemd-run: missing '--' separator\n")
    raise SystemExit(2)

sep_idx = argv.index("--")
opts = argv[:sep_idx]
cmd = argv[sep_idx + 1:]
if not cmd:
    sys.stderr.write("fake-systemd-run: empty command\n")
    raise SystemExit(2)

for required_flag in ("--wait", "--pipe", "--collect"):
    if required_flag not in opts:
        sys.stderr.write(f"fake-systemd-run: missing {{required_flag}}\n")
        raise SystemExit(2)

unit_env: dict[str, str] = {{}}
env_files: list[Path] = []
workdir: Path | None = None
umask_val: int | None = None
description_val: str | None = None
user_val: str | None = None
group_val: str | None = None

for token in opts:
    if token in ("--wait", "--pipe", "--collect"):
        continue
    if token.startswith("--description="):
        description_val = token[len("--description="):]
        continue
    if not token.startswith("--property="):
        sys.stderr.write(f"fake-systemd-run: unexpected option {{token}}\n")
        raise SystemExit(2)
    prop = token[len("--property="):]
    name, eq, value = prop.partition("=")
    if not eq:
        sys.stderr.write(f"fake-systemd-run: malformed property {{prop}}\n")
        raise SystemExit(2)
    if name == "Environment":
        ek, _, ev = value.partition("=")
        unit_env[ek] = _remap_fhs(ev)
    elif name == "EnvironmentFile":
        env_files.append(Path(value))
    elif name == "WorkingDirectory":
        workdir = Path(value)
    elif name == "UMask":
        umask_val = int(value, 8)
    elif name == "User":
        user_val = value
    elif name == "Group":
        group_val = value
    elif name in ("NoNewPrivileges", "PrivateTmp"):
        pass
    else:
        sys.stderr.write(f"fake-systemd-run: unsupported property {{name}}\n")
        raise SystemExit(2)

if not description_val:
    sys.stderr.write("fake-systemd-run: missing --description\n")
    raise SystemExit(2)
if not user_val or user_val in ("root", "0") or not group_val or group_val in ("root", "0"):
    sys.stderr.write(f"fake-systemd-run: invalid User/Group ({{user_val}}:{{group_val}})\n")
    raise SystemExit(2)
if "--vid" in cmd or any(arg.startswith("--vid=") for arg in cmd):
    sys.stderr.write("fake-systemd-run: raw --vid leaked into child argv\n")
    raise SystemExit(2)

# Match systemd.exec semantics: Environment= base defaults, then EnvironmentFile= overrides.
child_env = {{k: os.environ[k] for k in ("PATH", "LANG", "LC_ALL", "HOME", "TMPDIR", "USER", "LOGNAME") if k in os.environ}}
child_env.update(unit_env)
for ef in env_files:
    child_env.update(_parse_env_file(ef))

if umask_val is not None:
    os.umask(umask_val)
if workdir is not None:
    os.chdir(str(workdir))

os.execve(cmd[0], cmd, child_env)
"""


def _parse_api_service_properties(unit_path: Path) -> dict[str, object]:
    """Parse target properties directly from site/deploy/wangjinghong-api.service."""
    in_service = False
    scalars: dict[str, str] = {}
    environments: list[str] = []
    order_tokens: list[str] = []
    tracked_scalars = {
        "User",
        "Group",
        "WorkingDirectory",
        "EnvironmentFile",
        "UMask",
        "NoNewPrivileges",
        "PrivateTmp",
    }

    for raw_line in unit_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or line.startswith(";"):
            continue
        if line.startswith("[") and line.endswith("]"):
            in_service = line == "[Service]"
            continue
        if not in_service or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key, value = key.strip(), value.strip()
        if key == "Environment":
            environments.append(value)
            order_tokens.append(f"Environment={value}")
        elif key in tracked_scalars:
            scalars[key] = value
            if key == "EnvironmentFile":
                order_tokens.append(f"EnvironmentFile={value}")

    return {
        "scalars": scalars,
        "environments": environments,
        "env_order": order_tokens,
    }


class AnalyticsManageUnitParityTests(unittest.TestCase):
    def test_default_properties_match_wangjinghong_api_service_unit(
        self,
    ) -> None:
        unit_spec = _parse_api_service_properties(API_SERVICE_UNIT)
        sample_vid = "550e8400-e29b-41d4-a716-446655440000"
        cmd, stdin_bytes = analytics_manage.prepare_systemd_run(
            "analytics_inspect",
            ["--vid", sample_vid],
            env={},
        )
        self.assertEqual(
            cmd[:5],
            [
                "systemd-run",
                "--wait",
                "--pipe",
                "--collect",
                "--description=wangjinghong analytics management command",
            ],
        )
        self.assertEqual(stdin_bytes, f"{sample_vid}\n".encode("utf-8"))
        self.assertNotIn(sample_vid, " ".join(cmd))
        sep_idx = cmd.index("--")
        prop_tokens = cmd[5:sep_idx]
        exec_tokens = cmd[sep_idx + 1 :]

        parsed_scalars: dict[str, str] = {}
        parsed_envs: list[str] = []
        parsed_env_order: list[str] = []
        for tok in prop_tokens:
            self.assertTrue(tok.startswith("--property="), tok)
            body = tok[len("--property=") :]
            k, v = body.split("=", 1)
            if k == "Environment":
                parsed_envs.append(v)
                parsed_env_order.append(f"Environment={v}")
            else:
                parsed_scalars[k] = v
                if k == "EnvironmentFile":
                    parsed_env_order.append(f"EnvironmentFile={v}")

        self.assertEqual(parsed_scalars, unit_spec["scalars"])
        self.assertEqual(parsed_envs, unit_spec["environments"])
        # All 6 Environment= entries MUST precede EnvironmentFile= in exact unit order
        self.assertEqual(parsed_env_order, unit_spec["env_order"])
        self.assertEqual(
            exec_tokens,
            [
                "/opt/wangjinghong/shared/venv/bin/python",
                "manage.py",
                "analytics_inspect",
                "--vid-stdin",
            ],
        )

        # Also verify `--vid=<uuid>` inline form is stripped from argv and routed via stdin
        cmd_eq, stdin_eq = analytics_manage.prepare_systemd_run(
            "analytics_inspect",
            [f"--vid={sample_vid}", "--day", "2026-12-12"],
            env={},
        )
        self.assertNotIn(sample_vid, " ".join(cmd_eq))
        self.assertEqual(stdin_eq, f"{sample_vid}\n".encode("utf-8"))
        self.assertEqual(
            cmd_eq[cmd_eq.index("--") + 1 :],
            [
                "/opt/wangjinghong/shared/venv/bin/python",
                "manage.py",
                "analytics_inspect",
                "--vid-stdin",
                "--day",
                "2026-12-12",
            ],
        )

    def test_access_log_suppression_in_nginx_and_gunicorn_conf_and_service_identity_binding(
        self,
    ) -> None:
        from deploy import gunicorn_conf

        nginx_conf = (DEPLOY_DIR / "nginx-wangjinghong.conf").read_text(
            encoding="utf-8"
        )
        collect_slash_idx = nginx_conf.find(
            "location = /api/analytics/collect/ {"
        )
        collect_noslash_idx = nginx_conf.find(
            "location = /api/analytics/collect {"
        )
        api_idx = nginx_conf.find("location ^~ /api/ {")
        self.assertGreaterEqual(collect_slash_idx, 0)
        self.assertGreaterEqual(collect_noslash_idx, 0)
        self.assertGreater(api_idx, collect_slash_idx)
        self.assertGreater(api_idx, collect_noslash_idx)
        collect_region = nginx_conf[
            min(collect_slash_idx, collect_noslash_idx) : api_idx
        ]
        self.assertEqual(collect_region.count("access_log off;"), 2)
        self.assertEqual(
            collect_region.count("error_log /dev/null emerg;"), 2
        )
        self.assertIn(".maintenance", collect_region)
        self.assertTrue(remote_server._has_collect_access_log_off(nginx_conf))

        # Negative Nginx parser cases: missing either exact block, commented-out directives,
        # missing error_log, or sibling prefix MUST all be rejected!
        only_noslash = nginx_conf.replace(
            "location = /api/analytics/collect/ {",
            "location = /api/analytics/collector/ {",
        )
        self.assertFalse(
            remote_server._has_collect_access_log_off(only_noslash)
        )
        only_slash = nginx_conf.replace(
            "location = /api/analytics/collect {",
            "location = /api/analytics/collector {",
        )
        self.assertFalse(remote_server._has_collect_access_log_off(only_slash))
        commented_access = nginx_conf.replace(
            "    access_log off;", "    # access_log off;"
        )
        self.assertFalse(
            remote_server._has_collect_access_log_off(commented_access)
        )
        missing_error_log = nginx_conf.replace(
            "    error_log /dev/null emerg;\n", ""
        )
        self.assertFalse(
            remote_server._has_collect_access_log_off(missing_error_log)
        )
        wrong_error_target = nginx_conf.replace(
            "    error_log /dev/null emerg;",
            "    error_log /dev/null-old error;",
        )
        self.assertFalse(
            remote_server._has_collect_access_log_off(wrong_error_target)
        )
        duplicate_disk_error = nginx_conf.replace(
            "    error_log /dev/null emerg;",
            "    error_log /dev/null emerg;\n    error_log /var/log/nginx/collect.log error;",
        )
        self.assertFalse(
            remote_server._has_collect_access_log_off(duplicate_disk_error)
        )
        quoted_fake_directives = (
            'location = /api/analytics/collect/ { add_header X-Fake "a; access_log off; error_log /dev/null emerg"; }\n'
            'location = /api/analytics/collect { add_header X-Fake "a; access_log off; error_log /dev/null emerg"; }\n'
        )
        self.assertFalse(
            remote_server._has_collect_access_log_off(quoted_fake_directives)
        )
        # Multi-vhost nginx -T where demo.test has redaction but www.wangjinghong.com has plain /api/ -> REJECTED!
        multi_vhost_leak = (
            f"http {{\n  server {{ server_name demo.test;\n{nginx_conf}\n  }}\n"
            "  server { server_name www.wangjinghong.com;\n    location ^~ /api/ { proxy_pass http://127.0.0.1:8000; }\n  }\n}\n"
        )
        self.assertFalse(
            remote_server._has_active_server_collect_log_redaction(
                multi_vhost_leak
            )
        )
        # Real Nginx 1.24 `nginx -T` multi-section dump (`# configuration file <path>:` with unexpanded `include` inside server{})
        real_nginx_t_dump = (
            "# configuration file /etc/nginx/nginx.conf:\n"
            "http {\n"
            "    include /etc/nginx/sites-enabled/*;\n"
            "}\n"
            "# configuration file /etc/nginx/sites-enabled/wangjinghong:\n"
            "server {\n"
            "    server_name www.wangjinghong.com;\n"
            "    include /etc/nginx/snippets/wangjinghong-api.conf;\n"
            "    location / { try_files $uri /index.html; }\n"
            "}\n"
            "server {\n"
            "    server_name wangjinghong.com;\n"
            "    return 301 https://www.wangjinghong.com$request_uri;\n"
            "}\n"
            "# configuration file /etc/nginx/snippets/wangjinghong-api.conf:\n"
            f"{nginx_conf}\n"
        )
        self.assertTrue(
            remote_server._has_active_server_collect_log_redaction(
                real_nginx_t_dump
            )
        )
        # Negative multi-section `nginx -T` regressions:
        # 1) Back-to-back `include a; include b;` on the same line where `b` has unredacted `/api/` -> False!
        same_line_dual_include_leak = (
            "# configuration file /etc/nginx/nginx.conf:\n"
            "http { include /etc/nginx/a.conf; include /etc/nginx/b.conf; }\n"
            "# configuration file /etc/nginx/a.conf:\n"
            f"server {{ server_name a.test;\n{nginx_conf}\n}}\n"
            "# configuration file /etc/nginx/b.conf:\n"
            "server { server_name www.wangjinghong.com; location ^~ /api/ { proxy_pass http://127.0.0.1:8000; } }\n"
        )
        self.assertFalse(
            remote_server._has_active_server_collect_log_redaction(
                same_line_dual_include_leak
            )
        )
        # 2) Cross-directory glob (`snippets/*.conf` MUST NOT match `snippets/sub/api.conf`!) -> False!
        cross_dir_glob_leak = (
            "# configuration file /etc/nginx/nginx.conf:\n"
            "http {\n"
            "  server { server_name demo.test; include /etc/nginx/snippets/sub/api.conf; }\n"
            "  server { server_name www.wangjinghong.com; include /etc/nginx/snippets/*.conf; location ^~ /api/ { proxy_pass http://127.0.0.1:8000; } }\n"
            "}\n"
            "# configuration file /etc/nginx/snippets/sub/api.conf:\n"
            f"{nginx_conf}\n"
        )
        self.assertFalse(
            remote_server._has_active_server_collect_log_redaction(
                cross_dir_glob_leak
            )
        )
        # 3) Quoted fake `include` string inside `add_header` MUST NOT inject snippet into unredacted server -> False!
        quoted_include_leak = (
            "# configuration file /etc/nginx/nginx.conf:\n"
            "http {\n"
            "  server { server_name demo.test; include /etc/nginx/snippets/api.conf; }\n"
            '  server { server_name www.wangjinghong.com; add_header X-Info "v; include /etc/nginx/snippets/api.conf; t"; location ^~ /api/ { proxy_pass http://127.0.0.1:8000; } }\n'
            "}\n"
            "# configuration file /etc/nginx/snippets/api.conf:\n"
            f"{nginx_conf}\n"
        )
        self.assertFalse(
            remote_server._has_active_server_collect_log_redaction(
                quoted_include_leak
            )
        )
        # 4) Exceeding MAX_NGINX_INCLUDE_DEPTH (18 nested levels) MUST fail-closed (`False`) even when leaf is benign!
        shallow_chain = [
            "# configuration file /etc/nginx/nginx.conf:\nhttp {\n"
            f"  server {{ server_name ok.test;\n{nginx_conf}\n  }}\n"
            "  include /etc/nginx/s0.conf;\n}\n"
            "# configuration file /etc/nginx/s0.conf:\ninclude /etc/nginx/s1.conf;\n"
            "# configuration file /etc/nginx/s1.conf:\n# benign shallow leaf\n"
        ]
        self.assertTrue(
            remote_server._has_active_server_collect_log_redaction(
                "".join(shallow_chain)
            )
        )
        deep_chain = [
            "# configuration file /etc/nginx/nginx.conf:\nhttp {\n"
            f"  server {{ server_name ok.test;\n{nginx_conf}\n  }}\n"
            "  include /etc/nginx/d0.conf;\n}\n"
        ]
        for d_idx in range(18):
            deep_chain.append(
                f"# configuration file /etc/nginx/d{d_idx}.conf:\ninclude /etc/nginx/d{d_idx + 1}.conf;\n"
            )
        deep_chain.append(
            "# configuration file /etc/nginx/d18.conf:\n# benign leaf — only depth guard can reject this!\n"
        )
        self.assertFalse(
            remote_server._has_active_server_collect_log_redaction(
                "".join(deep_chain)
            )
        )
        # 5) Unresolved non-glob literal `include` missing from sections MUST fail-closed (`False`)!
        missing_literal_include = (
            "# configuration file /etc/nginx/nginx.conf:\n"
            "http {\n"
            f"  server {{ server_name ok.test;\n{nginx_conf}\n  }}\n"
            "  include /etc/nginx/missing-vhost.conf;\n"
            "}\n"
        )
        self.assertFalse(
            remote_server._has_active_server_collect_log_redaction(
                missing_literal_include
            )
        )
        # 6) Unredacted first vhost BEFORE redacted second vhost (`http { server ...; server ...; }`) -> False!
        unredacted_first_vhost = (
            "# configuration file /etc/nginx/nginx.conf:\n"
            "http { include /etc/nginx/sites-enabled/*; }\n"
            "# configuration file /etc/nginx/sites-enabled/01-unredacted:\n"
            "server { server_name www.wangjinghong.com; location /api/ { proxy_pass http://127.0.0.1:8000; } }\n"
            "# configuration file /etc/nginx/sites-enabled/02-redacted:\n"
            f"server {{ server_name ok.test;\n{nginx_conf}\n}}\n"
        )
        self.assertFalse(
            remote_server._has_active_server_collect_log_redaction(
                unredacted_first_vhost
            )
        )
        # 7) Unquoted URL fragment (`https://example.org/#docs;`) MUST NOT swallow `;` and skip next `include` -> False!
        url_fragment_before_include = (
            "# configuration file /etc/nginx/nginx.conf:\n"
            "http {\n"
            f"  server {{ server_name ok.test;\n{nginx_conf}\n  }}\n"
            "  add_header Link https://example.org/#docs;\n"
            "  include /etc/nginx/b.conf;\n"
            "}\n"
            "# configuration file /etc/nginx/b.conf:\n"
            "server { server_name www.wangjinghong.com; location ^~ /api/ { proxy_pass http://127.0.0.1:8000; } }\n"
        )
        self.assertFalse(
            remote_server._has_active_server_collect_log_redaction(
                url_fragment_before_include
            )
        )
        # 8) POSIX character class glob (`[[:digit:]]*.conf` / `[a-z[:digit:]]*.conf`) or unvisited section MUST fail-closed (`False`)!
        for bracket_pat in ("[[:digit:]]*.conf", "[a-z[:digit:]]*.conf", "[^0]*.conf"):
            posix_class_leak = (
                "# configuration file /etc/nginx/nginx.conf:\n"
                "http {\n"
                f"  server {{ server_name ok.test;\n{nginx_conf}\n  }}\n"
                f"  include /etc/nginx/conf.d/{bracket_pat};\n"
                "}\n"
                "# configuration file /etc/nginx/conf.d/10-b.conf:\n"
                "server { server_name www.wangjinghong.com; location ^~ /api/ { proxy_pass http://127.0.0.1:8000; } }\n"
            )
            self.assertFalse(
                remote_server._has_active_server_collect_log_redaction(
                    posix_class_leak
                )
            )
        # 9) Duplicate `# configuration file` header (e.g. pasted inside comment) MUST fail-closed (`False`)!
        duplicate_header_leak = (
            "# configuration file /etc/nginx/nginx.conf:\n"
            "http { include /etc/nginx/a.conf; }\n"
            "# configuration file /etc/nginx/a.conf:\n"
            f"server {{ server_name ok.test;\n{nginx_conf}\n}}\n"
            "# configuration file /etc/nginx/a.conf:\n"
            "server { server_name www.wangjinghong.com; location ^~ /api/ { proxy_pass http://127.0.0.1:8000; } }\n"
        )
        self.assertFalse(
            remote_server._has_active_server_collect_log_redaction(
                duplicate_header_leak
            )
        )
        # 10) Headerless fallback containing an unexpanded `include` MUST fail-closed (`False`)!
        self.assertFalse(
            remote_server._has_active_server_collect_log_redaction(
                f"http {{ server {{ server_name ok.test;\n{nginx_conf}\n}} include /etc/nginx/other.conf; }}\n"
            )
        )
        # 11) Orphan `# configuration file` section never referenced by `include` MUST fail-closed via `visited` parity!
        orphan_section_dump = (
            "# configuration file /etc/nginx/nginx.conf:\n"
            f"http {{ server {{ server_name ok.test;\n{nginx_conf}\n}} }}\n"
            "# configuration file /etc/nginx/orphan.conf:\n"
            "# unreferenced benign section proving visited != set(sections.keys()) rejects orphan sections\n"
        )
        self.assertFalse(
            remote_server._has_active_server_collect_log_redaction(
                orphan_section_dump
            )
        )
        # 12) Directory-qualified (`*.conf/`), trailing-space quoted (`"snippets/*.conf "`), or backslash-escaped
        # (`"snippets/\*.conf"`) glob patterns MUST NOT falsely inject first vhost's redaction snippet into second vhost!
        for tricky_inc in (
            "include snippets/*.conf/;",
            "include snippets/*.conf/.;",
            "include snippets/missing/../*.conf;",
            'include "snippets/*.conf ";',
            r'include "snippets/\*.conf";',
        ):
            with self.subTest(tricky_inc=tricky_inc):
                tricky_glob_leak = (
                    "# configuration file /etc/nginx/nginx.conf:\n"
                    "http {\n"
                    "  server { server_name ok.test; include /etc/nginx/snippets/api.conf; }\n"
                    f"  server {{ server_name leak.test; {tricky_inc} location ^~ /api/ {{ proxy_pass http://127.0.0.1:8000; }} }}\n"
                    "}\n"
                    "# configuration file /etc/nginx/snippets/api.conf:\n"
                    f"{nginx_conf}\n"
                )
                self.assertFalse(
                    remote_server._has_active_server_collect_log_redaction(
                        tricky_glob_leak
                    )
                )
        # 13) Unquoted apostrophe inside token (`add_header X-Article don't;`) MUST NOT swallow subsequent unredacted vhost!
        unquoted_apostrophe_leak = (
            "# configuration file /etc/nginx/nginx.conf:\n"
            "http {\n"
            f"  server {{ server_name ok.test;\n{nginx_conf}\n  }}\n"
            "  server { server_name leak.test; add_header X-Article don't; location ^~ /api/ { proxy_pass http://127.0.0.1:8000; } }\n"
            "}\n"
        )
        self.assertFalse(
            remote_server._has_active_server_collect_log_redaction(
                unquoted_apostrophe_leak
            )
        )
        unquoted_apostrophe_ok = (
            "# configuration file /etc/nginx/nginx.conf:\n"
            "http {\n"
            f"  server {{ server_name ok.test; add_header X-Article don't;\n{nginx_conf}\n  }}\n"
            "}\n"
        )
        self.assertTrue(
            remote_server._has_active_server_collect_log_redaction(
                unquoted_apostrophe_ok
            )
        )
        # 14) Quoted API location (`location ^~ "/api/"`), slashless (`location ^~ /api`), or regex (`location ~ ^/api/`)
        # on an unredacted vhost MUST all be recognized as API-serving and rejected!
        for api_loc_variant in (
            'location ^~ "/api/"',
            "location ^~ /api",
            "location ^~/api/",
            "location =/api/analytics/collect/",
            "location ~ ^/api/",
            "location ~^/api/",
            "location ~*^/api/",
            'location ~* "^/api/analytics/"',
            "location / { proxy_pass http://127.0.0.1:8000; }",
            "location / { try_files $uri @app; } location @app { proxy_pass http://127.0.0.1:8000; }",
        ):
            with self.subTest(api_loc_variant=api_loc_variant):
                variant_body = (
                    api_loc_variant
                    if "{" in api_loc_variant
                    else f"{api_loc_variant} {{ proxy_pass http://127.0.0.1:8000; }}"
                )
                api_variant_leak = (
                    "# configuration file /etc/nginx/nginx.conf:\n"
                    "http {\n"
                    f"  server {{ server_name ok.test;\n{nginx_conf}\n  }}\n"
                    f"  server {{ server_name leak.test; {variant_body} }}\n"
                    "}\n"
                )
                self.assertFalse(
                    remote_server._has_active_server_collect_log_redaction(
                        api_variant_leak
                    )
                )
        # 15) Certbot-style `if ($host = "example.com")` where `)` immediately follows closing quote MUST succeed!
        certbot_if_ok = (
            "# configuration file /etc/nginx/nginx.conf:\n"
            "http {\n"
            f"  server {{ server_name ok.test;\n{nginx_conf}\n  }}\n"
            '  server { server_name redirect.test; if ($host = "redirect.test") { return 301 https://ok.test$request_uri; } }\n'
            "}\n"
        )
        self.assertTrue(
            remote_server._has_active_server_collect_log_redaction(
                certbot_if_ok
            )
        )
        # ExecStart pointing to gunicorn_conf.py.old -> REJECTED!
        self.assertFalse(
            remote_server._exec_start_has_exact_gunicorn_conf(
                "/opt/wangjinghong/shared/venv/bin/gunicorn --config /opt/wangjinghong/shared/gunicorn_conf.py.old config.wsgi:application",
                {"/opt/wangjinghong/shared/gunicorn_conf.py"},
            )
        )

        # Custom non-default app_root MUST NOT silently skip host logging preflight!
        with tempfile.TemporaryDirectory(prefix="ceilf6-custom-root-") as ctmp:
            custom_cfg = remote_server.DeployConfig(
                app_root=Path(ctmp) / "opt" / "custom-app",
                etc_env=Path(ctmp) / "custom-etc" / "server.env",
                var_dir=Path(ctmp) / "var" / "custom",
                lock_file=Path(ctmp) / "run" / "custom.lock",
                systemd_unit_path=Path(ctmp) / "missing.service",
                nginx_snippet_path=Path(ctmp) / "missing-nginx.conf",
            )
            with self.assertRaises(remote_server.DeployError):
                remote_server._validate_analytics_host_logging_preflight(
                    custom_cfg, staged_server=SERVER_SRC_DIR
                )
            # Even with systemd_unit_path=None & nginx_snippet_path=None under custom app_root + custom sandbox etc_env,
            # preflight resolves <etc>/systemd/system/... and fails closed when missing!
            custom_etc_env = (
                Path(ctmp) / "etc" / "wangjinghong" / "server.env"
            )
            custom_etc_env.parent.mkdir(parents=True, exist_ok=True)
            custom_etc_env.write_text("DJANGO_DEBUG=false\n", encoding="utf-8")
            default_path_custom_root_cfg = remote_server.DeployConfig(
                app_root=Path(ctmp) / "opt" / "custom-app",
                etc_env=custom_etc_env,
                var_dir=Path(ctmp) / "var" / "custom",
                lock_file=Path(ctmp) / "run" / "custom.lock",
            )
            with self.assertRaises(remote_server.DeployError):
                remote_server._validate_analytics_host_logging_preflight(
                    default_path_custom_root_cfg, staged_server=SERVER_SRC_DIR
                )

        service_text = API_SERVICE_UNIT.read_text(encoding="utf-8")
        self.assertIn(
            "--config /opt/wangjinghong/shared/gunicorn_conf.py", service_text
        )

        # Verify real gunicorn --check-config loads site/deploy/gunicorn_conf.py cleanly
        gunicorn_bin = Path(sys.executable).resolve().parent / "gunicorn"
        if gunicorn_bin.is_file():
            chk = subprocess.run(
                [
                    str(gunicorn_bin),
                    "--check-config",
                    "--config",
                    str(DEPLOY_DIR / "gunicorn_conf.py"),
                    "config.wsgi:application",
                ],
                cwd=str(SERVER_SRC_DIR),
                env={**os.environ, "DJANGO_DEBUG": "true"},
                capture_output=True,
                text=True,
            )
            self.assertEqual(chk.returncode, 0, chk.stderr)

        # Verify PrivacySafeGunicornLogger suppresses /api/analytics/collect(/) ONLY
        logged_paths: list[str] = []
        with unittest.mock.patch.object(
            gunicorn_conf.Logger,
            "access",
            autospec=True,
            side_effect=lambda _self, _resp, _req, env, _rt: logged_paths.append(
                env.get("PATH_INFO", "")
            ),
        ):
            logger_inst = object.__new__(
                gunicorn_conf.PrivacySafeGunicornLogger
            )
            logger_inst.access(
                None, None, {"PATH_INFO": "/api/analytics/collect/"}, None
            )
            logger_inst.access(
                None, None, {"PATH_INFO": "/api/analytics/collect"}, None
            )
            logger_inst.access(None, None, {"PATH_INFO": "/api/health/"}, None)
            logger_inst.access(
                None, None, {"PATH_INFO": "/api/notes/demo/comments/"}, None
            )
        self.assertEqual(
            logged_paths, ["/api/health/", "/api/notes/demo/comments/"]
        )

        # Custom non-root service_user binding & root refusal
        with self.assertRaises(analytics_manage.AnalyticsManageError):
            analytics_manage.resolve_service_identity("root")
        with self.assertRaises(analytics_manage.AnalyticsManageError):
            analytics_manage.resolve_service_identity("0")
        bound_custom = analytics_manage.render_bound_script(
            app_root=Path("/opt/custom"),
            var_dir=Path("/var/lib/custom"),
            lock_file=Path("/run/lock/custom.lock"),
            env_file=Path("/etc/custom/server.env"),
            service_user="custom_analytics_svc",
        )
        self.assertIn(
            "DEFAULT_SERVICE_USER = 'custom_analytics_svc'", bound_custom
        )
        self.assertIn(
            "DEFAULT_SERVICE_GROUP = 'custom_analytics_svc'", bound_custom
        )
        self.assertIn("INSTALLED_PRODUCTION_WRAPPER = True", bound_custom)

        # Strict argument allowlist: malformed `--vid-stdin=<uuid>`, `--vid-s=<uuid>`,
        # positional UUIDs, or invalid UUIDs MUST be rejected BEFORE systemd-run without echoing raw input!
        leak_uuid = "550e8400-e29b-41d4-a716-446655440000"
        for bad_inspect_args in (
            [f"--vid-stdin={leak_uuid}"],
            [f"--vid-s={leak_uuid}"],
            ["--vid-stdin", leak_uuid],
            [leak_uuid],
            ["--vid", "not-a-valid-uuid-probe"],
            ["--vid", leak_uuid, "--unknown-flag"],
            ["--day", "2026-12-12"],  # missing mode flag
            ["--all"],  # missing --summary mode flag
            ["--summary"],  # --summary requires --day or --all
            ["--summary", "--all", "--day", "2026-12-12"],  # conflicting --all and --day
            ["--summary", "--day=2026-12-12", "--all"],  # conflicting --day and --all
            ["--summary", "--all", "--all"],  # duplicate --all
            ["--summary", "--all=1"],  # malformed --all
            ["--rollup", "--all"],  # --all forbidden outside --summary
            ["--raw-day", "2026-12-12", "--all"],  # --all forbidden with --raw-day
            ["--vid", leak_uuid, "--all"],  # --all forbidden with --vid
            ["--vid-stdin", "--all"],  # --all forbidden with --vid-stdin
            ["--raw-day", "2026-12-12", "--day", "2026-12-12"],  # conflicting --day
            ["--rollup", "--summary", "--day", "2026-12-12"],  # conflicting modes
        ):
            with self.subTest(bad_inspect_args=bad_inspect_args):
                with self.assertRaises(
                    analytics_manage.AnalyticsManageError
                ) as arg_err:
                    analytics_manage.prepare_systemd_run(
                        "analytics_inspect", bad_inspect_args, env={}
                    )
                self.assertNotIn(leak_uuid, str(arg_err.exception))
                self.assertNotIn("not-a-valid-uuid-probe", str(arg_err.exception))

        # Valid analytics_inspect modes (`--summary --day`, `--summary --all`, `--rollup`, `--rollup --day`, `--raw-day`)
        for ok_inspect_args in (
            ["--summary", "--day", "2026-12-12"],
            ["--summary", "--all"],
            ["--all", "--summary"],
            ["--rollup"],
            ["--rollup", "--day=2026-12-12"],
            ["--raw-day", "2026-12-12"],
        ):
            cmd_ok, stdin_ok = analytics_manage.prepare_systemd_run(
                "analytics_inspect", ok_inspect_args, env={}
            )
            self.assertIsNone(stdin_ok)
            self.assertIn("analytics_inspect", cmd_ok)

    def test_rejects_unknown_subcommands_and_forbids_non_contract_overrides(
        self,
    ) -> None:
        for bad_argv in (
            [],
            ["migrate"],
            ["shell"],
            ["dbshell"],
            ["runserver"],
            ["--help"],
            ["analytics_inspect;id"],
        ):
            with self.subTest(argv=bad_argv):
                err = io.StringIO()
                with redirect_stderr(err):
                    rc = analytics_manage.main(bad_argv, env={})
                self.assertNotEqual(rc, 0)

        # Only the 4 contract variables may take effect; WorkingDirectory, interpreter,
        # User/Group, and Environment= values are NOT independently overridable.
        sneaky_env = {
            "ANALYTICS_MANAGE_APP_ROOT": "/tmp/sbx-app",
            "ANALYTICS_MANAGE_LOCK_FILE": "/tmp/sbx.lock",
            "ANALYTICS_MANAGE_ENV_FILE": "/tmp/sbx.env",
            "ANALYTICS_MANAGE_SYSTEMD_RUN": "/tmp/bin/fake-systemd-run",
            "ANALYTICS_MANAGE_WORKDIR": "/tmp/evil-workdir",
            "ANALYTICS_MANAGE_PYTHON": "/tmp/evil-python",
            "ANALYTICS_MANAGE_USER": "root",
            "SQLITE_PATH": "/tmp/evil.sqlite3",
        }
        cmd = analytics_manage.build_systemd_run_command(
            "analytics_rollup", ["--retain-days", "180"], env=sneaky_env
        )
        self.assertEqual(cmd[0], "/tmp/bin/fake-systemd-run")
        self.assertIn("--property=User=www-data", cmd)
        self.assertIn("--property=Group=www-data", cmd)
        self.assertIn(
            "--property=WorkingDirectory=/tmp/sbx-app/current/server", cmd
        )
        self.assertIn("--property=EnvironmentFile=/tmp/sbx.env", cmd)
        self.assertIn(
            "--property=Environment=EMAIL_FILE_PATH=/var/lib/wangjinghong/mail",
            cmd,
        )
        sep_idx = cmd.index("--")
        self.assertEqual(
            cmd[sep_idx + 1 :],
            [
                "/tmp/sbx-app/shared/venv/bin/python",
                "manage.py",
                "analytics_rollup",
                "--retain-days",
                "180",
            ],
        )

    def test_salt_policy_parity_and_idempotent_append_handles_no_newline_and_indented_keys(
        self,
    ) -> None:
        if str(SERVER_SRC_DIR) not in sys.path:
            sys.path.insert(0, str(SERVER_SRC_DIR))
        from config import env as server_env

        self.assertEqual(
            remote_server._INSECURE_VISITOR_SALTS,
            server_env.INSECURE_VISITOR_SALTS,
        )
        self.assertEqual(
            remote_server._MIN_PRODUCTION_VISITOR_SALT_LENGTH,
            server_env.MIN_PRODUCTION_VISITOR_SALT_LENGTH,
        )
        self.assertEqual(
            remote_server._MIN_PRODUCTION_VISITOR_SALT_UNIQUE_CHARS,
            server_env.MIN_PRODUCTION_VISITOR_SALT_UNIQUE_CHARS,
        )

        # Extract the actual README §3 bash snippet and substitute target path
        readme_text = (DEPLOY_DIR / "README.md").read_text(encoding="utf-8")
        match = re.search(
            r"```bash\n(\s*\(\n\s*umask 077\n\s*python3 - /etc/wangjinghong/server\.env <<'PY'[\s\S]*?\n\s*PY\n\s*\))\n\s*```",
            readme_text,
        )
        self.assertIsNotNone(
            match, "Could not locate README §3 idempotent salt append snippet"
        )
        assert match is not None
        readme_template = "\n".join(
            line[2:] if line.startswith("  ") else line
            for line in match.group(1).splitlines()
        )

        tmp_dir = Path(tempfile.mkdtemp(prefix="salt-append-test-"))
        self.addCleanup(shutil.rmtree, tmp_dir, True)

        for label, runner in (
            (
                "readme_snippet",
                lambda p: subprocess.run(
                    [
                        "bash",
                        "-euo",
                        "pipefail",
                        "-c",
                        readme_template.replace(
                            "/etc/wangjinghong/server.env", str(p)
                        ),
                    ],
                    capture_output=True,
                    text=True,
                ),
            ),
            (
                "preflight_hint",
                lambda p: subprocess.run(
                    [
                        "bash",
                        "-euo",
                        "pipefail",
                        "-c",
                        remote_server._upgrade_salt_command_hint(p),
                    ],
                    capture_output=True,
                    text=True,
                ),
            ),
            (
                "python_helper",
                lambda p: remote_server.ensure_visitor_salt_in_env_file(p),
            ),
        ):
            with self.subTest(runner=label):
                env_file = tmp_dir / f"{label}.env"
                # 1. File WITHOUT trailing newline on last line!
                env_file.write_text(
                    "DJANGO_DEBUG=false\nDJANGO_TRUSTED_PROXY_COUNT=1",
                    encoding="utf-8",
                )
                os.chmod(env_file, 0o600)

                res1 = runner(env_file)
                if isinstance(res1, subprocess.CompletedProcess):
                    self.assertEqual(res1.returncode, 0, res1.stderr)
                parsed1 = runtime.load_and_validate_env_file(env_file)
                self.assertEqual(parsed1["DJANGO_TRUSTED_PROXY_COUNT"], "1")
                first_salt = parsed1["ANALYTICS_VISITOR_SALT"]
                self.assertTrue(
                    remote_server.is_strong_production_visitor_salt(first_salt)
                )

                # 2. Repeated execution MUST NOT rotate or duplicate existing salt!
                snapshot_after_first = env_file.read_text(encoding="utf-8")
                res2 = runner(env_file)
                if isinstance(res2, subprocess.CompletedProcess):
                    self.assertEqual(res2.returncode, 0, res2.stderr)
                self.assertEqual(
                    env_file.read_text(encoding="utf-8"), snapshot_after_first
                )

                # 3. Existing salt with leading indentation & spaces around '=' MUST be recognized & preserved!
                indented_salt = f"indented-{secrets.token_urlsafe(40)}"
                indented_file = tmp_dir / f"{label}-indented.env"
                indented_file.write_text(
                    f"DJANGO_DEBUG=false\n  ANALYTICS_VISITOR_SALT = {indented_salt}",
                    encoding="utf-8",
                )
                os.chmod(indented_file, 0o600)
                res3 = runner(indented_file)
                if isinstance(res3, subprocess.CompletedProcess):
                    self.assertEqual(res3.returncode, 0, res3.stderr)
                parsed3 = runtime.load_and_validate_env_file(indented_file)
                self.assertEqual(
                    parsed3["ANALYTICS_VISITOR_SALT"], indented_salt
                )
                self.assertEqual(
                    indented_file.read_text(encoding="utf-8").count(
                        "ANALYTICS_VISITOR_SALT"
                    ),
                    1,
                )


class AnalyticsManageSandboxIntegrationTests(unittest.TestCase):
    def test_deploy_installs_executable_helper_and_runs_inspect_without_email_file_path_in_env(
        self,
    ) -> None:
        sbx = DeploySandbox()
        self.addCleanup(sbx.close)

        fake_systemd_run = sbx.bin_dir / "fake-systemd-run"
        fake_systemd_run.write_text(
            _FAKE_SYSTEMD_RUN_TEMPLATE.format(sandbox_root=str(sbx.root)),
            encoding="utf-8",
        )
        fake_systemd_run.chmod(0o755)

        custom_lock_file = sbx.root / "custom-run-lock" / "site-custom.lock"
        sbx_unit_path = sbx.systemd_unit_path
        sbx_nginx_path = sbx.nginx_snippet_path
        # Start with legacy pre-analytics unit (both on disk and in systemd loaded state) and legacy nginx snippet
        legacy_unit_text = (
            API_SERVICE_UNIT.read_text(encoding="utf-8")
            .replace(
                "    --config /opt/wangjinghong/shared/gunicorn_conf.py \\\n",
                "",
            )
            .replace("/opt/wangjinghong", str(sbx.app_root))
        )
        sbx_unit_path.write_text(legacy_unit_text, encoding="utf-8")
        (sbx.root / "systemd_loaded_unit.service").write_text(
            legacy_unit_text, encoding="utf-8"
        )
        legacy_nginx = (DEPLOY_DIR / "nginx-wangjinghong.conf").read_text(
            encoding="utf-8"
        )
        sbx_nginx_path.write_text(
            legacy_nginx[
                : legacy_nginx.index(
                    "# Privacy-preserving page analytics beacon"
                )
            ]
            + legacy_nginx[legacy_nginx.index("# JSON API endpoints") :],
            encoding="utf-8",
        )

        # Intentionally omit systemd_unit_path and nginx_snippet_path while using a custom non-default app_root?
        # Here we use sbx.app_root with default None paths to prove auto-resolution works without explicit path overrides!
        cfg = remote_server.DeployConfig(
            app_root=sbx.app_root,
            etc_env=sbx.etc_env,
            var_dir=sbx.var_dir,
            lock_file=custom_lock_file,
            service_user="custom_sbx_svc",
            systemctl_bin=str(sbx.systemctl_bin),
            health_url=sbx.health_url,
            health_retries=15,
            health_interval=0.1,
        )

        # Stage pre-analytics release v0 (without analytics app) to verify code-only rollback compatibility too
        staged_v0 = sbx.clone_staged_server("v0")
        shutil.rmtree(staged_v0 / "analytics")
        v0_settings = staged_v0 / "config" / "settings.py"
        v0_settings.write_text(
            v0_settings.read_text(encoding="utf-8").replace(
                '    "analytics.apps.AnalyticsConfig",\n', ""
            ),
            encoding="utf-8",
        )
        v0_urls = staged_v0 / "config" / "urls.py"
        v0_urls.write_text(
            v0_urls.read_text(encoding="utf-8")
            .replace("from analytics.views import collect_view\n", "")
            .replace(
                '    path(\n        "api/analytics/collect/",\n        collect_view,\n        name="api-analytics-collect",\n    ),\n',
                "",
            ),
            encoding="utf-8",
        )
        remote_server.deploy_release(
            cfg, staged_server=staged_v0, release_id="v0-pre-analytics"
        )

        # Legacy server.env missing ANALYTICS_VISITOR_SALT (and lacking trailing LF!) MUST fail fast
        # before staging/switching current, and executing the preflight upgrade command must repair it cleanly!
        staged_v1 = sbx.clone_staged_server("v1")
        env_without_salt_no_lf = "\n".join(
            line
            for line in sbx.etc_env.read_text(encoding="utf-8").splitlines()
            if not line.startswith("ANALYTICS_VISITOR_SALT=")
        )  # intentionally no trailing '\n'
        sbx.etc_env.write_text(env_without_salt_no_lf, encoding="utf-8")
        os.chmod(sbx.etc_env, 0o600)
        with self.assertRaises(remote_server.DeployError) as missing_salt_cm:
            remote_server.deploy_release(
                cfg, staged_server=staged_v1, release_id="v1-missing-salt"
            )
        self.assertIn("ANALYTICS_VISITOR_SALT", str(missing_salt_cm.exception))
        self.assertIn("README.md", str(missing_salt_cm.exception))
        self.assertEqual(
            (sbx.app_root / "current").resolve(),
            (sbx.app_root / "releases" / "v0-pre-analytics").resolve(),
        )
        self.assertFalse(
            (sbx.app_root / "releases" / "v1-missing-salt").exists()
        )

        # Repair legacy server.env using the actual preflight append command (not full rewrite!)
        repair_proc = subprocess.run(
            [
                "bash",
                "-euo",
                "pipefail",
                "-c",
                remote_server._upgrade_salt_command_hint(sbx.etc_env),
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(repair_proc.returncode, 0, repair_proc.stderr)

        # Legacy systemd unit or Nginx snippet missing access-log redaction MUST ALSO fail preflight before staging!
        with self.assertRaises(remote_server.DeployError) as missing_unit_cm:
            remote_server.deploy_release(
                cfg, staged_server=staged_v1, release_id="v1-legacy-unit"
            )
        self.assertIn("gunicorn_conf.py", str(missing_unit_cm.exception))
        self.assertFalse(
            (sbx.app_root / "releases" / "v1-legacy-unit").exists()
        )

        # Sync unit ON DISK without `systemctl daemon-reload` -> runtime check (`NeedDaemonReload=yes`) MUST block!
        sbx_unit_path.write_text(
            API_SERVICE_UNIT.read_text(encoding="utf-8").replace(
                "/opt/wangjinghong", str(sbx.app_root)
            ),
            encoding="utf-8",
        )
        with self.assertRaises(remote_server.DeployError) as stale_daemon_cm:
            remote_server.deploy_release(
                cfg, staged_server=staged_v1, release_id="v1-stale-systemd"
            )
        self.assertIn("daemon-reload", str(stale_daemon_cm.exception))
        self.assertFalse(
            (sbx.app_root / "releases" / "v1-stale-systemd").exists()
        )

        # Run `systemctl daemon-reload`; legacy Nginx snippet on disk must still block preflight!
        subprocess.run([str(sbx.systemctl_bin), "daemon-reload"], check=True)
        with self.assertRaises(remote_server.DeployError) as missing_nginx_cm:
            remote_server.deploy_release(
                cfg, staged_server=staged_v1, release_id="v1-legacy-nginx"
            )
        self.assertIn("access_log off", str(missing_nginx_cm.exception))
        self.assertFalse(
            (sbx.app_root / "releases" / "v1-legacy-nginx").exists()
        )

        # Update Nginx snippet on disk, but omit `include` from main nginx.conf -> `nginx -T` check MUST block!
        sbx_nginx_path.write_text(
            (DEPLOY_DIR / "nginx-wangjinghong.conf").read_text(
                encoding="utf-8"
            ),
            encoding="utf-8",
        )
        sbx.nginx_main_conf.write_text(
            "http { server { } }\n", encoding="utf-8"
        )
        with self.assertRaises(
            remote_server.DeployError
        ) as unincluded_nginx_cm:
            remote_server.deploy_release(
                cfg, staged_server=staged_v1, release_id="v1-unincluded-nginx"
            )
        self.assertIn("nginx -T", str(unincluded_nginx_cm.exception))
        self.assertFalse(
            (sbx.app_root / "releases" / "v1-unincluded-nginx").exists()
        )

        # Back-to-back `include a; include glob*;` on the same line where second glob loads an unredacted API vhost MUST block!
        extra_vhosts_dir = sbx.nginx_main_conf.parent / "sites-enabled"
        extra_vhosts_dir.mkdir(parents=True, exist_ok=True)
        unredacted_vhost = extra_vhosts_dir / "02-unredacted.conf"
        unredacted_vhost.write_text(
            "server { server_name leak.test; location ^~ /api/ { proxy_pass http://127.0.0.1:8000; } }\n",
            encoding="utf-8",
        )
        redacted_vhost = extra_vhosts_dir / "01-redacted.conf"
        redacted_vhost.write_text(
            f"server {{ server_name ok.test;\n  include {sbx_nginx_path};\n}}\n",
            encoding="utf-8",
        )
        sbx.nginx_main_conf.write_text(
            f"http {{\n  include {redacted_vhost}; include {extra_vhosts_dir}/02-*.conf;\n}}\n",
            encoding="utf-8",
        )
        with self.assertRaises(
            remote_server.DeployError
        ) as back_to_back_leak_cm:
            remote_server.deploy_release(
                cfg, staged_server=staged_v1, release_id="v1-back-to-back-leak"
            )
        self.assertIn("nginx -T", str(back_to_back_leak_cm.exception))
        self.assertFalse(
            (sbx.app_root / "releases" / "v1-back-to-back-leak").exists()
        )

        # Restore `include` in main nginx.conf -> deploy succeeds with zero unredacted window!
        sbx.nginx_main_conf.write_text(
            f"http {{\n  server {{\n    include {sbx_nginx_path};\n  }}\n}}\n",
            encoding="utf-8",
        )
        remote_server.deploy_release(
            cfg, staged_server=staged_v1, release_id="v1-analytics"
        )

        installed = sbx.app_root / "shared" / "analytics-manage"
        self.assertTrue(installed.is_file())
        self.assertFalse(installed.is_symlink())
        self.assertEqual(stat.S_IMODE(installed.stat().st_mode), 0o755)
        first_line = installed.read_text(encoding="utf-8").splitlines()[0]
        self.assertEqual(first_line, "#!/usr/bin/python3")
        installed_gunicorn_conf = sbx.app_root / "shared" / "gunicorn_conf.py"
        self.assertTrue(installed_gunicorn_conf.is_file())
        self.assertEqual(
            stat.S_IMODE(installed_gunicorn_conf.stat().st_mode), 0o644
        )
        installed_source = installed.read_text(encoding="utf-8")
        self.assertIn(
            "DEFAULT_SERVICE_USER = 'custom_sbx_svc'",
            installed_source,
        )
        self.assertIn(
            f"DEFAULT_LOCK_FILE = Path({str(custom_lock_file.resolve())!r})",
            installed_source,
        )
        self.assertIn(
            f"DEFAULT_APP_ROOT = Path({str(sbx.app_root.resolve())!r})",
            installed_source,
        )
        self.assertIn(
            f"DEFAULT_VAR_DIR = Path({str(sbx.var_dir.resolve())!r})",
            installed_source,
        )
        self.assertIn(
            f"DEFAULT_ENV_FILE = Path({str(sbx.etc_env.resolve())!r})",
            installed_source,
        )

        # Do NOT inject ANALYTICS_MANAGE_APP_ROOT / LOCK_FILE / ENV_FILE / VAR_DIR:
        # the installed wrapper MUST forbid path overrides unconditionally and require explicit sandbox flag for exec overrides!
        base_clean_env = {
            k: v
            for k, v in os.environ.items()
            if not k.startswith("ANALYTICS_MANAGE_")
        }
        # Missing ANALYTICS_MANAGE_SANDBOX_MODE=1 with SYSTEMD_RUN override -> rejected!
        no_sbx_flag_proc = subprocess.run(
            [str(installed), "analytics_inspect", "--vid-stdin"],
            input=f"{uuid.uuid4()}\n",
            env={
                **base_clean_env,
                "ANALYTICS_MANAGE_SYSTEMD_RUN": str(fake_systemd_run),
            },
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(no_sbx_flag_proc.returncode, 0)
        self.assertIn(
            "ANALYTICS_MANAGE_SANDBOX_MODE=1", no_sbx_flag_proc.stderr
        )

        # Path override on installed production wrapper -> rejected even with SANDBOX_MODE=1!
        path_override_proc = subprocess.run(
            [str(installed), "analytics_inspect", "--vid-stdin"],
            input=f"{uuid.uuid4()}\n",
            env={
                **base_clean_env,
                "ANALYTICS_MANAGE_SANDBOX_MODE": "1",
                "ANALYTICS_MANAGE_LOCK_FILE": str(sbx.root / "bypass.lock"),
                "ANALYTICS_MANAGE_SYSTEMD_RUN": str(fake_systemd_run),
            },
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(path_override_proc.returncode, 0)
        self.assertIn("forbidden", path_override_proc.stderr.lower())

        minimal_exec_env = {
            **base_clean_env,
            "ANALYTICS_MANAGE_SANDBOX_MODE": "1",
            "ANALYTICS_MANAGE_SYSTEMD_RUN": str(fake_systemd_run),
        }

        # 1. Lock contention timeout on custom non-default lock_file via real installed executable subprocess
        maint_file = sbx.app_root / "shared" / ".maintenance"
        maint_file.write_text("maint\n", encoding="utf-8")
        try:
            holder = subprocess.Popen(
                [
                    sys.executable,
                    "-c",
                    "import fcntl, os, sys, time; "
                    "fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR, 0o600); "
                    "fcntl.flock(fd, fcntl.LOCK_EX); "
                    "sys.stdout.write('LOCKED\\n'); sys.stdout.flush(); "
                    "time.sleep(10)",
                    str(custom_lock_file),
                ],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            try:
                assert holder.stdout is not None
                self.assertEqual(holder.stdout.readline().strip(), "LOCKED")
                locked_proc = subprocess.run(
                    [
                        str(installed),
                        "analytics_inspect",
                        "--vid",
                        str(uuid.uuid4()),
                    ],
                    env={
                        **minimal_exec_env,
                        "ANALYTICS_MANAGE_LOCK_TIMEOUT_SEC": "0.25",
                    },
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(locked_proc.returncode, 1)
                # Must fail on custom lock timeout BEFORE checking .maintenance!
                self.assertIn("lock", locked_proc.stderr.lower())
                self.assertIn(str(custom_lock_file.resolve()), locked_proc.stderr)
                self.assertNotIn("maintenance", locked_proc.stderr.lower())
            finally:
                holder.terminate()
                holder.wait(timeout=5)
                if holder.stdout is not None:
                    holder.stdout.close()
                if holder.stderr is not None:
                    holder.stderr.close()

            # 2. Maintenance mode refusal AFTER acquiring lock (real installed executable subprocess, no path overrides)
            maint_proc = subprocess.run(
                [
                    str(installed),
                    "analytics_inspect",
                    "--vid",
                    str(uuid.uuid4()),
                ],
                env=minimal_exec_env,
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(maint_proc.returncode, 0)
            self.assertIn("maintenance", maint_proc.stderr.lower())
        finally:
            maint_file.unlink(missing_ok=True)

        # 3. Omit EMAIL_FILE_PATH from server.env while using filebased.EmailBackend,
        # and make release server dir read-only (0o555) so fallback to <WorkingDirectory>/var/mail would fail!
        env_without_mail = "\n".join(
            line
            for line in sbx.etc_env.read_text(encoding="utf-8").splitlines()
            if not line.startswith("EMAIL_FILE_PATH=")
        ) + "\n"
        sbx.etc_env.write_text(env_without_mail, encoding="utf-8")
        os.chmod(sbx.etc_env, 0o600)

        active_server_dir = (sbx.app_root / "current" / "server").resolve()
        os.chmod(active_server_dir, 0o555)
        try:
            probe_vid = str(uuid.uuid4())
            ok_proc = subprocess.run(
                [str(installed), "analytics_inspect", "--vid-stdin"],
                input=f"{probe_vid}\n",
                env=minimal_exec_env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(
                ok_proc.returncode,
                0,
                msg=f"analytics-manage failed:\nstdout={ok_proc.stdout}\nstderr={ok_proc.stderr}",
            )
            self.assertIn("count=0", ok_proc.stdout)

            rollup_inspect_proc = subprocess.run(
                [str(installed), "analytics_inspect", "--rollup"],
                env=minimal_exec_env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(
                rollup_inspect_proc.returncode,
                0,
                msg=f"analytics-manage --rollup failed:\nstdout={rollup_inspect_proc.stdout}\nstderr={rollup_inspect_proc.stderr}",
            )
            self.assertIn("total_markers=0", rollup_inspect_proc.stdout)
            self.assertIn("pending_recompute=0", rollup_inspect_proc.stdout)
            self.assertIn("raw_floor=NULL", rollup_inspect_proc.stdout)

            summary_all_proc = subprocess.run(
                [str(installed), "analytics_inspect", "--summary", "--all"],
                env=minimal_exec_env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(
                summary_all_proc.returncode,
                0,
                msg=f"analytics-manage --summary --all failed:\nstdout={summary_all_proc.stdout}\nstderr={summary_all_proc.stderr}",
            )
            self.assertIn("range=all start=", summary_all_proc.stdout)
            self.assertIn("site_pv=0", summary_all_proc.stdout)
        finally:
            os.chmod(active_server_dir, 0o755)

        # 4. Failed deploy and failed rollback with altered DeployConfig MUST NOT overwrite installed wrapper binding!
        sbx.write_env_file()
        prior_wrapper_text = installed.read_text(encoding="utf-8")
        altered_cfg = dataclasses.replace(
            cfg,
            lock_file=sbx.root / "custom-run-lock" / "failed-attempt.lock",
            service_user="failed_attempt_svc",
        )
        staged_v2_fail = sbx.clone_staged_server("v2-fail")
        (sbx.root / "fail_next_restart").write_text("1", encoding="utf-8")
        with self.assertRaises(remote_server.DeployError):
            remote_server.deploy_release(
                altered_cfg,
                staged_server=staged_v2_fail,
                release_id="v2-fail-restart",
            )
        self.assertEqual(
            installed.read_text(encoding="utf-8"), prior_wrapper_text
        )

        (sbx.root / "fail_next_restart").write_text("1", encoding="utf-8")
        with self.assertRaises(remote_server.DeployError):
            remote_server.rollback_release(altered_cfg)
        self.assertEqual(
            installed.read_text(encoding="utf-8"), prior_wrapper_text
        )

        # Also exercise `_restore_analytics_manage_bytes` AFTER health check & wrapper write succeed
        # by injecting a post-write failure in `_hist.record_activated_release`!
        staged_v2_postwrite = sbx.clone_staged_server("v2-postwrite")
        with (
            unittest.mock.patch.object(
                remote_server._hist,
                "record_activated_release",
                side_effect=OSError("simulated post-write commit failure"),
            ),
            self.assertRaises(remote_server.DeployError),
        ):
            remote_server.deploy_release(
                altered_cfg,
                staged_server=staged_v2_postwrite,
                release_id="v2-fail-postwrite",
            )
        self.assertEqual(
            installed.read_text(encoding="utf-8"), prior_wrapper_text
        )
        self.assertEqual(stat.S_IMODE(installed.stat().st_mode), 0o755)

        # 5. Code-only rollback to pre-analytics v0 succeeds and keeps shared/analytics-manage executable
        remote_server.rollback_release(cfg)
        self.assertTrue(installed.is_file())
        self.assertEqual(stat.S_IMODE(installed.stat().st_mode), 0o755)


if __name__ == "__main__":
    unittest.main()
