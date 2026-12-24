#!/usr/bin/env python3
"""Novda administrator bot backed by the authenticated API."""

import base64
import hashlib
import hmac
import html
import json
import os
import re
import secrets
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timezone, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

ADMIN_WEBAPP_CANONICAL_URL = "https://sync.novdatextile.uz/admin-app"
BOT_TOKEN = ""
ADMIN_API_TOKEN = ""
API_BASE_URL = ""
ADMIN_WEBAPP_URL = ""
ADMIN_WEBAPP_SESSION_SECRET = ""
ADMIN_REPORT_CHANNEL_IDS = []
ADMIN_REPORT_CHANNEL_COMPANY_ID = ""
DEFAULT_ACTIVATION_ADMIN_IDS = "1526974123"
DEFAULT_SIGNER_KEY_FILE = "/run/secrets/novda-license-ed25519-private-key"
PINNED_PUBLIC_KEY_FINGERPRINT = "ce8ddbad7b368f8d0896e3f2d8d5c78545be0cb1c14755d3350a24f5a4bfdf68"
ACTIVATION_PAYLOAD_FIELDS = (
    "activationId",
    "companyId",
    "companyName",
    "expiresAt",
    "issuedAt",
    "machineId",
    "requireTicketValidation",
    "role",
    "schema",
    "status",
)
VALID_ACTIVATION_ROLES = ("admin", "type", "print")
SIGNER_KEY_FILE = DEFAULT_SIGNER_KEY_FILE


def parse_id_set(raw):
    return {
        item.strip()
        for item in re.split(r"[\s,]+", str(raw or ""))
        if re.fullmatch(r"\d{1,24}", item.strip())
    }


ACTIVATION_ADMIN_IDS = parse_id_set(os.environ.get("NOVDA_ACTIVATION_ADMIN_IDS", DEFAULT_ACTIVATION_ADMIN_IDS))
TASHKENT_TZ = timezone(timedelta(hours=5))
LAST_DAILY_REPORT_DATE = None
PORT = int(os.environ.get("PORT", "8080"))
LAST_TELEGRAM_SUCCESS = 0.0
CONFIGURATION_READY = False
TELEGRAM_CONNECTED = False
ADMIN_WEBAPP_READY = False
ADMIN_COMMANDS_READY = False
ADMIN_WEBAPP_AUTH_MAX_AGE_SECONDS = 5 * 60
ADMIN_WEBAPP_FUTURE_SKEW_SECONDS = 60
ADMIN_WEBAPP_SESSION_SECONDS = 15 * 60


def read_secret(env_name, file_env_name=None):
    file_path = os.environ.get(file_env_name or f"{env_name}_FILE", "").strip()
    if file_path:
        try:
            with open(file_path, "r", encoding="utf-8") as secret_file:
                return secret_file.read().strip()
        except OSError:
            return ""
    return os.environ.get(env_name, "").strip()


def _auth_error(code):
    return ValueError(code)


def _urlsafe_encode(value):
    return base64.urlsafe_b64encode(value).decode("ascii").rstrip("=")


def _urlsafe_decode(value):
    if not isinstance(value, str) or not value or any(char not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_" for char in value):
        raise _auth_error("ADMIN_SESSION_INVALID")
    decoded = base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))
    if _urlsafe_encode(decoded) != value:
        raise _auth_error("ADMIN_SESSION_INVALID")
    return decoded


