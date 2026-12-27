"""Validated deployment configuration; no implicit backend fallback."""

import ipaddress
import os
import re
from typing import Any, Literal, Self
from urllib.parse import urlsplit

from email_validator import EmailNotValidError, validate_email
from pydantic import Field, PrivateAttr, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

ModelBackend = Literal["mock", "ollama", "vllm", "llamacpp", "cloudflare"]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="ONESA_", extra="ignore", hide_input_in_errors=True
    )

    model_backend: ModelBackend = "mock"
    model_name: str = Field(default="Qwen/Qwen3-4B-Instruct-2507", min_length=1)
    model_max_output_tokens: int = Field(default=1024, ge=1, le=8192)
    model_context_length: int = Field(default=8192, ge=512, le=131072)
    model_quantization: str | None = Field(
        default=None, max_length=64, pattern=r"^[A-Za-z0-9_ .-]+$"
    )
    model_revision: str | None = Field(default=None, max_length=128, pattern=r"^[A-Za-z0-9_.-]+$")
    model_modalities: list[Literal["text", "vision", "speech"]] = Field(default=["text"])
    model_temperature: float = Field(default=0.7, ge=0, le=2)
    database_url: str | None = None
    public_origin: str = "http://localhost:3000"
    secure_cookies: bool = False
    session_hours: int = Field(default=24, ge=1, le=168)
    auth_rate_limit: int = Field(default=10, ge=1, le=1000)
    auth_hash_concurrency: int = Field(default=4, ge=1, le=16)
    knowledge_upload_concurrency: int = Field(default=1, ge=1, le=4)
    auth_peer_rate_limit: int = Field(default=100, ge=1, le=10000)
    registration_mode: Literal["open", "invitation"] = "open"
    identity_enabled: bool = False
    native_client_enabled: bool = False
    identity_mobile_enabled: bool = False
    # Enable after registering the app root as an allowed Auth0 logout URL.
    identity_browser_logout_enabled: bool = False
    identity_audience: str = ""
    identity_public_jwks: str = ""
    identity_mapping_issuer: str = ""
    identity_account_url: str = ""
    identity_issuer: str = ""
    identity_client_id: str = ""
    identity_client_secret: str = Field(default="", repr=False)
    identity_callback_url: str = ""
    identity_encryption_key: str = Field(default="", repr=False)
    # How long a managed Onesa sign-in can be renewed; the company limit is 30 days.
    identity_session_days: int = Field(default=30, ge=1, le=30)
    access_operator_user_ids: list[str] = Field(default_factory=list)
    auth_delivery_key: str = Field(default="", repr=False)
    mail_provider: Literal["disabled", "resend"] = "disabled"
    resend_api_key: str = Field(default="", repr=False)
    mail_from: str = ""
    mail_reply_to: str = ""
    invitation_hours: int = Field(default=48, ge=1, le=168)
    recovery_minutes: int = Field(default=10, ge=5, le=10)
    model_user_concurrency: int = Field(default=2, ge=1, le=32)
    model_global_concurrency: int = Field(default=8, ge=1, le=128)
    model_user_requests_per_minute: int = Field(default=20, ge=1, le=1000)
    model_global_requests_per_minute: int = Field(default=120, ge=1, le=10000)
    model_user_reserved_tokens_per_minute: int = Field(default=256000, ge=1024)
    model_global_reserved_tokens_per_minute: int = Field(default=1024000, ge=1024)
    knowledge_max_documents: int = Field(default=100, ge=1, le=10000)
    knowledge_user_text_bytes: int = Field(default=16 * 1024 * 1024, ge=256000)
    knowledge_global_text_bytes: int = Field(default=256 * 1024 * 1024, ge=256000)
    generation_timeout: float = Field(default=60, ge=1, le=120)
    # Workers AI includes 10,000 neurons per account per UTC day on every Workers plan
    # and bills more only on Workers Paid. The ceiling cannot be configured above it.
    cloudflare_daily_neuron_limit: int = Field(default=8000, ge=0, le=10000)
    model_base_url: str = ""
    model_api_key: str = ""
    embedding_backend: Literal["lexical", "http", "cloudflare"] = "lexical"
    embedding_name: str = "onesa-lexical-256-v1"
    embedding_base_url: str = ""
    embedding_api_key: str = ""
    metrics_token: str = ""
    embedding_revision: str = "1"
    embedding_query_instruction: str = Field(default="", max_length=800)
    documentation_sources_directory: str = "/app/docs-sources"
    documentation_engineering_user_ids: list[str] = Field(default_factory=list)
    environment: Literal["development", "test", "staging", "production"] = "development"
    industrial_demo_enabled: bool = False
    industrial_import_enabled: bool = False
    cybersecurity_enabled: bool = False
    cybersecurity_demo_enabled: bool = False
    cybersecurity_ai_enabled: bool = False
    cybersecurity_operator_user_ids: list[str] = Field(default_factory=list, max_length=10)
    digital_twins_enabled: bool = False
    digital_twins_demo_enabled: bool = False
    digital_twins_storage_directory: str = ""
    digital_twins_persistent_mount: bool = False
    consumer_inference_enabled: bool = False
    # Chat without an account. Visitors share a fixed slice of the free daily allocation,
    # so they can never use up what signed-in people need.
    guest_chat_enabled: bool = False
    # Shared only with this product's own web server, which attests each visitor.
    guest_proof_key: str = Field(default="", repr=False)
    guest_daily_messages: int = Field(default=25, ge=1, le=1000)
    guest_requests_per_minute: int = Field(default=12, ge=1, le=1000)
    guest_concurrency: int = Field(default=2, ge=1, le=16)
    guest_max_output_tokens: int = Field(default=700, ge=64, le=1024)
    guest_daily_neuron_limit: int = Field(default=2500, ge=0, le=5000)
    # One visitor's part of that slice; the longest question reserves about 460.
    guest_visitor_daily_neuron_limit: int = Field(default=625, ge=0, le=5000)

    loopback_tls_acceptance: bool = False
    # Runtime ledger attached by the application factory; never configuration.
    _neuron_budget: Any = PrivateAttr(default=None)

    @property
    def local_credentials_allowed(self) -> bool:
        if self.identity_enabled:
            return False
        if self.environment in {"development", "test"}:
            return urlsplit(self.public_origin).hostname in {"localhost", "127.0.0.1", "::1"}
        return (
            self.environment == "staging"
            and self.loopback_tls_acceptance
            and self.public_origin == "https://localhost:3443"
        )

    @field_validator("mail_from", "mail_reply_to")
    @classmethod
    def single_mail_address(cls, value: str) -> str:
        if not value:
            return value
        if len(value) > 320 or any(
            ord(character) < 32 or ord(character) == 127 for character in value
        ):
            raise ValueError("Mail headers require one address without control characters")
        try:
            validate_email(value, allow_display_name=True, check_deliverability=False)
        except EmailNotValidError:
            raise ValueError("Mail headers require one valid email address") from None
        # Keep explicitly configured values, including an existing verified domain.
        # Normalizing a header here would change an idempotent retry's payload.
        return value

    @field_validator("model_quantization", "model_revision", mode="before")
    @classmethod
    def optional_metadata(cls, value: str | None) -> str | None:
        return value or None

    @model_validator(mode="after")
    def production_defaults(self) -> Self:
        from uuid import UUID

        if self.identity_browser_logout_enabled and (
            not self.identity_enabled
            or not self.identity_audience
            or self.identity_issuer != "https://auth.onesa.eu/"
            or not self.public_origin.startswith("https://")
        ):
            raise ValueError("Browser sign-out requires managed Onesa identity and an HTTPS app")

        if self.identity_enabled:
            from cryptography.fernet import Fernet

            from app.onesa_identity import IdentityConfig

            IdentityConfig(
                self.identity_issuer,
                self.identity_client_id,
                self.identity_client_secret,
                self.identity_callback_url,
                "ai",
                self.environment in {"development", "test"},
                self.identity_audience,
                self.identity_public_jwks,
                self.identity_mapping_issuer,
                self.identity_account_url,
            )
            if self.identity_callback_url != self.public_origin + "/api/v1/auth/onesa/callback":
                raise ValueError("Identity callback must belong to this exact application origin")
            try:
                Fernet(self.identity_encryption_key.encode("ascii"))
            except (ValueError, TypeError, UnicodeError):
                raise ValueError(
                    "Identity requires a private 32-byte Fernet encryption key"
                ) from None

        if self.guest_chat_enabled and (not self.database_url or len(self.guest_proof_key) < 48):
            raise ValueError("Chat without an account requires a database and a 48-character key")
        if self.guest_chat_enabled and (
            self.guest_daily_neuron_limit * 2 > self.cloudflare_daily_neuron_limit
        ):
            raise ValueError("Visitors may use at most half of the daily free allowance")

        if self.identity_mobile_enabled and not self.identity_enabled:
            raise ValueError("Native identity sign-in requires shared Onesa identity")

        if any(str(UUID(value)) != value for value in self.cybersecurity_operator_user_ids):
            raise ValueError("Security operators require canonical configured user UUIDs")
        if self.cybersecurity_demo_enabled and self.environment == "production":
            raise ValueError("Cybersecurity demonstrations cannot seed production")
        if os.environ.get("RENDER") == "true" and self.environment not in {
            "staging",
            "production",
        }:
            raise ValueError("Render requires explicit staging or production configuration")
        origin = urlsplit(self.public_origin)
        if (
            not origin.hostname
            or origin.username
            or origin.password
            or origin.path
            or origin.query
            or origin.fragment
        ):
            raise ValueError("Public origin must be an exact origin without a path or credentials")
        if self.environment in {"staging", "production"}:
            if not self.secure_cookies or not self.public_origin.startswith("https://"):
                raise ValueError("Production requires HTTPS origin and Secure cookies")
            if not self.database_url or len(self.metrics_token) < 32:
                raise ValueError("Production requires database and a 32-character metrics token")
        if self.mail_provider != "disabled" and (
            len(self.auth_delivery_key) < 48 or not self.resend_api_key or not self.mail_from
        ):
            raise ValueError(
                "Authentication mail requires a persistent delivery key and sender credentials"
            )
        if self.model_backend == "cloudflare":
            if (
                not re.fullmatch(
                    r"https://api\.cloudflare\.com/client/v4/accounts/[a-f0-9]{32}/ai/v1/?",
                    self.model_base_url,
                )
                or len(self.model_api_key) < 32
                or self.model_name != "@cf/google/gemma-4-26b-a4b-it"
            ):
                raise ValueError(
                    "Cloudflare inference requires its account HTTPS endpoint, "
                    "token and reviewed model"
                )
        if self.model_backend == "llamacpp":
            endpoint = urlsplit(self.model_base_url)
            if (
                endpoint.scheme not in {"http", "https"}
                or not endpoint.hostname
                or endpoint.username
                or endpoint.password
                or endpoint.path not in {"/v1", "/v1/"}
                or endpoint.query
                or endpoint.fragment
            ):
                raise ValueError("llama.cpp requires its configured OpenAI-compatible /v1 endpoint")
        if self.embedding_backend == "cloudflare":
            if (
                not re.fullmatch(
                    r"https://api\.cloudflare\.com/client/v4/accounts/[a-f0-9]{32}/ai/?",
                    self.embedding_base_url,
                )
                or len(self.embedding_api_key) < 32
                or self.embedding_name != "@cf/qwen/qwen3-embedding-0.6b"
                or self.embedding_revision != "cf-qwen3-mrl256-v1"
            ):
                raise ValueError(
                    "Cloudflare embeddings require their account HTTPS endpoint, "
                    "token and versioned Qwen256 profile"
                )
        if self.environment == "production":
            if self.model_backend == "mock":
                raise ValueError("Production AI requires a configured real inference service")
            endpoint = urlsplit(self.model_base_url)
            host = (endpoint.hostname or "").lower().rstrip(".")
            local = host in {
                "localhost",
                "host.docker.internal",
                "inference",
                "ollama",
            } or host.endswith(".localhost")
            try:
                address = ipaddress.ip_address(host)
                local = (
                    local
                    or address.is_loopback
                    or address.is_unspecified
                    or address.is_link_local
                    or (
                        isinstance(address, ipaddress.IPv6Address)
                        and address.ipv4_mapped is not None
                        and address.ipv4_mapped.is_loopback
                    )
                )
            except ValueError:
                pass
            if (
                endpoint.scheme != "https"
                or local
                or not host
                or endpoint.username
                or endpoint.password
                or not self.model_api_key
            ):
                raise ValueError(
                    "Production inference requires an authenticated HTTPS "
                    "endpoint without development addresses"
                )
        if self.environment == "production" and self.embedding_backend == "http":
            endpoint = urlsplit(self.embedding_base_url)
            host = (endpoint.hostname or "").lower().rstrip(".")
            local = host in {"localhost", "host.docker.internal", "embeddings"} or host.endswith(
                ".localhost"
            )
            try:
                address = ipaddress.ip_address(host)
                local = (
                    local or address.is_loopback or address.is_unspecified or address.is_link_local
                )
            except ValueError:
                pass
            if (
                endpoint.scheme != "https"
                or not host
                or local
                or endpoint.username
                or endpoint.password
                or not self.embedding_api_key
            ):
                raise ValueError("Production embeddings require an authenticated HTTPS endpoint")
        return self
