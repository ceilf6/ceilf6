from __future__ import annotations

from django.apps import AppConfig


class TokenSigConfig(AppConfig):
    default_auto_field = "django.db.models.BigAutoField"
    name = "tokensig"
    verbose_name = "tokenSig 签名"
