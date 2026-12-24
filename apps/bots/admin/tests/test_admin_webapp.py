import hashlib
import hmac
import io
import json
import time
import threading
import unittest
import urllib.error
import urllib.request
from urllib.parse import urlencode
from unittest.mock import patch
from http.server import ThreadingHTTPServer
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

import admin_bot  # pyrefly: ignore[missing-import]
from admin_bot import (  # pyrefly: ignore[missing-import]
    create_admin_web_session,
    handle_admin_command,
    issue_admin_webapp_session,
    validate_webapp_init_data,
    verify_admin_web_session,
)


BOT_TOKEN = "123456:unit-test-bot-token"
SESSION_SECRET = "test-session-secret-with-enough-entropy"
ADMIN_ID = "274466315"
NODE_SESSION_FIXTURE = "eyJleHAiOjE4MDAwMDA5MDAsImlhdCI6MTgwMDAwMDAwMCwibm9uY2UiOiIwMTIzNDU2Nzg5YWJjZGVmZ2hpamtsbW4iLCJzdWIiOiIyNzQ0NjYzMTUifQ.v9ncP3Iu4sCAb-1Uay5RJIcXNqpHs0vhYYMPdmHQZGQ"


def signed_init_data(telegram_id=ADMIN_ID, auth_date=None):
    now = int(time.time()) if auth_date is None else int(auth_date)
    fields = {
        "auth_date": str(now),
        "query_id": "AAE-test-query",
        "user": json.dumps({"id": int(telegram_id), "first_name": "Test Admin"}, separators=(",", ":")),
    }
    data_check_string = "\n".join(f"{key}={value}" for key, value in sorted(fields.items()))
    secret_key = hmac.new(b"WebAppData", BOT_TOKEN.encode("utf-8"), hashlib.sha256).digest()
    fields["hash"] = hmac.new(secret_key, data_check_string.encode("utf-8"), hashlib.sha256).hexdigest()
    return urlencode(fields)