def validate_webapp_init_data(init_data, bot_token, now=None):
    """Verify Telegram WebApp initData; the server authorizes company scope."""
    if not isinstance(init_data, str) or not init_data or len(init_data) > 8192 or not bot_token:
        raise _auth_error("WEBAPP_AUTH_INVALID")
    try:
        pairs = urllib.parse.parse_qsl(init_data, keep_blank_values=True, strict_parsing=True, max_num_fields=64)
        fields = {}
        for key, value in pairs:
            if key in fields:
                raise _auth_error("WEBAPP_AUTH_INVALID")
            fields[key] = value
        supplied_hash = fields.pop("hash", "")
        if not re.fullmatch(r"[a-f0-9]{64}", supplied_hash):
            raise _auth_error("WEBAPP_AUTH_INVALID")
        auth_date = int(fields.get("auth_date", ""))
        user = json.loads(fields.get("user", ""))
        if not isinstance(user, dict) or isinstance(user.get("id"), bool):
            raise _auth_error("WEBAPP_AUTH_INVALID")
        telegram_id = str(user.get("id", ""))
        if not re.fullmatch(r"\d{1,24}", telegram_id):
            raise _auth_error("WEBAPP_AUTH_INVALID")

        data_check_string = "\n".join(f"{key}={value}" for key, value in sorted(fields.items()))
        secret_key = hmac.new(b"WebAppData", bot_token.encode("utf-8"), hashlib.sha256).digest()
        expected_hash = hmac.new(secret_key, data_check_string.encode("utf-8"), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(expected_hash, supplied_hash):
            raise _auth_error("WEBAPP_AUTH_INVALID")

        current_time = int(time.time()) if now is None else int(now)
        if auth_date <= 0 or auth_date > current_time + ADMIN_WEBAPP_FUTURE_SKEW_SECONDS:
            raise _auth_error("WEBAPP_AUTH_INVALID")
        if current_time - auth_date > ADMIN_WEBAPP_AUTH_MAX_AGE_SECONDS:
            raise _auth_error("WEBAPP_AUTH_EXPIRED")
        safe_user = {key: user[key] for key in ("id", "first_name", "last_name", "username", "language_code") if key in user}
        return {"telegramId": telegram_id, "user": safe_user, "authDate": auth_date}
    except ValueError as error:
        if str(error) in {
            "WEBAPP_AUTH_INVALID",
            "WEBAPP_AUTH_EXPIRED",
        }:
            raise
        raise _auth_error("WEBAPP_AUTH_INVALID") from None
    except (TypeError, KeyError, json.JSONDecodeError):
        raise _auth_error("WEBAPP_AUTH_INVALID") from None


def create_admin_web_session(telegram_id, session_secret, now=None):
    normalized_id = str(telegram_id or "").strip()
    secret = str(session_secret or "")
    if not re.fullmatch(r"\d{1,24}", normalized_id) or len(secret.encode("utf-8")) < 32:
        raise _auth_error("ADMIN_SESSION_CONFIGURATION_BLOCKED")
    issued_at = int(time.time()) if now is None else int(now)
    claims = {
        "exp": issued_at + ADMIN_WEBAPP_SESSION_SECONDS,
        "iat": issued_at,
        "nonce": secrets.token_urlsafe(18),
        "sub": normalized_id,
    }
    encoded_claims = _urlsafe_encode(json.dumps(claims, sort_keys=True, separators=(",", ":")).encode("utf-8"))
    signature = hmac.new(secret.encode("utf-8"), encoded_claims.encode("ascii"), hashlib.sha256).digest()
    return {
        "token": f"{encoded_claims}.{_urlsafe_encode(signature)}",
        "expiresAt": claims["exp"],
    }


def verify_admin_web_session(token, session_secret, now=None):
    secret = str(session_secret or "")
    if not isinstance(token, str) or len(token) > 4096 or len(secret.encode("utf-8")) < 32:
        raise _auth_error("ADMIN_SESSION_INVALID")
    try:
        encoded_claims, encoded_signature = token.split(".")
        supplied_signature = _urlsafe_decode(encoded_signature)
        expected_signature = hmac.new(secret.encode("utf-8"), encoded_claims.encode("ascii"), hashlib.sha256).digest()
        if not hmac.compare_digest(expected_signature, supplied_signature):
            raise _auth_error("ADMIN_SESSION_INVALID")
        claims = json.loads(_urlsafe_decode(encoded_claims).decode("utf-8"))
        telegram_id = str(claims.get("sub", ""))
        issued_at = claims.get("iat")
        expires_at = claims.get("exp")
        if (not re.fullmatch(r"\d{1,24}", telegram_id)
                or not isinstance(issued_at, int) or isinstance(issued_at, bool)
                or not isinstance(expires_at, int) or isinstance(expires_at, bool)
                or expires_at - issued_at != ADMIN_WEBAPP_SESSION_SECONDS
                or not isinstance(claims.get("nonce"), str) or len(claims["nonce"]) < 16):
            raise _auth_error("ADMIN_SESSION_INVALID")
        current_time = int(time.time()) if now is None else int(now)
        if issued_at > current_time + ADMIN_WEBAPP_FUTURE_SKEW_SECONDS:
            raise _auth_error("ADMIN_SESSION_INVALID")
        if current_time >= expires_at:
            raise _auth_error("ADMIN_SESSION_EXPIRED")
        return {"telegramId": telegram_id, "expiresAt": expires_at}
    except ValueError as error:
        if str(error) in {
            "ADMIN_SESSION_INVALID",
            "ADMIN_SESSION_EXPIRED",
        }:
            raise
        raise _auth_error("ADMIN_SESSION_INVALID") from None
    except (TypeError, KeyError, UnicodeDecodeError, json.JSONDecodeError):
        raise _auth_error("ADMIN_SESSION_INVALID") from None


def get_admin_access(telegram_id):
    normalized_id = str(telegram_id or "").strip()
    if not re.fullmatch(r"\d{1,24}", normalized_id):
        return None
    try:
        return api_request(
            "POST",
            "/internal/admin/webapp/authorize",
            {"telegramId": normalized_id},
        ).get("access")
    except RuntimeError as error:
        if str(error) == "ADMIN_TELEGRAM_ID_NOT_AUTHORIZED":
            return None
        raise


def api_request(method, route, payload=None):
    if not API_BASE_URL or not ADMIN_API_TOKEN:
        raise RuntimeError("ADMIN_API_NOT_CONFIGURED")
    url = urllib.parse.urljoin(API_BASE_URL.rstrip("/") + "/", route.lstrip("/"))
    data = None if payload is None else json.dumps(payload, separators=(",", ":")).encode("utf-8")
    headers = {"Accept": "application/json", "x-novda-admin-token": ADMIN_API_TOKEN}
    if data is not None:
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=12) as response:
            result = json.loads(response.read(128 * 1024).decode("utf-8"))
    except urllib.error.HTTPError as error:
        try:
            result = json.loads(error.read(64 * 1024).decode("utf-8"))
            detail = result.get("error", {}).get("code", "ADMIN_API_REJECTED")
        except Exception:
            detail = "ADMIN_API_REJECTED"
        raise RuntimeError(detail) from None
    except Exception:
        raise RuntimeError("ADMIN_API_UNAVAILABLE") from None
    if not isinstance(result, dict) or result.get("success") is not True:
        raise RuntimeError(result.get("error", {}).get("code", "ADMIN_API_REJECTED") if isinstance(result, dict) else "ADMIN_API_RESPONSE_INVALID")
    return result



def format_number(val):
    if val is None:
        return "0"
    try:
        num = float(val)
        if num.is_integer():
            return f"{int(num):,}".replace(",", " ")
        return f"{num:,.2f}".replace(",", " ")
    except (ValueError, TypeError):
        return str(val)


def format_daily_report_message(report, date_str=None):
    company_name = report.get("companyName") or report.get("companyId") or "Kompaniya"
    raw_date = date_str or report.get("date") or datetime.now(TASHKENT_TZ).strftime("%Y-%m-%d")
    if isinstance(raw_date, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", raw_date.strip()):
        raw_date = raw_date.strip()
        prev_dt = datetime.strptime(raw_date, "%Y-%m-%d") - timedelta(days=1)
        prev_display = prev_dt.strftime("%d.%m.%Y")
        parts = raw_date.split("-")
        date_display = f"{parts[2]}.{parts[1]}.{parts[0]}"
    else:
        date_display = str(raw_date)
        prev_display = date_display

    cut = report.get("cutProduction") or {}
    cut_qty = format_number(cut.get("totalQty", 0))
    cut_tickets = cut.get("totalTickets", 0)
    cut_models = cut.get("byModel", [])

    entered = report.get("enteredProduction") or {}
    entered_qty = format_number(entered.get("totalQty", 0))
    entered_models = entered.get("byModel", [])

    lines = [
        "📊 <b>Kunlik ishlab chiqarish hisoboti</b>",
        f"📅 <b>Davr:</b> {html.escape(prev_display)} 16:30 → {html.escape(date_display)} 16:30",
        f"🏢 <b>Kompaniya:</b> {html.escape(str(company_name))}",
        "",
        f"✂️ <b>BICHILGAN SON:</b> {cut_qty} dona" + (f" ({cut_tickets} ta patta)" if cut_tickets else ""),
        "<i>(Ko'rsatilgan davrda chiqarilgan pattalardagi umumiy ish soni)</i>",
    ]

    if cut_models:
        lines.append("<b>Modellar bo'yicha ish sonlari:</b>")
        for item in cut_models:
            m_name = html.escape(str(item.get("modelName") or "Noma'lum"))
            m_qty = format_number(item.get("qty", 0))
            m_pattas = item.get("ticketCount", 0)
            details = []
            if item.get("partyCount") is not None:
                details.append(f"{format_number(item['partyCount'])} ta partiya")
            if m_pattas:
                details.append(f"{m_pattas} ta patta")
            patta_str = (" (" + ", ".join(details) + ")") if details else ""
            lines.append(f"  • {m_name}: <b>{m_qty}</b> dona{patta_str}")
    else:
        lines.append("<i>(Ko'rsatilgan davrda bichilgan modellar yo'q)</i>")

    lines.append("")
    lines.append(f"📥 <b>KIRITILGAN UMUMIY ISH SONI:</b> {entered_qty} dona")
    lines.append("<i>(Faqat ochiq davrga tegishli, ko'rsatilgan vaqt oralig'ida kiritilgan pattalar; har bir patta bir marta sanaladi)</i>")

    if entered_models:
        lines.append("<b>Modellar bo'yicha kiritilgan ish sonlari:</b>")
        for item in entered_models:
            m_name = html.escape(str(item.get("modelName") or "Noma'lum"))
            m_qty = format_number(item.get("qty", 0))
            lines.append(f"  • {m_name}: <b>{m_qty}</b> dona")
    else:
        lines.append("<i>(Ko'rsatilgan davrda ochiq davrga tegishli kiritilgan ishlar yo'q)</i>")

    return "\n".join(lines)
def daily_report_channel_targets(report):
    if not ADMIN_REPORT_CHANNEL_IDS:
        return []
    if ADMIN_REPORT_CHANNEL_COMPANY_ID:
        company_id = str(report.get("companyId") or "")
        if company_id != ADMIN_REPORT_CHANNEL_COMPANY_ID:
            return []
    return list(ADMIN_REPORT_CHANNEL_IDS)


def send_daily_production_reports(target_date=None, target_company_id=None, target_telegram_id=None):
    today_tashkent = datetime.now(TASHKENT_TZ).strftime("%Y-%m-%d")
    date_query = target_date or today_tashkent
    route = f"/internal/admin/daily-report?date={date_query}"
    if target_company_id:
        route += f"&companyId={urllib.parse.quote(target_company_id)}"

    try:
        response = api_request("GET", route)
    except Exception as error:
        print(f"DAILY_REPORT_FETCH_FAILED code={html.escape(str(error))}", flush=True)
        return 0

    reports = response.get("reports") or []
    if not reports and response.get("report"):
        reports = [response.get("report")]

    sent_count = 0
    keyboard = admin_webapp_keyboard()

    for report in reports:
        admin_ids = set(report.get("adminTelegramIds") or [])
        if target_telegram_id:
            target_ids = {str(target_telegram_id)}
        else:
            target_ids = set(admin_ids)

        msg_text = format_daily_report_message(report, date_query)
        for admin_id in target_ids:
            try:
                send_message(admin_id, msg_text, keyboard)
                sent_count += 1
            except Exception as error:
                print(f"DAILY_REPORT_SEND_FAILED admin_id={admin_id} error={html.escape(str(error))}", flush=True)

        if not target_telegram_id:
            for channel_id in daily_report_channel_targets(report):
                try:
                    # Inline WebApp buttons are not allowed in channel posts.
                    send_message(channel_id, msg_text)
                    sent_count += 1
                except Exception as error:
                    print(f"DAILY_REPORT_CHANNEL_SEND_FAILED channel_id={channel_id} error={html.escape(str(error))}", flush=True)

    return sent_count


def check_and_send_daily_reports(now=None):
    global LAST_DAILY_REPORT_DATE
    now_dt = datetime.now(TASHKENT_TZ) if now is None else now
    today_str = now_dt.strftime("%Y-%m-%d")
    if (now_dt.hour, now_dt.minute) >= (16, 30) and LAST_DAILY_REPORT_DATE != today_str:
        sent = send_daily_production_reports(target_date=today_str)
        LAST_DAILY_REPORT_DATE = today_str
        return sent
    return 0


ADMIN_COMMANDS = ("/start", "/help", "/hisobot", "/bugun", "/kecha", "/aksesuar")
ADMIN_BOT_COMMAND_MENU = [
    {"command": "hisobot", "description": "Bugungi ishlab chiqarish hisoboti"},
    {"command": "kecha", "description": "Kechagi ishlab chiqarish hisoboti"},
    {"command": "aksesuar", "description": "Aksesuarlar qoldig'i va kunlik harakat"},
    {"command": "start", "description": "Boshqaruv panelini ochish"},
]


def parse_report_date(command, args, today=None):
    """Resolve the report date for /hisobot, /bugun and /kecha; None when the argument is invalid."""
    today_dt = today or datetime.now(TASHKENT_TZ)
    if command == "/kecha":
        return (today_dt - timedelta(days=1)).strftime("%Y-%m-%d")
    if not args:
        return today_dt.strftime("%Y-%m-%d")
    raw = args[0].strip().lower()
    if raw == "kecha":
        return (today_dt - timedelta(days=1)).strftime("%Y-%m-%d")
    if raw == "bugun":
        return today_dt.strftime("%Y-%m-%d")
    if re.fullmatch(r"\d{1,2}\.\d{1,2}", raw):
        raw = f"{raw}.{today_dt.year}"
    for pattern in ("%Y-%m-%d", "%d.%m.%Y"):
        try:
            parsed = datetime.strptime(raw, pattern)
        except ValueError:
            continue
        if parsed.date() > today_dt.date():
            return None
        return parsed.strftime("%Y-%m-%d")
    return None


def format_accessories_summary_message(report):
    company_name = report.get("companyName") or report.get("companyId") or "Kompaniya"
    raw_date = str(report.get("date") or datetime.now(TASHKENT_TZ).strftime("%Y-%m-%d")).strip()
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", raw_date):
        parts = raw_date.split("-")
        date_display = f"{parts[2]}.{parts[1]}.{parts[0]}"
    else:
        date_display = raw_date

    summary = report.get("summary") or {}
    active_items = summary.get("activeItems", 0)
    low_count = summary.get("lowStockCount", 0)
    today_movements = report.get("todayMovements") or []
    low_items = report.get("lowStockItems") or []

    lines = [
        "🧵 <b>Aksesuarlar hisoboti</b>",
        f"📅 <b>Sana:</b> {html.escape(date_display)}",
        f"🏢 <b>Kompaniya:</b> {html.escape(str(company_name))}",
        f"📦 <b>Faol turlar:</b> {format_number(active_items)} ta"
        + (f" · ⚠️ Kam qolgan: <b>{format_number(low_count)}</b> ta" if low_count else ""),
        "",
        "<b>Kunlik kirim / chiqim:</b>",
    ]

    if today_movements:
        for item in today_movements[:15]:
            name = html.escape(str(item.get("name") or "Aksesuar"))
            color = f" ({html.escape(str(item['color']))})" if item.get("color") else ""
            unit = html.escape(str(item.get("unit") or "dona"))
            in_qty = format_number(item.get("inQty", 0))
            out_qty = format_number(item.get("outQty", 0))
            cur_qty = format_number(item.get("currentQty", 0))
            lines.append(
                f"  • {name}{color}: +{in_qty} / -{out_qty} {unit} (qoldiq: <b>{cur_qty}</b>)"
            )
    else:
        lines.append("<i>(Tanlangan kunda kirim/chiqim kiritilmagan)</i>")

    if low_items:
        lines.append("")
        lines.append("⚠️ <b>Kam qolgan aksesuarlar:</b>")
        for item in low_items[:10]:
            name = html.escape(str(item.get("name") or "Aksesuar"))
            color = f" ({html.escape(str(item['color']))})" if item.get("color") else ""
            unit = html.escape(str(item.get("unit") or "dona"))
            cur_qty = format_number(item.get("currentQty", 0))
            min_qty = format_number(item.get("minQty", 0))
            lines.append(f"  • {name}{color}: <b>{cur_qty}</b> {unit} (min: {min_qty})")

    return "\n".join(lines)


ACTIVATION_COMMANDS = ("/pending", "/approve", "/reject", "/revoke")


def is_activation_admin_command(telegram_id, command):
    return command in ACTIVATION_COMMANDS and str(telegram_id or "").strip() in ACTIVATION_ADMIN_IDS


def sign_device_activation_record(machine_id, company_id, company_name, role, require_ticket_validation=True, key_file=None, expected_fingerprint=None):
    target_path = str(key_file or SIGNER_KEY_FILE or DEFAULT_SIGNER_KEY_FILE).strip()
    expected_fp = PINNED_PUBLIC_KEY_FINGERPRINT if expected_fingerprint is None else expected_fingerprint
    if not target_path or not os.path.isfile(target_path):
        raise RuntimeError(f"SIGNER_KEY_MISSING:{target_path}")
    try:
        with open(target_path, "rb") as pem_file:
            pem_bytes = pem_file.read()
        private_key = serialization.load_pem_private_key(pem_bytes, password=None)
    except Exception:
        raise RuntimeError("SIGNER_KEY_INVALID") from None
    if not isinstance(private_key, Ed25519PrivateKey):
        raise RuntimeError("SIGNER_KEY_NOT_ED25519")
    pub_der = private_key.public_key().public_bytes(
        encoding=serialization.Encoding.DER,
        format=serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    fingerprint = hashlib.sha256(pub_der).hexdigest()
    if expected_fp and fingerprint != expected_fp:
        raise RuntimeError("SIGNER_KEY_FINGERPRINT_MISMATCH")

    payload = {
        "activationId": str(uuid.uuid4()),
        "companyId": company_id,
        "companyName": company_name,
        "expiresAt": None,
        "issuedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "machineId": machine_id,
        "requireTicketValidation": bool(require_ticket_validation),
        "role": role,
        "schema": "novda-license-v1",
        "status": "active",
    }
    ordered = {field: payload[field] for field in ACTIVATION_PAYLOAD_FIELDS}
    canonical_bytes = json.dumps(ordered, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    signature_b64 = base64.b64encode(private_key.sign(canonical_bytes)).decode("ascii")
    return {"payload": ordered, "signature": signature_b64}


def resolve_pending_request(target):
    raw = str(target or "").strip()
    if re.fullmatch(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}", raw):
        return api_request("GET", f"/api/admin/activation/requests/{urllib.parse.quote(raw)}").get("request")
    prefix = raw.upper()
    if not re.fullmatch(r"[A-F0-9-]{4,19}", prefix):
        raise RuntimeError("INVALID_DEVICE_TARGET")
    pending = api_request("GET", "/api/admin/activation/requests").get("requests") or []
    matches = [item for item in pending if str(item.get("machine_id") or "").upper().startswith(prefix)]
    if not matches:
        raise RuntimeError("ACTIVATION_REQUEST_NOT_FOUND")
    if len(matches) > 1:
        raise RuntimeError("AMBIGUOUS_DEVICE_TARGET")
    return api_request("GET", f"/api/admin/activation/requests/{urllib.parse.quote(matches[0]['request_id'])}").get("request")


def handle_pending_command():
    try:
        pending = api_request("GET", "/api/admin/activation/requests").get("requests") or []
    except RuntimeError as error:
        return f"Kutilayotgan so'rovlarni yuklab bo'lmadi: <code>{html.escape(str(error))}</code>"
    if not pending:
        return "Hozirda tasdiq kutayotgan (PENDING) qurilmalar yo'q."
    lines = ["⏳ <b>Tasdiq kutayotgan qurilmalar (PENDING):</b>", ""]
    for item in pending[:20]:
        req_id = html.escape(str(item.get("request_id") or "-"))
        hwid = html.escape(str(item.get("machine_id") or "-"))
        lines.append(f"• 💻 <code>{hwid}</code>\n  🆔 <code>{req_id}</code>")
    lines.append("")
    lines.append("Tasdiqlash: <code>/approve HWID comp_novda type</code>")
    lines.append("Rad etish: <code>/reject HWID sabab</code>")
    return "\n".join(lines)


def approve_pending_device_request(actor_id, target, company_id="comp_novda", role="type"):
    actor = str(actor_id or "").strip()
    if actor not in ACTIVATION_ADMIN_IDS:
        raise ValueError("ADMIN_TELEGRAM_ID_NOT_AUTHORIZED")
    normalized_company = str(company_id or "comp_novda").strip() or "comp_novda"
    normalized_role = str(role or "type").strip().lower() or "type"
    if normalized_role not in VALID_ACTIVATION_ROLES:
        raise ValueError("INVALID_ACTIVATION_ROLE")

    req = resolve_pending_request(target)
    if not req or req.get("status") != "PENDING":
        raise RuntimeError("ACTIVATION_REQUEST_NOT_PENDING")
    companies = api_request("GET", "/api/admin/activation/companies").get("companies") or []
    company = next((c for c in companies if c.get("company_id") == normalized_company), None)
    if not company:
        raise RuntimeError("ACTIVATION_COMPANY_NOT_FOUND")
    signed_activation = sign_device_activation_record(
        machine_id=req["machine_id"],
        company_id=company["company_id"],
        company_name=company["company_name"],
        role=normalized_role,
        require_ticket_validation=bool(company.get("require_ticket_validation", True)),
    )
    res = api_request(
        "POST",
        f"/api/admin/activation/requests/{urllib.parse.quote(req['request_id'])}/approve",
        {
            "adminTelegramId": actor,
            "companyId": company["company_id"],
            "role": normalized_role,
            "signedActivation": signed_activation,
        },
    )
    return req, (res.get("request") or {})


def handle_approve_command(telegram_id, args):
    actor_id = str(telegram_id or "").strip()
    if not args:
        return "Foydalanish: <code>/approve HWID_yoki_RequestID [comp_novda] [type|admin|print]</code>"
    target = args[0]
    company_id = args[1].strip() if len(args) >= 2 and args[1].strip() else "comp_novda"
    role = args[2].strip().lower() if len(args) >= 3 and args[2].strip() else "type"
    if role not in VALID_ACTIVATION_ROLES:
        return "Rol noto'g'ri. Ruxsat etilgan rollar: <code>admin</code>, <code>type</code>, <code>print</code>."

    try:
        req, approved = approve_pending_device_request(actor_id, target, company_id, role)
    except ValueError as error:
        if str(error) == "ADMIN_TELEGRAM_ID_NOT_AUTHORIZED":
            return None
        return "Rol noto'g'ri. Ruxsat etilgan rollar: <code>admin</code>, <code>type</code>, <code>print</code>."
    except RuntimeError as error:
        code = str(error)
        if code == "ACTIVATION_REQUEST_NOT_PENDING":
            return "Ushbu so'rov PENDING holatda emas."
        if code == "ACTIVATION_COMPANY_NOT_FOUND":
            return f"Kompaniya topilmadi: <code>{html.escape(company_id)}</code>"
        if code.startswith("SIGNER_KEY_MISSING:"):
            missing_path = code.split(":", 1)[1]
            return (
                "⚠️ Imzolovchi maxfiy kalit topilmadi.\n"
                f"VPS'da Ed25519 <code>.pem</code> faylini <code>{html.escape(missing_path)}</code> manziliga joylang."
            )
        if code == "INVALID_DEVICE_TARGET":
            return "Qurilma kodi noto'g'ri. Kamida 4 ta belgi (masalan <code>1F53-</code>) yoki to'liq Request ID kiriting."
        if code == "ACTIVATION_REQUEST_NOT_FOUND":
            return f"<code>{html.escape(target)}</code> bo'yicha kutilayotgan so'rov topilmadi."
        if code == "AMBIGUOUS_DEVICE_TARGET":
            return f"<code>{html.escape(target)}</code> bo'yicha bir nechta so'rov topildi. To'liq HWID yoki Request ID kiriting."
        return f"Tasdiqlab bo'lmadi: <code>{html.escape(code)}</code>"

    return (
        f"✅ <b>Qurilma tasdiqlandi (APPROVED)</b>\n\n"
        f"💻 HWID: <code>{html.escape(str(approved.get('machine_id') or req['machine_id']))}</code>\n"
        f"🏢 Kompaniya: {html.escape(str(approved.get('company_id') or company_id))}\n"
        f"🔑 Rol: {html.escape(str(approved.get('role') or role))}\n"
        f"🆔 Request: <code>{html.escape(str(approved.get('request_id') or req['request_id']))}</code>"
    )


def handle_reject_command(telegram_id, args):
    actor_id = str(telegram_id or "").strip()
    if len(args) < 2:
        return "Foydalanish: <code>/reject HWID_yoki_RequestID rad_etish_sababi</code>"
    target = args[0]
    reason = " ".join(args[1:]).strip()
    try:
        req = resolve_pending_request(target)
        if not req or req.get("status") != "PENDING":
            return "Ushbu so'rov PENDING holatda emas."
        res = api_request(
            "POST",
            f"/api/admin/activation/requests/{urllib.parse.quote(req['request_id'])}/reject",
            {"adminTelegramId": actor_id, "reason": reason},
        )
    except RuntimeError as error:
        return f"Rad etib bo'lmadi: <code>{html.escape(str(error))}</code>"
    rejected = res.get("request") or {}
    return (
        f"❌ <b>So'rov rad etildi (REJECTED)</b>\n\n"
        f"💻 HWID: <code>{html.escape(str(rejected.get('machine_id') or req['machine_id']))}</code>\n"
        f"📝 Sabab: {html.escape(reason)}"
    )


def handle_revoke_command(telegram_id, args):
    actor_id = str(telegram_id or "").strip()
    if actor_id not in ACTIVATION_ADMIN_IDS:
        return None
    if not args:
        try:
            data = api_request("GET", f"/api/admin/activation/devices/approved?adminTelegramId={urllib.parse.quote(actor_id)}")
        except RuntimeError as error:
            return f"Qurilmalar ro'yxatini yuklab bo'lmadi: <code>{html.escape(str(error))}</code>"
        devices = data.get("devices") or []
        if not devices:
            return "Hozirda tasdiqlangan (APPROVED) qurilmalar yo'q."
        lines = ["💻 <b>Tasdiqlangan qurilmalar (APPROVED):</b>", ""]
        for item in devices[:20]:
            machine_id = html.escape(str(item.get("machineId") or ""))
            company_id = html.escape(str(item.get("companyId") or "-"))
            role = html.escape(str(item.get("role") or "-"))
            lines.append(f"• <code>{machine_id}</code> · {company_id} · {role}")
        lines.append("")
        lines.append("Bekor qilish uchun: <code>/revoke HWID</code> (masalan: <code>/revoke 1F53-</code>)")
        return "\n".join(lines)

    target = str(args[0] or "").strip()
    try:
        res = api_request("POST", "/api/admin/activation/devices/revoke", {
            "adminTelegramId": actor_id,
            "target": target,
        })
    except RuntimeError as error:
        code = str(error)
        if code == "INVALID_DEVICE_TARGET":
            return "Qurilma kodi noto'g'ri. Kamida 4 ta belgi (masalan: <code>/revoke 1F53-</code>) yoki to'liq HWID kiriting."
        if code == "ACTIVATION_REQUEST_NOT_FOUND":
            return f"<code>{html.escape(target)}</code> bo'yicha tasdiqlangan (APPROVED) qurilma topilmadi."
        if code == "AMBIGUOUS_DEVICE_TARGET":
            return f"<code>{html.escape(target)}</code> bo'yicha bir nechta qurilma topildi. To'liq HWID kiriting."
        if code == "ADMIN_TELEGRAM_ID_NOT_AUTHORIZED":
            return "Sizda qurilma aktivatsiyasini bekor qilish huquqi yo'q."
        return f"Bekor qilib bo'lmadi: <code>{html.escape(code)}</code>"

    revoked = res.get("revoked") or {}
    return (
        f"✅ <b>Qurilma aktivatsiyasi bekor qilindi (REVOKED)</b>\n\n"
        f"💻 HWID: <code>{html.escape(str(revoked.get('machineId') or target))}</code>\n"
        f"🏢 Kompaniya: {html.escape(str(revoked.get('companyId') or '-'))}\n"
        f"🔑 Rol: {html.escape(str(revoked.get('role') or '-'))}\n"
        f"🆔 Request: <code>{html.escape(str(revoked.get('requestId') or '-'))}</code>\n\n"
        "Endi o'sha kompyuterda <code>license.lic</code>, <code>activation-request-*.json</code> va "
        "<code>credentials/*.enc.json</code> fayllarini o'chirib dasturni qayta ochish mumkin "
        "(<code>NovdaData</code> ga tegmang)."
    )


def handle_admin_command(telegram_id, text, access=None):
    parts = str(text or "").strip().split()
    if not parts:
        return None
    command = parts[0].split("@", 1)[0].lower()
    is_activation = is_activation_admin_command(telegram_id, command)
    if command not in ADMIN_COMMANDS and not is_activation:
        return None
    if is_activation:
        if command == "/pending":
            return handle_pending_command()
        if command == "/approve":
            return handle_approve_command(telegram_id, parts[1:])
        if command == "/reject":
            return handle_reject_command(telegram_id, parts[1:])
        return handle_revoke_command(telegram_id, parts[1:])
    if access is None:
        access = get_admin_access(telegram_id)
    if not isinstance(access, dict) or not isinstance(access.get("companyIds"), list) or not access["companyIds"]:
        return None

    role = access.get("role")

    if command in ("/hisobot", "/bugun", "/kecha"):
        if role == "ACCESSORIES_ONLY":
            return (
                "Bu buyruq faqat umumiy administratorlar uchun.\n"
                "Aksesuarlar holatini ko'rish uchun /aksesuar buyrug'idan foydalaning."
            )
        report_date = parse_report_date(command, parts[1:])
        if not report_date:
            return (
                "Sana noto'g'ri. Masalan:\n"
                "/hisobot — bugun\n"
                "/kecha — kecha\n"
                "/hisobot 01.12 yoki /hisobot 2026-12-01"
            )
        reports = []
        try:
            for company_id in access.get("companyIds") or []:
                route = f"/internal/admin/daily-report?date={report_date}&companyId={urllib.parse.quote(str(company_id))}"
                data = api_request("GET", route)
                company_reports = data.get("reports") or []
                if not company_reports and data.get("report"):
                    company_reports = [data.get("report")]
                reports.extend(company_reports)
        except Exception as error:
            return f"Hisobotni yuklab bo'lmadi: <code>{html.escape(str(error))}</code>"
        if not reports:
            return "Bu sana uchun ishlab chiqarish ma'lumotlari topilmadi."
        return "\n\n───────────────\n\n".join(format_daily_report_message(r, report_date) for r in reports)

    if command == "/aksesuar":
        target_date = parse_report_date("/hisobot", parts[1:])
        if not target_date:
            return (
                "Sana noto'g'ri. Masalan:\n"
                "/aksesuar — bugun\n"
                "/aksesuar kecha\n"
                "/aksesuar 01.12 yoki /aksesuar 2026-12-01"
            )
        summaries = []
        try:
            for company_id in access.get("companyIds") or []:
                route = f"/internal/admin/accessories-summary?date={target_date}&companyId={urllib.parse.quote(str(company_id))}"
                summaries.append(api_request("GET", route))
        except Exception as error:
            return f"Aksesuarlar ma'lumotini yuklab bo'lmadi: <code>{html.escape(str(error))}</code>"
        if not summaries:
            return "Aksesuarlar ma'lumotlari topilmadi."
        return "\n\n───────────────\n\n".join(format_accessories_summary_message(item) for item in summaries)

    if role == "ACCESSORIES_ONLY":
        return (
            "👋 <b>Novda — Aksesuarlar bo'limi</b>\n\n"
            "Sizga <b>Aksesuarlar</b> kirim-chiqimini nazorat qilish va statistika yuritish "
            "uchun ruxsat berilgan. Pastdagi <b>📊 Boshqaruv panelini ochish</b> tugmasini bosing.\n\n"
            "<b>Buyruq:</b>\n"
            "/aksesuar — bugungi qoldiq va harakatlar\n"
            "/aksesuar kecha — kechagi harakatlar"
        )

    return (
        "👋 <b>Novda boshqaruv paneli</b>\n\n"
        "Ishchilar, avans va jarimalar, model narxlari, aksesuarlar va davrni yopish — barchasi "
        "WebApp panelida. Pastdagi <b>📊 Boshqaruv panelini ochish</b> tugmasini bosing.\n\n"
        "<b>Buyruqlar:</b>\n"
        "/hisobot — bugungi ishlab chiqarish\n"
        "/kecha — kechagi ishlab chiqarish\n"
        "/hisobot 01.12 — tanlangan sana\n"
        "/aksesuar — aksesuarlar qoldig'i va kirim-chiqimi\n"
        + ("/pending — tasdiq kutayotgan qurilmalar\n/approve HWID comp_novda type — qurilmani tasdiqlash\n/reject HWID sabab — so'rovni rad etish\n/revoke — tasdiqlangan qurilmalar va aktivatsiyani bekor qilish\n" if str(telegram_id or "").strip() in ACTIVATION_ADMIN_IDS else "")
        + "\n"
        "🕟 Kunlik hisobot har kuni 16:30 da avtomatik yuboriladi."
    )


def telegram_request(method, payload):
    if not BOT_TOKEN:
        raise RuntimeError("ADMIN_BOT_TOKEN_BLOCKED")
    url = f"https://api.telegram.org/bot{BOT_TOKEN}/{method}"
    request = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            result = json.loads(response.read(256 * 1024).decode("utf-8"))
    except Exception:
        raise RuntimeError("TELEGRAM_API_UNAVAILABLE") from None
    if not result.get("ok"):
        raise RuntimeError("TELEGRAM_API_REJECTED")
    return result


def send_message(chat_id, text, reply_markup=None):
    payload = {"chat_id": chat_id, "text": text, "parse_mode": "HTML"}
    if reply_markup:
        payload["reply_markup"] = reply_markup
    return telegram_request("sendMessage", payload)


def admin_webapp_keyboard():
    if not ADMIN_WEBAPP_READY or not ADMIN_WEBAPP_URL:
        return None
    return {
        "inline_keyboard": [[{
            "text": "📊 Boshqaruv panelini ochish",
            "web_app": {"url": ADMIN_WEBAPP_URL},
        }]],
    }


def process_update(update):
    message = update.get("message") or update.get("edited_message") or {}
    sender = message.get("from") or {}
    chat = message.get("chat") or {}
    chat_id = chat.get("id")
    telegram_id = sender.get("id")
    text = message.get("text")
    if (not chat_id or not telegram_id or not text or chat.get("type") != "private"
            or str(chat_id) != str(telegram_id)):
        return
    command = str(text).strip().split(maxsplit=1)[0].split("@", 1)[0].lower()
    if command not in ADMIN_COMMANDS and not is_activation_admin_command(telegram_id, command):
        return
    if is_activation_admin_command(telegram_id, command):
        try:
            response = handle_admin_command(telegram_id, text)
            if response:
                send_message(chat_id, response, admin_webapp_keyboard())
        except RuntimeError as error:
            send_message(chat_id, f"Amal bajarilmadi: <code>{html.escape(str(error))}</code>")
        except Exception:
            send_message(chat_id, "Amal bajarilmadi. Xavfsizlik uchun tafsilotlar bot jurnaliga yozilmadi.")
        return
    try:
        access = get_admin_access(telegram_id)
    except RuntimeError as error:
        send_message(chat_id, f"Amal bajarilmadi: <code>{html.escape(str(error))}</code>")
        return
    if not isinstance(access, dict):
        send_message(chat_id, "Ruxsat berilmagan.")
        return
    try:
        response = handle_admin_command(telegram_id, text, access)
        if response:
            send_message(chat_id, response, admin_webapp_keyboard())
    except ValueError as error:
        send_message(chat_id, html.escape(str(error)))
    except RuntimeError as error:
        # API errors are stable codes; exception text and request URLs never contain credentials.
        send_message(chat_id, f"Amal bajarilmadi: <code>{html.escape(str(error))}</code>")
    except Exception:
        send_message(chat_id, "Amal bajarilmadi. Xavfsizlik uchun tafsilotlar bot jurnaliga yozilmadi.")


class HealthHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/health":
            self.send_response(404)
            self.end_headers()
            return
        healthy = CONFIGURATION_READY and TELEGRAM_CONNECTED
        body = json.dumps({"status": "ok" if healthy else "blocked", "service": "novda-admin-bot"}).encode("utf-8")
        self.send_response(200 if healthy else 503)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        request_path = urllib.parse.urlparse(self.path).path
        supplied_token = self.headers.get("x-novda-admin-token", "")
        if not ADMIN_API_TOKEN or not hmac.compare_digest(ADMIN_API_TOKEN, supplied_token):
            self._send_json(401, {"success": False, "error": {"code": "ADMIN_SERVICE_AUTH_REQUIRED"}})
            return
        try:
            content_length = int(self.headers.get("Content-Length", "0"))
            if content_length < 1 or content_length > 32 * 1024:
                raise ValueError("INVALID_REQUEST_BODY")
            request_body = json.loads(self.rfile.read(content_length).decode("utf-8"))
            if not isinstance(request_body, dict):
                raise ValueError("INVALID_REQUEST_BODY")
            if request_path == "/internal/admin/webapp/session":
                result = issue_admin_webapp_session(request_body.get("initData"))
                self._send_json(200, {"success": True, **result})
                return
            if request_path == "/internal/admin/activation/approve":
                actor_id = str(request_body.get("adminTelegramId") or "").strip()
                target = str(request_body.get("requestId") or "").strip()
                company_id = str(request_body.get("companyId") or "comp_novda").strip() or "comp_novda"
                role = str(request_body.get("role") or "type").strip().lower() or "type"
                if not target:
                    raise ValueError("INVALID_REQUEST_BODY")
                _req, approved = approve_pending_device_request(actor_id, target, company_id, role)
                self._send_json(200, {"success": True, "request": approved})
                return
            if request_path == "/internal/admin/trigger-daily-report":
                target_date = request_body.get("date")
                target_company_id = request_body.get("companyId")
                target_telegram_id = request_body.get("telegramId")
                sent_count = send_daily_production_reports(
                    target_date=target_date,
                    target_company_id=target_company_id,
                    target_telegram_id=target_telegram_id
                )
                self._send_json(200, {"success": True, "sentCount": sent_count})
                return
            self._send_json(404, {"success": False, "error": {"code": "INTERNAL_ROUTE_NOT_FOUND"}})
        except ValueError as error:
            code = str(error) if str(error).isupper() and len(str(error)) <= 80 else "ADMIN_WEBAPP_REQUEST_REJECTED"
            if code in {"ADMIN_TELEGRAM_ID_NOT_AUTHORIZED", "ADMIN_SESSION_NOT_AUTHORIZED", "ADMIN_COMPANY_SCOPE_REQUIRED"}:
                status = 403
            elif code in {"INVALID_REQUEST_BODY", "INVALID_ACTIVATION_ROLE"}:
                status = 400
            else:
                status = 401
            self._send_json(status, {"success": False, "error": {"code": code}})
        except RuntimeError as error:
            raw = str(error)
            if raw.startswith("SIGNER_KEY_MISSING:"):
                self._send_json(503, {"success": False, "error": {"code": "SIGNER_KEY_MISSING"}})
                return
            code = raw if raw.isupper() and len(raw) <= 80 else "ACTIVATION_APPROVAL_FAILED"
            if code == "INVALID_DEVICE_TARGET":
                status = 400
            elif code in {"ACTIVATION_REQUEST_NOT_FOUND", "ACTIVATION_COMPANY_NOT_FOUND"}:
                status = 404
            elif code in {"ACTIVATION_REQUEST_NOT_PENDING", "AMBIGUOUS_DEVICE_TARGET"}:
                status = 409
            else:
                status = 502
            self._send_json(status, {"success": False, "error": {"code": code}})
        except Exception:
            self._send_json(503, {"success": False, "error": {"code": "ADMIN_WEBAPP_AUTH_UNAVAILABLE"}})

    def _send_json(self, status, payload):
        body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, _format, *_args):
        return


def run_health_server():
    ThreadingHTTPServer(("0.0.0.0", PORT), HealthHandler).serve_forever()


def issue_admin_webapp_session(init_data):
    claims = validate_webapp_init_data(init_data, BOT_TOKEN)
    try:
        access = api_request(
            "POST",
            "/internal/admin/webapp/authorize",
            {"telegramId": claims["telegramId"]},
        ).get("access")
    except RuntimeError as error:
        if str(error) == "ADMIN_TELEGRAM_ID_NOT_AUTHORIZED":
            raise ValueError(str(error)) from None
        raise
    if not isinstance(access, dict) or not isinstance(access.get("companyIds"), list) or not access["companyIds"]:
        raise ValueError("ADMIN_TELEGRAM_ID_NOT_AUTHORIZED")
    session = create_admin_web_session(claims["telegramId"], ADMIN_WEBAPP_SESSION_SECRET)
    return {"session": session, "user": claims["user"], "access": access}


def admin_webapp_is_healthy():
    if not ADMIN_WEBAPP_URL or not API_BASE_URL:
        return False
    api_origin = API_BASE_URL.rstrip("/")
    try:
        page_request = urllib.request.Request(
            f"{api_origin}/admin-app",
            headers={"Accept": "text/html", "Cache-Control": "no-cache"},
        )
        with urllib.request.urlopen(page_request, timeout=5) as response:
            if response.status != 200:
                return False
            page = response.read(256 * 1024)
        if b'name="novda-admin-webapp-version"' not in page or b'/admin-app/admin.js' not in page:
            return False

        script_request = urllib.request.Request(
            f"{api_origin}/admin-app/admin.js",
            headers={"Accept": "application/javascript", "Cache-Control": "no-cache"},
        )
        with urllib.request.urlopen(script_request, timeout=5) as response:
            if response.status != 200:
                return False
            script = response.read(256 * 1024)
        if b"const API = '/api/admin/webapp'" not in script or b"telegram.initData" not in script:
            return False

        session_request = urllib.request.Request(
            f"{api_origin}/api/admin/webapp/session",
            headers={"Accept": "application/json", "Cache-Control": "no-cache"},
        )
        try:
            with urllib.request.urlopen(session_request, timeout=5) as response:
                return False
        except urllib.error.HTTPError as error:
            if error.code != 401:
                return False
            try:
                probe = json.loads(error.read(4096).decode("utf-8"))
            finally:
                error.close()
            return probe.get("error", {}).get("code") == "ADMIN_SESSION_REQUIRED"
    except Exception:
        return False


def is_canonical_admin_webapp_url(value):
    parsed = urllib.parse.urlparse(str(value or "").strip())
    return (
        parsed.scheme == "https"
        and parsed.netloc == "sync.novdatextile.uz"
        and parsed.path == "/admin-app"
        and not parsed.query
        and not parsed.fragment
    )


def configure_admin_webapp_menu():
    global ADMIN_WEBAPP_READY
    if not admin_webapp_is_healthy():
        ADMIN_WEBAPP_READY = False
        return False
    try:
        telegram_request("setChatMenuButton", {
            "menu_button": {
                "type": "web_app",
                "text": "📱 Boshqaruv Paneli",
                "web_app": {"url": ADMIN_WEBAPP_URL},
            }
        })
        ADMIN_WEBAPP_READY = True
        return True
    except Exception:
        ADMIN_WEBAPP_READY = False
        return False


def configure_admin_commands():
    global ADMIN_COMMANDS_READY
    try:
        telegram_request("setMyCommands", {
            "commands": ADMIN_BOT_COMMAND_MENU,
            "scope": {"type": "all_private_chats"},
        })
        ADMIN_COMMANDS_READY = True
    except Exception:
        ADMIN_COMMANDS_READY = False
    return ADMIN_COMMANDS_READY


def run_polling():
    global LAST_TELEGRAM_SUCCESS, TELEGRAM_CONNECTED
    offset = 0
    last_pending_poll = 0.0
    while True:
        try:
            if not TELEGRAM_CONNECTED:
                telegram_request("getMe", {})
                TELEGRAM_CONNECTED = True
            if not ADMIN_COMMANDS_READY:
                configure_admin_commands()
            if not ADMIN_WEBAPP_READY:
                configure_admin_webapp_menu()
            result = telegram_request("getUpdates", {"offset": offset, "timeout": 20, "allowed_updates": ["message"]})
            LAST_TELEGRAM_SUCCESS = time.time()
            for update in result.get("result", []):
                offset = max(offset, int(update.get("update_id", 0)) + 1)
                process_update(update)
            if time.time() - last_pending_poll >= 20:
                check_and_send_daily_reports()
                last_pending_poll = time.time()
        except Exception as error:
            TELEGRAM_CONNECTED = False
            print(f"ADMIN_BOT_POLL_RETRY code={html.escape(str(error))}", flush=True)
            time.sleep(5)


def configure():
    global BOT_TOKEN, ADMIN_API_TOKEN, API_BASE_URL
    global ADMIN_WEBAPP_URL, ADMIN_WEBAPP_SESSION_SECRET, CONFIGURATION_READY
    global ADMIN_REPORT_CHANNEL_IDS, ADMIN_REPORT_CHANNEL_COMPANY_ID, ACTIVATION_ADMIN_IDS, SIGNER_KEY_FILE
    BOT_TOKEN = read_secret("ADMIN_BOT_TOKEN", "ADMIN_BOT_TOKEN_FILE")
    ADMIN_API_TOKEN = read_secret("NOVDA_ADMIN_API_TOKEN")
    API_BASE_URL = os.environ.get("NOVDA_ADMIN_API_URL", "").strip()
    ADMIN_WEBAPP_URL = os.environ.get("ADMIN_WEBAPP_URL", "").strip()
    ADMIN_WEBAPP_SESSION_SECRET = read_secret("NOVDA_ADMIN_WEBAPP_SESSION_SECRET")
    ADMIN_REPORT_CHANNEL_IDS = [
        chat_id.strip()
        for chat_id in os.environ.get("NOVDA_ADMIN_REPORT_CHANNEL_IDS", "").split(",")
        if chat_id.strip()
    ]
    ADMIN_REPORT_CHANNEL_COMPANY_ID = os.environ.get("NOVDA_ADMIN_REPORT_CHANNEL_COMPANY_ID", "").strip()
    raw_activation_admins = read_secret("NOVDA_ACTIVATION_ADMIN_IDS") or DEFAULT_ACTIVATION_ADMIN_IDS
    ACTIVATION_ADMIN_IDS = parse_id_set(raw_activation_admins)
    SIGNER_KEY_FILE = os.environ.get("NOVDA_SIGNER_KEY_FILE", DEFAULT_SIGNER_KEY_FILE).strip() or DEFAULT_SIGNER_KEY_FILE
    webapp_url_ready = is_canonical_admin_webapp_url(ADMIN_WEBAPP_URL)
    CONFIGURATION_READY = bool(
        BOT_TOKEN and ADMIN_API_TOKEN and API_BASE_URL
        and webapp_url_ready and len(ADMIN_WEBAPP_SESSION_SECRET.encode("utf-8")) >= 32
    )
    if not BOT_TOKEN:
        print("ADMIN_BOT_TOKEN_BLOCKED", flush=True)
    if not ADMIN_API_TOKEN or not API_BASE_URL:
        print("ADMIN_API_CONFIGURATION_BLOCKED", flush=True)
    if not webapp_url_ready:
        print("ADMIN_WEBAPP_URL_BLOCKED", flush=True)
    if len(ADMIN_WEBAPP_SESSION_SECRET.encode("utf-8")) < 32:
        print("ADMIN_WEBAPP_SESSION_SECRET_BLOCKED", flush=True)
    return CONFIGURATION_READY


def main():
    configure()
    threading.Thread(target=run_health_server, daemon=True).start()
    if not CONFIGURATION_READY:
        while True:
            time.sleep(60)
    run_polling()


if __name__ == "__main__":
    main()