class AdminWebAppAuthTests(unittest.TestCase):
    def test_accepts_valid_telegram_init_data_before_server_company_authorization(self):
        claims = validate_webapp_init_data(signed_init_data(), BOT_TOKEN)

        self.assertEqual(claims["telegramId"], ADMIN_ID)
        self.assertEqual(claims["user"]["first_name"], "Test Admin")

    def test_validates_company_scoped_user_telegram_signature_before_server_authorization(self):
        claims = validate_webapp_init_data(signed_init_data(telegram_id="274466315"), BOT_TOKEN)
        self.assertEqual(claims["telegramId"], "274466315")

    def test_rejects_modified_init_data_hash(self):
        init_data = signed_init_data().replace("Test+Admin", "Other+Admin")

        with self.assertRaisesRegex(ValueError, "WEBAPP_AUTH_INVALID"):
            validate_webapp_init_data(init_data, BOT_TOKEN)

    def test_rejects_stale_auth_date(self):
        now = int(time.time())
        init_data = signed_init_data(auth_date=now - 301)

        with self.assertRaisesRegex(ValueError, "WEBAPP_AUTH_EXPIRED"):
            validate_webapp_init_data(init_data, BOT_TOKEN, now=now)

    def test_rejects_auth_date_too_far_in_future(self):
        now = int(time.time())
        init_data = signed_init_data(auth_date=now + 61)

        with self.assertRaisesRegex(ValueError, "WEBAPP_AUTH_INVALID"):
            validate_webapp_init_data(init_data, BOT_TOKEN, now=now)

    def test_rejects_malformed_user_and_leaves_access_decision_to_server(self):
        fields = {"auth_date": str(int(time.time())), "user": "not-json"}
        check = "\n".join(f"{key}={value}" for key, value in sorted(fields.items()))
        secret = hmac.new(b"WebAppData", BOT_TOKEN.encode(), hashlib.sha256).digest()
        fields["hash"] = hmac.new(secret, check.encode(), hashlib.sha256).hexdigest()
        malformed = urlencode(fields)

        with self.assertRaisesRegex(ValueError, "WEBAPP_AUTH_INVALID"):
            validate_webapp_init_data(malformed, BOT_TOKEN)
        claims = validate_webapp_init_data(signed_init_data(telegram_id="99887766"), BOT_TOKEN)
        self.assertEqual(claims["telegramId"], "99887766")

    def test_rejects_duplicate_parameters(self):
        init_data = signed_init_data() + "&auth_date=1"

        with self.assertRaisesRegex(ValueError, "WEBAPP_AUTH_INVALID"):
            validate_webapp_init_data(init_data, BOT_TOKEN)

    def test_short_lived_session_is_signed_and_verified(self):
        issued = create_admin_web_session(ADMIN_ID, SESSION_SECRET, now=1_800_000_000)
        claims = verify_admin_web_session(issued["token"], SESSION_SECRET, now=1_800_000_100)

        self.assertEqual(claims["telegramId"], ADMIN_ID)
        self.assertEqual(claims["expiresAt"], 1_800_000_900)

    def test_rejects_expired_and_tampered_sessions(self):
        issued = create_admin_web_session(ADMIN_ID, SESSION_SECRET, now=1_800_000_000)

        with self.assertRaisesRegex(ValueError, "ADMIN_SESSION_EXPIRED"):
            verify_admin_web_session(issued["token"], SESSION_SECRET, now=1_800_000_901)
        tampered = issued["token"][:-1] + ("A" if issued["token"][-1] != "A" else "B")
        with self.assertRaisesRegex(ValueError, "ADMIN_SESSION_INVALID"):
            verify_admin_web_session(tampered, SESSION_SECRET, now=1_800_000_100)

    def test_accepts_the_session_encoding_emitted_by_the_node_sync_api(self):
        claims = verify_admin_web_session(NODE_SESSION_FIXTURE, SESSION_SECRET, now=1_800_000_000)
        self.assertEqual(claims, {"telegramId": ADMIN_ID, "expiresAt": 1_800_000_900})

    def test_internal_session_exchange_uses_authoritative_server_company_scope(self):
        authorize = lambda method, route, payload: {
            "success": True,
            "access": {"companyIds": ["comp_novda"]},
        }
        with patch.object(admin_bot, "BOT_TOKEN", BOT_TOKEN), \
                patch.object(admin_bot, "ADMIN_WEBAPP_SESSION_SECRET", SESSION_SECRET), \
                patch.object(admin_bot, "api_request", side_effect=authorize) as api_request:
            result = issue_admin_webapp_session(signed_init_data())

        self.assertEqual(result["user"]["id"], int(ADMIN_ID))
        self.assertEqual(result["session"]["expiresAt"] - int(time.time()), 900)
        self.assertEqual(result["access"], {"companyIds": ["comp_novda"]})
        api_request.assert_called_once_with("POST", "/internal/admin/webapp/authorize", {"telegramId": ADMIN_ID})

        with patch.object(admin_bot, "BOT_TOKEN", BOT_TOKEN), \
                patch.object(admin_bot, "ADMIN_WEBAPP_SESSION_SECRET", SESSION_SECRET), \
                patch.object(admin_bot, "api_request", side_effect=RuntimeError("ADMIN_TELEGRAM_ID_NOT_AUTHORIZED")):
            with self.assertRaisesRegex(ValueError, "ADMIN_TELEGRAM_ID_NOT_AUTHORIZED"):
                issue_admin_webapp_session(signed_init_data())

    def test_company_admin_chat_is_a_webapp_launcher_not_an_operations_console(self):
        calls = []

        def api_request(method, route, payload=None):
            calls.append((method, route, payload))
            if route == "/internal/admin/webapp/authorize":
                return {"access": {"companyIds": ["comp_novda"]}}
            raise AssertionError(route)

        with patch.object(admin_bot, "api_request", side_effect=api_request):
            replies = [handle_admin_command("274466315", command) for command in (
                "/start", "/pending", "/approve request comp_novda admin",
                "/reject request sabab", "/revoke request", "/company comp_novda Novda",
                "/unbind comp_novda 180 8363499557",
            )]

        self.assertIn("WebApp", replies[0])
        self.assertTrue(all(reply is None for reply in replies[1:]))
        self.assertEqual([route for _, route, _ in calls], ["/internal/admin/webapp/authorize"])

    def test_admin_updates_ignore_group_and_mismatched_private_destinations(self):
        update = lambda chat_id, chat_type: {"message": {
            "chat": {"id": chat_id, "type": chat_type},
            "from": {"id": int(ADMIN_ID)}, "text": "/start"
        }}
        with patch.object(admin_bot, "api_request") as api_request, \
                patch.object(admin_bot, "send_message") as send_message:
            admin_bot.process_update(update(-100123, "group"))
            admin_bot.process_update(update(999, "private"))
        api_request.assert_not_called()
        send_message.assert_not_called()

    def test_admin_bot_has_no_license_signer(self):
        self.assertFalse(hasattr(admin_bot, "load_signer"))
        self.assertFalse(hasattr(admin_bot, "create_activation"))

    def test_configuration_does_not_require_an_admin_id_allowlist(self):
        def secret(name, *_args):
            return {"ADMIN_BOT_TOKEN": BOT_TOKEN, "NOVDA_ADMIN_API_TOKEN": "service-token",
                    "NOVDA_ADMIN_WEBAPP_SESSION_SECRET": SESSION_SECRET}.get(name, "")
        with patch.object(admin_bot, "read_secret", side_effect=secret), \
                patch.dict(admin_bot.os.environ, {"NOVDA_ADMIN_API_URL": "http://novda-api:3474",
                                                   "ADMIN_WEBAPP_URL": admin_bot.ADMIN_WEBAPP_CANONICAL_URL}):
            self.assertTrue(admin_bot.configure())

    def test_telegram_menu_is_unchanged_until_the_admin_webapp_health_marker_passes(self):
        with patch.object(admin_bot, "ADMIN_WEBAPP_URL", admin_bot.ADMIN_WEBAPP_CANONICAL_URL), \
                patch.object(admin_bot, "ADMIN_WEBAPP_READY", False), \
                patch.object(admin_bot, "admin_webapp_is_healthy", return_value=False), \
                patch.object(admin_bot, "telegram_request") as telegram_request:
            self.assertFalse(admin_bot.configure_admin_webapp_menu())
            telegram_request.assert_not_called()
            self.assertIsNone(admin_bot.admin_webapp_keyboard())

        with patch.object(admin_bot, "ADMIN_WEBAPP_URL", admin_bot.ADMIN_WEBAPP_CANONICAL_URL), \
                patch.object(admin_bot, "ADMIN_WEBAPP_READY", False), \
                patch.object(admin_bot, "admin_webapp_is_healthy", return_value=True), \
                patch.object(admin_bot, "telegram_request") as telegram_request:
            self.assertTrue(admin_bot.configure_admin_webapp_menu())
            telegram_request.assert_called_once_with("setChatMenuButton", {
                "menu_button": {
                    "type": "web_app",
                    "text": "📱 Boshqaruv Paneli",
                    "web_app": {"url": admin_bot.ADMIN_WEBAPP_CANONICAL_URL},
                }
            })
            keyboard = admin_bot.admin_webapp_keyboard()
            self.assertEqual(keyboard["inline_keyboard"][0][0]["web_app"]["url"], admin_bot.ADMIN_WEBAPP_CANONICAL_URL)

    def test_webapp_health_probe_requires_page_assets_and_protected_api_route(self):
        class FakeResponse:
            status = 200

            def __init__(self, body):
                self.body = body

            def __enter__(self):
                return self

            def __exit__(self, *_args):
                return False

            def read(self, _limit=-1):
                return self.body

        unauthorized_body = json.dumps({"success": False, "error": {"code": "ADMIN_SESSION_REQUIRED"}}).encode()
        auth_error = urllib.error.HTTPError(
            "http://novda-api:3474/api/admin/webapp/session", 401, "Unauthorized", {}, io.BytesIO(unauthorized_body)
        )
        with patch.object(admin_bot, "ADMIN_WEBAPP_URL", admin_bot.ADMIN_WEBAPP_CANONICAL_URL), \
                patch.object(admin_bot, "API_BASE_URL", "http://novda-api:3474"), \
                patch.object(admin_bot.urllib.request, "urlopen", side_effect=[
                    FakeResponse(b'<meta name="novda-admin-webapp-version"><script src="/admin-app/admin.js"></script>'),
                    FakeResponse(b"const API = '/api/admin/webapp'; telegram.initData"),
                    auth_error,
                ]) as urlopen:
            self.assertTrue(admin_bot.admin_webapp_is_healthy())
            self.assertEqual(urlopen.call_count, 3)

        with patch.object(admin_bot, "ADMIN_WEBAPP_URL", admin_bot.ADMIN_WEBAPP_CANONICAL_URL), \
                patch.object(admin_bot, "API_BASE_URL", "http://novda-api:3474"), \
                patch.object(admin_bot.urllib.request, "urlopen", return_value=FakeResponse(b"legacy page")):
            self.assertFalse(admin_bot.admin_webapp_is_healthy())

    def test_configured_admin_webapp_url_rejects_noncanonical_hosts(self):
        self.assertTrue(admin_bot.is_canonical_admin_webapp_url(admin_bot.ADMIN_WEBAPP_CANONICAL_URL))
        self.assertFalse(admin_bot.is_canonical_admin_webapp_url("https://legacy.invalid/webapp"))
        self.assertFalse(admin_bot.is_canonical_admin_webapp_url("https://sync.novdatextile.uz/other"))
        self.assertFalse(admin_bot.is_canonical_admin_webapp_url("https://sync.novdatextile.uz/admin-app?debug=1"))

    def test_internal_http_routes_require_service_auth_and_signing_is_unavailable(self):
        def authorize(method, route, payload):
            if payload.get("telegramId") != ADMIN_ID:
                raise RuntimeError("ADMIN_TELEGRAM_ID_NOT_AUTHORIZED")
            if payload.get("companyId") not in (None, "comp_novda"):
                raise RuntimeError("ADMIN_COMPANY_SCOPE_REQUIRED")
            return {"access": {"companyIds": ["comp_novda"]}}
        with patch.object(admin_bot, "BOT_TOKEN", BOT_TOKEN), \
                patch.object(admin_bot, "ADMIN_API_TOKEN", "internal-service-token"), \
                patch.object(admin_bot, "ADMIN_WEBAPP_SESSION_SECRET", SESSION_SECRET), \
                patch.object(admin_bot, "api_request", side_effect=authorize):
            server = ThreadingHTTPServer(("127.0.0.1", 0), admin_bot.HealthHandler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                base = f"http://127.0.0.1:{server.server_address[1]}"
                unauthenticated = urllib.request.Request(
                    f"{base}/internal/admin/webapp/session",
                    data=json.dumps({"initData": signed_init_data()}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with self.assertRaises(urllib.error.HTTPError) as denied:
                    urllib.request.urlopen(unauthenticated, timeout=3)
                self.assertEqual(denied.exception.code, 401)
                self.assertEqual(json.loads(denied.exception.read())["error"]["code"], "ADMIN_SERVICE_AUTH_REQUIRED")
                denied.exception.close()

                def post(route, body):
                    request = urllib.request.Request(
                        f"{base}{route}",
                        data=json.dumps(body).encode("utf-8"),
                        headers={"Content-Type": "application/json", "x-novda-admin-token": "internal-service-token"},
                        method="POST",
                    )
                    with urllib.request.urlopen(request, timeout=3) as response:
                        return response.status, json.loads(response.read())

                status, result = post("/internal/admin/webapp/session", {"initData": signed_init_data()})
                self.assertEqual(status, 200)
                session = result["session"]["token"]
                payload = {
                    "activationId": "00000000-0000-4000-8000-000000000001",
                    "companyId": "comp_novda",
                    "companyName": "Novda",
                    "expiresAt": None,
                    "issuedAt": "2026-09-24T00:00:00Z",
                    "machineId": "1111-2222-3333-4444",
                    "requireTicketValidation": True,
                    "role": "admin",
                    "schema": "novda-license-v1",
                    "status": "active",
                }
                with self.assertRaises(urllib.error.HTTPError) as signing_denied:
                    post("/internal/admin/webapp/sign-activation", {"sessionToken": session, "payload": payload})
                self.assertEqual(signing_denied.exception.code, 404)
                signing_denied.exception.close()
                try:
                    post("/internal/admin/webapp/session", {"initData": signed_init_data("99887766")})
                    self.fail("non-allowlisted Telegram ID unexpectedly received a session")
                except urllib.error.HTTPError as unauthorized:
                    self.assertEqual(unauthorized.code, 403)
                    unauthorized.read()
                    unauthorized.close()
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=3)


class AdminBotActivationRevokeTests(unittest.TestCase):
    def test_superadmin_can_list_approved_devices_and_revoke_by_hwid_prefix(self):
        calls = []

        def fake_api(method, route, payload=None):
            calls.append((method, route, payload))
            if method == "GET" and route.startswith("/api/admin/activation/devices/approved"):
                return {
                    "success": True,
                    "devices": [{
                        "requestId": "95ef272f-3a57-48a7-b8c3-3570f3295a97",
                        "machineId": "1F53-D9B6-9EA5-D0B8",
                        "companyId": "comp_novda",
                        "role": "type",
                    }],
                }
            if method == "POST" and route == "/api/admin/activation/devices/revoke":
                return {
                    "success": True,
                    "revoked": {
                        "requestId": "95ef272f-3a57-48a7-b8c3-3570f3295a97",
                        "machineId": "1F53-D9B6-9EA5-D0B8",
                        "companyId": "comp_novda",
                        "role": "type",
                        "status": "REVOKED",
                    },
                }
            raise AssertionError((method, route))

        with patch.object(admin_bot, "ACTIVATION_ADMIN_IDS", {"1526974123"}), \
                patch.object(admin_bot, "api_request", side_effect=fake_api):
            listed = handle_admin_command("1526974123", "/revoke")
            revoked = handle_admin_command("1526974123", "/revoke 1F53-")
            denied = handle_admin_command("274466315", "/revoke 1F53-")

        self.assertIn("1F53-D9B6-9EA5-D0B8", listed)
        self.assertIn("REVOKED", revoked)
        self.assertIn("1F53-D9B6-9EA5-D0B8", revoked)
        self.assertIsNone(denied)
        self.assertEqual(calls, [
            ("GET", "/api/admin/activation/devices/approved?adminTelegramId=1526974123", None),
            ("POST", "/api/admin/activation/devices/revoke", {"adminTelegramId": "1526974123", "target": "1F53-"}),
        ])

    def test_superadmin_can_list_pending_approve_with_ed25519_and_reject(self):
        import base64
        import tempfile
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

        priv = Ed25519PrivateKey.generate()
        pub = priv.public_key()
        pub_der = pub.public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
        fp = hashlib.sha256(pub_der).hexdigest()
        pem = priv.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )

        with tempfile.NamedTemporaryFile(delete=False, suffix=".pem") as key_file:
            key_file.write(pem)
            key_path = key_file.name

        try:
            posted_approvals = []
            rejected_calls = []

            def fake_api(method, route, payload=None):
                if method == "GET" and route == "/api/admin/activation/requests":
                    return {"success": True, "requests": [{
                        "request_id": "422097d2-d1d1-42da-877f-086697f96675",
                        "machine_id": "1F53-D9B6-9EA5-D0B8",
                    }]}
                if method == "GET" and route == "/api/admin/activation/requests/422097d2-d1d1-42da-877f-086697f96675":
                    return {"success": True, "request": {
                        "request_id": "422097d2-d1d1-42da-877f-086697f96675",
                        "machine_id": "1F53-D9B6-9EA5-D0B8",
                        "status": "PENDING",
                    }}
                if method == "GET" and route == "/api/admin/activation/companies":
                    return {"success": True, "companies": [{
                        "company_id": "comp_novda",
                        "company_name": "comp_novda",
                        "require_ticket_validation": True,
                    }]}
                if method == "POST" and route == "/api/admin/activation/requests/422097d2-d1d1-42da-877f-086697f96675/approve":
                    posted_approvals.append(payload)
                    return {"success": True, "request": {
                        "request_id": "422097d2-d1d1-42da-877f-086697f96675",
                        "machine_id": "1F53-D9B6-9EA5-D0B8",
                        "company_id": "comp_novda",
                        "role": "type",
                    }}
                if method == "POST" and route == "/api/admin/activation/requests/422097d2-d1d1-42da-877f-086697f96675/reject":
                    rejected_calls.append(payload)
                    return {"success": True, "request": {"machine_id": "1F53-D9B6-9EA5-D0B8"}}
                raise AssertionError((method, route))

            with patch.object(admin_bot, "ACTIVATION_ADMIN_IDS", {"1526974123"}), \
                    patch.object(admin_bot, "SIGNER_KEY_FILE", key_path), \
                    patch.object(admin_bot, "PINNED_PUBLIC_KEY_FINGERPRINT", fp), \
                    patch.object(admin_bot, "api_request", side_effect=fake_api):
                pending_reply = handle_admin_command("1526974123", "/pending")
                approve_reply = handle_admin_command("1526974123", "/approve 1F53- comp_novda type")
                reject_reply = handle_admin_command("1526974123", "/reject 1F53- test sabab")
                non_super_pending = handle_admin_command("274466315", "/pending")

            self.assertIn("1F53-D9B6-9EA5-D0B8", pending_reply)
            self.assertIn("APPROVED", approve_reply)
            self.assertEqual(len(posted_approvals), 1)
            signed = posted_approvals[0]["signedActivation"]
            canonical = json.dumps(signed["payload"], separators=(",", ":"), ensure_ascii=False).encode("utf-8")
            pub.verify(base64.b64decode(signed["signature"]), canonical)
            self.assertIn("REJECTED", reject_reply)
            self.assertEqual(rejected_calls, [{"adminTelegramId": "1526974123", "reason": "test sabab"}])
            self.assertIsNone(non_super_pending)

            with patch.object(admin_bot, "ACTIVATION_ADMIN_IDS", {"1526974123"}), \
                    patch.object(admin_bot, "SIGNER_KEY_FILE", key_path + ".missing"), \
                    patch.object(admin_bot, "api_request", side_effect=fake_api):
                missing_reply = handle_admin_command("1526974123", "/approve 1F53- comp_novda type")
            self.assertIn("kalit topilmadi", missing_reply)
            self.assertEqual(len(posted_approvals), 1)
        finally:
            try:
                Path(key_path).unlink()
            except OSError:
                pass

    def test_internal_activation_approve_endpoint_requires_superadmin_and_signs(self):
        import tempfile
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

        priv = Ed25519PrivateKey.generate()
        pub_der = priv.public_key().public_bytes(
            serialization.Encoding.DER,
            serialization.PublicFormat.SubjectPublicKeyInfo,
        )
        fp = hashlib.sha256(pub_der).hexdigest()
        pem = priv.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )

        with tempfile.NamedTemporaryFile(delete=False, suffix=".pem") as key_file:
            key_file.write(pem)
            key_path = key_file.name

        def fake_api(method, route, payload=None):
            if method == "GET" and route == "/api/admin/activation/requests/422097d2-d1d1-42da-877f-086697f96675":
                return {"success": True, "request": {
                    "request_id": "422097d2-d1d1-42da-877f-086697f96675",
                    "machine_id": "1F53-D9B6-9EA5-D0B8",
                    "status": "PENDING",
                }}
            if method == "GET" and route == "/api/admin/activation/companies":
                return {"success": True, "companies": [{
                    "company_id": "comp_novda",
                    "company_name": "comp_novda",
                    "require_ticket_validation": True,
                }]}
            if method == "POST" and route == "/api/admin/activation/requests/422097d2-d1d1-42da-877f-086697f96675/approve":
                return {"success": True, "request": {
                    "request_id": "422097d2-d1d1-42da-877f-086697f96675",
                    "machine_id": "1F53-D9B6-9EA5-D0B8",
                    "company_id": payload["companyId"],
                    "role": payload["role"],
                }}
            raise AssertionError((method, route))

        with patch.object(admin_bot, "ADMIN_API_TOKEN", "svc-token"), \
                patch.object(admin_bot, "ACTIVATION_ADMIN_IDS", {"1526974123"}), \
                patch.object(admin_bot, "SIGNER_KEY_FILE", key_path), \
                patch.object(admin_bot, "PINNED_PUBLIC_KEY_FINGERPRINT", fp), \
                patch.object(admin_bot, "api_request", side_effect=fake_api):
            server = ThreadingHTTPServer(("127.0.0.1", 0), admin_bot.HealthHandler)
            port = server.server_address[1]
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                base_url = f"http://127.0.0.1:{port}"
                # Unauthorized telegramId returns 403
                req_forbidden = urllib.request.Request(
                    f"{base_url}/internal/admin/activation/approve",
                    data=json.dumps({
                        "adminTelegramId": "274466315",
                        "requestId": "422097d2-d1d1-42da-877f-086697f96675",
                        "companyId": "comp_novda",
                        "role": "type",
                    }).encode("utf-8"),
                    headers={"Content-Type": "application/json", "x-novda-admin-token": "svc-token"},
                    method="POST",
                )
                with self.assertRaises(urllib.error.HTTPError) as ctx:
                    urllib.request.urlopen(req_forbidden, timeout=5)
                self.assertEqual(ctx.exception.code, 403)
                ctx.exception.close()

                # Authorized superadmin returns 200
                req_ok = urllib.request.Request(
                    f"{base_url}/internal/admin/activation/approve",
                    data=json.dumps({
                        "adminTelegramId": "1526974123",
                        "requestId": "422097d2-d1d1-42da-877f-086697f96675",
                        "companyId": "comp_novda",
                        "role": "type",
                    }).encode("utf-8"),
                    headers={"Content-Type": "application/json", "x-novda-admin-token": "svc-token"},
                    method="POST",
                )
                with urllib.request.urlopen(req_ok, timeout=5) as resp:
                    self.assertEqual(resp.status, 200)
                    body = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(body["success"])
                self.assertEqual(body["request"]["machine_id"], "1F53-D9B6-9EA5-D0B8")
            finally:
                server.shutdown()
                server.server_close()
                try:
                    Path(key_path).unlink()
                except OSError:
                    pass


if __name__ == "__main__":
    unittest.main()
