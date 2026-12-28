#!/usr/bin/env python3
"""Novda worker Telegram bot backed by the authenticated VPS API."""

import hashlib
import hmac
import html
import http.client
import json
import os
import re
import socket
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


PORT = int(os.environ.get("PORT", "8081"))
API_BASE_URL = os.environ.get("NOVDA_WORKER_API_URL", "").strip().rstrip("/")
WORKER_WEBAPP_URL = os.environ.get("WORKER_WEBAPP_URL", "").strip()
DEFAULT_COMPANY_ID = os.environ.get("DEFAULT_COMPANY_ID", "").strip()
BOT_TOKEN = ""
WORKER_API_TOKEN = ""
WORKER_AUTH_HMAC_SECRET = ""
CONFIGURATION_READY = False
TELEGRAM_CONNECTED = False
CONSECUTIVE_POLL_FAILURES = 0
USER_STATES = {}


def safe_error_summary(error):
    text = str(error if error is not None else "")
    if BOT_TOKEN:
        text = text.replace(BOT_TOKEN, "<redacted>")
    return text[:200] or type(error).__name__


def install_ipv4_preference():
    orig_getaddrinfo = socket.getaddrinfo

    def ipv4_first_getaddrinfo(host, port, family=0, type=0, proto=0, flags=0):
        results = orig_getaddrinfo(host, port, family, type, proto, flags)
        if family in (0, socket.AF_UNSPEC):
            ipv4 = [entry for entry in results if entry[0] == socket.AF_INET]
            if ipv4:
                return ipv4
        return results

    socket.getaddrinfo = ipv4_first_getaddrinfo


def read_secret(name, file_name=None):
    file_path = os.environ.get(file_name or f"{name}_FILE", "").strip()
    if file_path:
        try:
            with open(file_path, "r", encoding="utf-8") as secret_file:
                return secret_file.read().strip()
        except OSError:
            return ""
    return os.environ.get(name, "").strip()


def escape(value):
    return html.escape(str(value if value is not None else ""), quote=True)


def worker_web_token(company_id, worker_id, telegram_id, expires_at=None, secret=None):
    key = WORKER_AUTH_HMAC_SECRET if secret is None else secret
    if not key:
        raise RuntimeError("WORKER_AUTH_NOT_CONFIGURED")
    expires = int(expires_at if expires_at is not None else time.time() + 15 * 60)
    message = f"v1:{company_id}:{int(worker_id)}:{str(telegram_id)}:{expires}"
    return expires, hmac.new(key.encode("utf-8"), message.encode("utf-8"), hashlib.sha256).hexdigest()


def get_webapp_full_url(company_id, worker_id, telegram_id):
    if not WORKER_WEBAPP_URL:
        return ""
    expires, token = worker_web_token(company_id, worker_id, telegram_id)
    params = urllib.parse.urlencode({
        "companyId": company_id,
        "workerId": int(worker_id),
        "telegramId": str(telegram_id),
        "expiresAt": expires,
        "authToken": token,
    })
    return f"{WORKER_WEBAPP_URL}{'&' if '?' in WORKER_WEBAPP_URL else '?'}{params}"


def api_request(method, route, payload=None, query=None):
    if not API_BASE_URL or not WORKER_API_TOKEN:
        raise RuntimeError("WORKER_API_CONFIGURATION_BLOCKED")
    url = f"{API_BASE_URL}/{route.lstrip('/')}"
    if query:
        url += "?" + urllib.parse.urlencode(query)
    body = None if payload is None else json.dumps(payload, separators=(",", ":")).encode("utf-8")
    headers = {"Accept": "application/json", "x-novda-worker-token": WORKER_API_TOKEN}
    if body is not None:
        headers["Content-Type"] = "application/json"
    max_attempts = 2 if method == "GET" else 1
    for attempt in range(max_attempts):
        request = urllib.request.Request(url, data=body, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=12) as response:
                result = json.loads(response.read(128 * 1024).decode("utf-8"))
            break
        except urllib.error.HTTPError as error:
            if error.code in (502, 503, 504) and attempt + 1 < max_attempts:
                time.sleep(0.35)
                continue
            try:
                parsed = json.loads(error.read(64 * 1024).decode("utf-8"))
                code = parsed.get("error", {}).get("code", "WORKER_API_REJECTED")
            except Exception:
                code = "WORKER_API_REJECTED"
            raise RuntimeError(code) from None
        except (urllib.error.URLError, TimeoutError, OSError, http.client.HTTPException) as error:
            if attempt + 1 < max_attempts:
                time.sleep(0.35)
                continue
            print(f"WORKER_API_RETRY route={route} err={type(error).__name__}", flush=True)
            raise RuntimeError("WORKER_API_UNAVAILABLE") from None
        except Exception:
            raise RuntimeError("WORKER_API_UNAVAILABLE") from None
    if not isinstance(result, dict) or result.get("success") is not True:
        code = result.get("error", {}).get("code", "WORKER_API_RESPONSE_INVALID") if isinstance(result, dict) else "WORKER_API_RESPONSE_INVALID"
        raise RuntimeError(code)
    return result


def get_worker_binding(telegram_id):
    return api_request("GET", f"/api/worker/bindings/by-telegram/{urllib.parse.quote(str(telegram_id), safe='')}").get("binding")


def get_worker_id_binding(company_id, worker_id):
    return api_request("GET", "/api/worker/bindings/by-worker", query={"companyId": company_id, "workerId": worker_id}).get("binding")


def get_worker_enrollment(company_id, worker_id):
    return api_request("GET", "/api/worker/enrollment", query={"companyId": company_id, "workerId": worker_id}).get("worker")


def save_worker_binding(telegram_id, worker_id, company_id, username="", pin=None):
    return api_request("POST", "/api/worker/bindings", {
        "telegramId": str(telegram_id),
        "workerId": int(worker_id),
        "companyId": company_id,
        "username": str(username or "")[:64],
        "pin": pin,
    }).get("binding")


def get_worker_profile_and_stats(company_id, worker_id, telegram_id):
    return api_request("GET", "/api/worker/profile", query={
        "companyId": company_id,
        "workerId": worker_id,
        "telegramId": telegram_id,
    }).get("profile")


def get_worker_recent_tickets(company_id, worker_id, telegram_id, limit=8):
    result = api_request("GET", "/api/worker/tickets", query={
        "companyId": company_id,
        "workerId": worker_id,
        "telegramId": telegram_id,
        "limit": limit,
    })
    return result.get("tickets", [])


def format_money(amount):
    if amount is None:
        return "Noma’lum"
    try:
        return f"{int(round(float(amount))):,}".replace(",", " ") + " so'm"
    except (TypeError, ValueError, OverflowError):
        return "Noma’lum"


def format_number(amount):
    if amount is None:
        return "—"
    try:
        return f"{int(round(float(amount))):,}".replace(",", " ")
    except (TypeError, ValueError, OverflowError):
        return "—"


ADJUSTMENT_LABELS = {
    "AVANS": ("💵", "Avans"),
    "JARIMA": ("⚠️", "Jarima"),
    "MAGAZIN": ("🛒", "Magazin"),
    "OKLAD": ("💰", "Oklad"),
    "STAJ": ("📌", "Staj"),
}


def format_notification_text(item):
    event_type = str(item.get("eventType") or "")
    payload = item.get("payload") if isinstance(item.get("payload"), dict) else {}
    if event_type == "TICKET_SUBMITTED":
        model_name = escape(payload.get("modelName") or payload.get("modelId") or "—")
        patta_number = escape(payload.get("pattaNumber") if payload.get("pattaNumber") is not None else "—")
        party_number = escape(payload.get("partyNumber") or "-")
        size = escape(payload.get("size") or "-")
        color = escape(payload.get("color") or "-")
        ops = payload.get("operations") if isinstance(payload.get("operations"), list) else []
        lines = [
            "🎫 <b>Yangi patta kiritildi!</b>",
            f"👗 <b>{model_name}</b> · Patta #{patta_number}",
            f"Partiya: {party_number} · Razmer: {size} · Rang: {color}",
        ]
        if ops:
            lines.append("")
            for op in ops[:8]:
                op_name = escape(op.get("opName") or "—")
                op_qty = format_number(op.get("qty"))
                op_amount = op.get("amount")
                if op_amount is None:
                    lines.append(f"• {op_name}: {op_qty} dona (narx noma’lum)")
                else:
                    lines.append(f"• {op_name}: {op_qty} dona · <b>+{format_money(op_amount)}</b>")
            if len(ops) > 8:
                lines.append(f"• ... yana {len(ops) - 8} ta operatsiya")
        lines.append("")
        lines.append(f"✅ Bajargan ish: <b>+{format_number(payload.get('qty'))} dona</b>")
        if payload.get("hasUnknownRate"):
            lines.append(f"💵 Aniqlangan summa: <b>{format_money(payload.get('knownAmount'))}</b> (ba’zi narx noma’lum)")
        else:
            lines.append(f"💵 Summa: <b>+{format_money(payload.get('knownAmount'))}</b>")
        return "\n".join(lines)
    if event_type == "ADJUSTMENT_POSTED":
        adj_type = str(payload.get("type") or "").upper()
        icon, label = ADJUSTMENT_LABELS.get(adj_type, ("📝", adj_type or "Yozuv"))
        amount = payload.get("amount")
        return (
            f"{icon} <b>Yangi yozuv: {escape(label)}</b>\n"
            f"💵 Summa: <b>{format_money(amount)}</b>"
        )
    if event_type == "PAYOUT_PAID":
        period_name = escape(payload.get("periodName") or payload.get("periodId") or "—")
        amount = payload.get("amount")
        return (
            "✅ <b>Oylik to‘landi!</b>\n"
            f"📅 Davr: <b>{period_name}</b>\n"
            f"💵 To‘langan summa: <b>{format_money(amount)}</b>"
        )
    return ""


def dispatch_pending_notifications():
    result = api_request("GET", "/api/worker/notifications/pending", query={"limit": 25})
    items = result.get("notifications") if isinstance(result, dict) else None
    if not isinstance(items, list) or not items:
        return {"delivered": 0, "failed": 0}
    delivered_ids = []
    failed = []
    for item in items:
        nid = item.get("notificationId")
        telegram_id = str(item.get("telegramId") or "")
        company_id = str(item.get("companyId") or "")
        worker_id = item.get("workerId")
        if not nid or not re.fullmatch(r"[1-9][0-9]{0,23}", telegram_id):
            continue
        text = format_notification_text(item)
        if not text:
            delivered_ids.append(nid)
            continue
        reply_markup = None
        if WORKER_WEBAPP_URL and company_id and worker_id:
            try:
                url = get_webapp_full_url(company_id, worker_id, telegram_id)
                if url:
                    reply_markup = {"inline_keyboard": [[{"text": "📱 Mening hisobimni ochish", "web_app": {"url": url}}]]}
            except Exception:
                reply_markup = None
        try:
            send_message(int(telegram_id), text, reply_markup)
            delivered_ids.append(nid)
        except Exception as send_err:
            failed.append({"id": nid, "error": safe_error_summary(send_err)})
    if delivered_ids or failed:
        try:
            api_request("POST", "/api/worker/notifications/ack", {
                "deliveredIds": delivered_ids,
                "failed": failed,
            })
        except Exception as ack_err:
            print(f"WORKER_NOTIFY_ACK_FAILED code={escape(safe_error_summary(ack_err))}", flush=True)
    return {"delivered": len(delivered_ids), "failed": len(failed)}


def run_notifications_loop():
    while True:
        try:
            dispatch_pending_notifications()
        except Exception as error:
            print(f"WORKER_NOTIFY_POLL_ERROR code={escape(safe_error_summary(error))}", flush=True)
        time.sleep(8)


def telegram_api(method, payload):
    if not BOT_TOKEN:
        raise RuntimeError("WORKER_BOT_TOKEN_BLOCKED")
    url = f"https://api.telegram.org/bot{BOT_TOKEN}/{method}"
    raw_body = json.dumps(payload).encode("utf-8")
    is_long_poll = method == "getUpdates"
    req_timeout = 25 if is_long_poll else 12
    max_attempts = 1 if is_long_poll else 2
    for attempt in range(max_attempts):
        request = urllib.request.Request(
            url,
            data=raw_body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=req_timeout) as response:
                result = json.loads(response.read(256 * 1024).decode("utf-8"))
            break
        except urllib.error.HTTPError as error:
            desc = ""
            retry_after = 0
            try:
                parsed = json.loads(error.read(64 * 1024).decode("utf-8"))
                desc = str(parsed.get("description", ""))[:160]
                retry_after = int(parsed.get("parameters", {}).get("retry_after", 0) or 0)
            except Exception:
                pass
            if error.code in (429, 500, 502, 503, 504) and attempt + 1 < max_attempts:
                time.sleep(min(max(retry_after, 0.4), 5))
                continue
            print(f"TELEGRAM_HTTP_ERROR method={method} status={error.code} desc={safe_error_summary(desc)}", flush=True)
            if 400 <= error.code < 500 and error.code != 429:
                raise RuntimeError("TELEGRAM_API_REJECTED") from None
            raise RuntimeError("TELEGRAM_API_UNAVAILABLE") from None
        except (urllib.error.URLError, TimeoutError, OSError, http.client.HTTPException) as error:
            if attempt + 1 < max_attempts:
                time.sleep(0.4)
                continue
            print(f"TELEGRAM_NET_ERROR method={method} err={type(error).__name__}:{safe_error_summary(error)}", flush=True)
            raise RuntimeError("TELEGRAM_API_UNAVAILABLE") from None
        except Exception:
            raise RuntimeError("TELEGRAM_API_UNAVAILABLE") from None
    if not result.get("ok"):
        raise RuntimeError("TELEGRAM_API_REJECTED")
    return result


def send_message(chat_id, text, reply_markup=None):
    payload = {"chat_id": chat_id, "text": text, "parse_mode": "HTML"}
    if reply_markup:
        payload["reply_markup"] = reply_markup
    return telegram_api("sendMessage", payload)


def main_keyboard(binding, telegram_id):
    company_id = binding["company_id"]
    worker_id = binding["worker_id"]
    keyboard = []
    webapp_url = get_webapp_full_url(company_id, worker_id, telegram_id)
    if webapp_url:
        keyboard.append([{"text": "📱 Mening hisobim (Web App)", "web_app": {"url": webapp_url}}])
    return {"keyboard": keyboard, "resize_keyboard": True, "is_persistent": True}


def send_profile(chat_id, telegram_id, binding):
    profile = get_worker_profile_and_stats(binding["company_id"], binding["worker_id"], telegram_id)
    unavailable = profile.get("accountingStatus") == "UNAVAILABLE"
    incomplete = profile.get("accountingStatus") != "COMPLETE"
    warning = ("\n⚠️ Davr mavjud emas; oylik hisoblanmagan.\n" if unavailable else
               f"\n⚠️ Hisob to‘liq emas: {profile.get('unknownEntryCount', 0)} ta ish narxi noma’lum, "
               f"{profile.get('unresolvedAdjustmentCount', 0)} ta tuzatish aniqlanmagan. "
               "Ko‘rsatilgan summa faqat aniqlangan ishlar bo‘yicha hisoblangan; yakuniy oylik emas.\n") if incomplete else ""
    text = (
        f"📊 <b>SHAXSIY HISOB-KITOB</b>\n"
        f"👤 {escape(profile['worker_name'])} (ID: #{profile['worker_id']})\n"
        f"📅 Davr: {escape(profile['period_name'])}\n\n"
        f"💵 {'Hisoblangan summa' if incomplete else 'Jami ishlangan'}: {format_money(profile['gross'])}\n"
        f"➖ Jarima: {format_money(profile['jarima'])}\n"
        f"✅ <b>{'Sof summa' if incomplete else 'Sof foyda'}: {format_money(profile['net'])}</b>\n"
        f"{warning}"
        f"🏷 Bajarilgan ish: {format_number(profile['pieces'])} dona"
    )
    send_message(chat_id, text, main_keyboard(binding, telegram_id))


def send_operations(chat_id, telegram_id, binding):
    profile = get_worker_profile_and_stats(binding["company_id"], binding["worker_id"], telegram_id)
    incomplete = profile.get("accountingStatus") != "COMPLETE"
    if profile.get("accountingStatus") == "UNAVAILABLE":
        send_message(chat_id, "Davr mavjud emas; ish haqi hisoblanmagan.", main_keyboard(binding, telegram_id))
        return
    breakdown = profile.get("models_breakdown") or {}
    if not breakdown:
        send_message(chat_id, "Joriy davrda sizga operatsiyalar kiritilmagan.", main_keyboard(binding, telegram_id))
        return
    lines = ["<b>BAJARILGAN ISHLAR</b>"]
    for model in breakdown.values():
        lines.append(f"\n👗 <b>{escape(model['name'])}</b>: {format_money(model['earnings'])}")
        for operation in model.get("operations", []):
            rate = operation.get('rate')
            lines.append(
                f"  • {escape(operation['name'])}: {format_number(operation['qty'])} dona × "
                f"{format_number(rate)} so'm = <b>{format_money(operation['amount'])}</b>" if rate is not None else
                f"  • {escape(operation['name'])}: {format_number(operation['qty'])} dona × narx noma’lum = <b>summa noma’lum</b>"
            )
    lines.append(f"\n{'Narxi ma’lum ishlar bo‘yicha jami' if incomplete else 'Jami'}: <b>{format_money(profile['gross'])}</b>")
    if incomplete:
        lines.append(f"⚠️ Hisob to‘liq emas: {profile.get('unknownEntryCount', 0)} ta ish narxi noma’lum, {profile.get('unresolvedAdjustmentCount', 0)} ta tuzatish aniqlanmagan. Yakuniy oylik emas.")
    send_message(chat_id, "\n".join(lines), main_keyboard(binding, telegram_id))


def send_tickets(chat_id, telegram_id, binding):
    tickets = get_worker_recent_tickets(binding["company_id"], binding["worker_id"], telegram_id, 8)
    if not tickets:
        send_message(chat_id, "Hozircha sizga tegishli topshirilgan pattalar topilmadi.", main_keyboard(binding, telegram_id))
        return
    lines = ["<b>OXIRGI PATTALAR</b>"]
    for ticket in tickets:
        lines.append(
            f"\n🏷 {escape(ticket.get('model_name') or ticket.get('model_id'))} · Patta #{escape(ticket.get('patta_number'))}"
            f"\nPartiya: {escape(ticket.get('party_number'))} · Razmer: {escape(ticket.get('size') or '-')} · Rang: {escape(ticket.get('color') or '-')}"
            f"\nChok: {escape(ticket.get('my_operations') or '')} · Bajarilgan ish: {escape(ticket.get('my_qty') if ticket.get('my_qty') is not None else '—')} dona"
            f"\n{escape(ticket.get('submitted_at'))}"
        )
    send_message(chat_id, "".join(lines), main_keyboard(binding, telegram_id))


def begin_registration(chat_id, user):
    telegram_id = str(user.get("id", ""))
    binding = get_worker_binding(telegram_id)
    if binding:
        state = {"step": "BOUND", "binding": binding}
        USER_STATES[telegram_id] = state
        send_message(
            chat_id,
            f"Assalomu alaykum, <b>{escape(binding['worker_name'])}</b>!\n\n"
            "Barcha hisob-kitoblar va bajargan ishlaringiz Web App orqali ko'rsatiladi.\n"
            "Ko'rish uchun pastdagi <b>Mening hisobim</b> tugmasini bosing:",
            main_keyboard(binding, telegram_id),
        )
        return
    if not DEFAULT_COMPANY_ID:
        raise RuntimeError("WORKER_COMPANY_NOT_CONFIGURED")
    USER_STATES[telegram_id] = {"step": "WAITING_CONTACT", "company_id": DEFAULT_COMPANY_ID}
    reply_markup = {
        "keyboard": [[{"text": "📱 Telefon raqamni ulashish", "request_contact": True}]],
        "resize_keyboard": True,
        "one_time_keyboard": True,
    }
    send_message(
        chat_id,
        "Assalomu alaykum!\n\n"
        # "Davom etish uchun telefon raqamingizni ulashing. Keyingi bosqichlar — suratga olish va "
        # "Ishchi ID kiritish — Web App ichida bajariladi:",
        "Davom etish uchun telefon raqamingizni ulashing. Keyingi bosqich — "
        "Ishchi ID kiritish — Web App ichida bajariladi:",
        reply_markup,
    )


def send_onboarding_webapp(chat_id, user, state):
    telegram_id = str(user.get("id", ""))
    if not WORKER_WEBAPP_URL:
        send_message(chat_id, "Web App manzili sozlanmagan. Korxona ma'muriyatiga murojaat qiling.")
        return
    company_id = state.get("company_id")
    if not company_id:
        raise RuntimeError("WORKER_COMPANY_NOT_CONFIGURED")
    expires, token = worker_web_token(company_id, 0, telegram_id)
    params = urllib.parse.urlencode({
        "onboarding": "1", "companyId": company_id,
        "telegramId": telegram_id, "expiresAt": expires, "authToken": token,
    })
    url = f"{WORKER_WEBAPP_URL}{'&' if '?' in WORKER_WEBAPP_URL else '?'}{params}"
    # send_message(chat_id, "Rahmat! Endi Web App’ni ochib, kamera ruxsatini bering va Ishchi ID raqamingizni kiriting.", {
    send_message(chat_id, "Rahmat! Endi Web App’ni ochib, Ishchi ID raqamingizni kiriting.", {
        "inline_keyboard": [[{"text": "📱 Web App’ni ochish", "web_app": {"url": url}}]]
    })


def start_worker_id_check(chat_id, user, telegram_id, state, text):
    if not re.fullmatch(r"\d{1,9}", text.strip()):
        send_message(chat_id, "Faqat o'zingizning raqamli Ishchi ID raqamingizni yuboring.")
        return
    worker_id = int(text.strip())
    company_id = state["company_id"]
    claimed = get_worker_id_binding(company_id, worker_id)
    if claimed and str(claimed.get("telegram_id")) != telegram_id:
        send_message(chat_id, "Ushbu ishchi hisob boshqa Telegram akkauntiga biriktirilgan. Korxona ma'muriyatiga murojaat qiling.")
        return
    worker = get_worker_enrollment(company_id, worker_id)
    if not worker.get("pin_required"):
        state.update({"worker_id": worker_id, "worker_name": worker["worker_name"]})
        finish_registration(chat_id, user, telegram_id, state, pin=None)
        return
    if not worker.get("pin_configured"):
        send_message(chat_id, "Ushbu ishchi hisob uchun PIN-kod sozlanmagan. Xavfsiz ulash uchun korxona ma'muriyatiga murojaat qiling.")
        return
    state.update({"worker_id": worker_id, "worker_name": worker["worker_name"]})
    state["step"] = "WAITING_PIN"
    send_message(chat_id, f"Xodim topildi: <b>{escape(worker['worker_name'])}</b>. Himoyalangan shaxsiy PIN-kodingizni yuboring.")


def finish_registration(chat_id, user, telegram_id, state, pin=None):
    binding = save_worker_binding(
        telegram_id,
        state["worker_id"],
        state["company_id"],
        user.get("username", ""),
        pin,
    )
    USER_STATES[telegram_id] = {"step": "BOUND", "binding": binding}
    send_message(chat_id, f"Profil muvaffaqiyatli bog'landi: <b>{escape(binding['worker_name'])}</b>.", main_keyboard(binding, telegram_id))
    send_profile(chat_id, telegram_id, binding)


def handle_text(chat_id, user, text, message_id=None):
    telegram_id = str(user.get("id", ""))
    if text.strip().lower() == "/start":
        USER_STATES.pop(telegram_id, None)
        begin_registration(chat_id, user)
        return
    state = USER_STATES.get(telegram_id, {})
    # A cached binding is only UI state: an admin may have unbound or reassigned
    # the account since the last update. Refresh before signing a keyboard or
    # showing even a previously known worker name.
    binding = get_worker_binding(telegram_id)
    if not binding and state.get("step") == "BOUND":
        USER_STATES.pop(telegram_id, None)
        state = {}
    if binding:
        USER_STATES[telegram_id] = {"step": "BOUND", "binding": binding}
        lowered = text.strip().lower()
        if lowered in ("/start", "🔄 yangilash", "/refresh"):
            send_message(
                chat_id,
                f"Assalomu alaykum, <b>{escape(binding['worker_name'])}</b>!\n\n"
                "Hisob-kitoblar va ishlaringizni ko'rish uchun "
                "quyidagi <b>Mening hisobim</b> tugmasini bosing:",
                main_keyboard(binding, telegram_id)
            )
        elif lowered in ("💰 sof foyda va oylik", "/hisob"):
            send_profile(chat_id, telegram_id, binding)
        elif lowered in ("📋 bajargan ishlarim", "/operatsiyalar"):
            send_operations(chat_id, telegram_id, binding)
        elif lowered in ("🎫 oxirgi pattalarim", "/pattalar"):
            send_tickets(chat_id, telegram_id, binding)
        elif lowered in ("ℹ️ yordam", "/help"):
            send_message(
                chat_id,
                "Barcha hisob-kitoblar va ma'lumotlar Web App orqali ko'rsatiladi.\n"
                "Ko'rish uchun pastdagi <b>Mening hisobim</b> tugmasini bosing.",
                main_keyboard(binding, telegram_id)
            )
        else:
            send_message(
                chat_id,
                "Hisob-kitoblarni ko'rish uchun <b>Mening hisobim</b> tugmasini bosing.",
                main_keyboard(binding, telegram_id)
            )
        return

    if not state:
        begin_registration(chat_id, user)
        return
    if state.get("step") == "WAITING_COMPANY_ID":
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", text.strip()):
            send_message(chat_id, "Korxona ID formati noto'g'ri.")
            return
        state.update({"step": "WAITING_WORKER_ID", "company_id": text.strip()})
        send_message(chat_id, "Endi Ishchi ID raqamingizni yuboring.")
        return
    if state.get("step") == "WAITING_WORKER_ID":
        try:
            start_worker_id_check(chat_id, user, telegram_id, state, text)
        except RuntimeError as error:
            send_message(chat_id, f"Tekshirib bo'lmadi: <code>{escape(error)}</code>")
        return
    if state.get("step") == "WAITING_PIN":
        if message_id:
            try:
                telegram_api("deleteMessage", {"chat_id": chat_id, "message_id": message_id})
            except Exception:
                pass
        try:
            finish_registration(chat_id, user, telegram_id, state, text.strip())
        except RuntimeError as error:
            send_message(chat_id, f"Bog'lab bo'lmadi: <code>{escape(error)}</code>. Qayta urinib ko'ring yoki ma'muriyatga murojaat qiling.")
            state["step"] = "WAITING_PIN"
        return
def process_update(update):
    message = update.get("message") or {}
    chat = message.get("chat") or {}
    chat_id = chat.get("id")
    user = message.get("from") or {}
    # Identity is not a response destination: group members may be bound workers.
    # Reject before reading financial data, signing WebApp links or changing state.
    telegram_id = str(user.get("id", ""))
    if (chat.get("type") != "private" or user.get("is_bot")
            or not re.fullmatch(r"[1-9][0-9]{0,23}", telegram_id)
            or str(chat_id) != telegram_id):
        return
    web_app_data = message.get("web_app_data")
    if web_app_data and chat_id:
        try:
            payload = json.loads(web_app_data.get("data", "{}"))
            if payload.get("action") == "bind_request":
                worker_id = int(payload.get("workerId"))
                company_id = payload.get("companyId") or DEFAULT_COMPANY_ID
                if not company_id:
                    raise RuntimeError("WORKER_COMPANY_NOT_CONFIGURED")
                binding = save_worker_binding(
                    telegram_id,
                    worker_id,
                    company_id,
                    user.get("username", ""),
                    None,
                )
                USER_STATES[telegram_id] = {"step": "BOUND", "binding": binding}
                send_message(
                    chat_id,
                    f"✅ <b>Profil muvaffaqiyatli bog'landi: {escape(binding['worker_name'])}!</b>\n\n"
                    "Endi barcha hisob-kitoblaringizni Web App orqali ko'rishingiz mumkin:",
                    main_keyboard(binding, telegram_id),
                )
                return
            if payload.get("action") == "onboarding_complete":
                binding = get_worker_binding(telegram_id)
                if not binding:
                    send_message(chat_id, "Profil hali ulanmagan. Web App’da qayta urinib ko‘ring.")
                    return
                USER_STATES[telegram_id] = {"step": "BOUND", "binding": binding}
                send_message(chat_id, f"✅ Profil ulandi: <b>{escape(binding['worker_name'])}</b>. Web App’ni ochish uchun tugmani bosing.", main_keyboard(binding, telegram_id))
                return
        except Exception as error:
            send_message(chat_id, f"Bog'lanishda xatolik yuz berdi: <code>{escape(str(error))}</code>")
            return

    contact = message.get("contact")
    if contact and chat_id:
        state = USER_STATES.get(telegram_id, {})
        if state.get("step") != "WAITING_CONTACT":
            return
        if str(contact.get("user_id", "")) != telegram_id:
            send_message(chat_id, "Iltimos, o'zingizning telefon raqamingizni tugma orqali ulashing.")
            return
        phone = str(contact.get("phone_number", "")).strip()
        if not re.fullmatch(r"\+?[0-9 ()-]{7,24}", phone):
            send_message(chat_id, "Telefon raqam formati noto'g'ri. Qayta ulashing.")
            return
        state["phone"] = phone
        state["contact_name"] = " ".join(part for part in (contact.get("first_name"), contact.get("last_name")) if part).strip()[:160]
        try:
            api_request("POST", "/api/worker/onboarding-contact", {
                "telegramId": telegram_id,
                "companyId": state["company_id"],
                "phoneNumber": phone,
                "contactName": state["contact_name"],
            })
        except RuntimeError as error:
            send_message(chat_id, f"Kontaktni saqlab bo'lmadi: <code>{escape(error)}</code>. Qayta /start bosing.")
            return
        state["step"] = "WAITING_WEBAPP"
        send_onboarding_webapp(chat_id, user, state)
        return

    text = message.get("text")
    if chat_id and text:
        try:
            handle_text(chat_id, user, text, message.get("message_id"))
        except RuntimeError as error:
            try:
                send_message(chat_id, f"Xizmat vaqtincha mavjud emas: <code>{escape(error)}</code>")
            except Exception as send_err:
                print(f"WORKER_BOT_NOTIFY_FAILED err={escape(safe_error_summary(send_err))}", flush=True)


class HealthHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/health":
            self.send_response(404)
            self.end_headers()
            return
        healthy = CONFIGURATION_READY and TELEGRAM_CONNECTED
        body = json.dumps({"status": "ok" if healthy else "blocked", "service": "novda-worker-bot"}).encode("utf-8")
        try:
            self.send_response(200 if healthy else 503)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            return

    def log_message(self, _format, *_args):
        return


def run_health_server():
    ThreadingHTTPServer(("0.0.0.0", PORT), HealthHandler).serve_forever()


def configure():
    global BOT_TOKEN, WORKER_API_TOKEN, WORKER_AUTH_HMAC_SECRET, CONFIGURATION_READY
    BOT_TOKEN = read_secret("WORKER_BOT_TOKEN", "WORKER_BOT_TOKEN_FILE")
    WORKER_API_TOKEN = read_secret("NOVDA_WORKER_API_TOKEN")
    WORKER_AUTH_HMAC_SECRET = read_secret("WORKER_AUTH_HMAC_SECRET")
    CONFIGURATION_READY = bool(BOT_TOKEN and WORKER_API_TOKEN and WORKER_AUTH_HMAC_SECRET and API_BASE_URL)
    if not BOT_TOKEN:
        print("WORKER_BOT_TOKEN_BLOCKED", flush=True)
    if not WORKER_API_TOKEN or not API_BASE_URL:
        print("WORKER_API_CONFIGURATION_BLOCKED", flush=True)
    if not WORKER_AUTH_HMAC_SECRET:
        print("WORKER_AUTH_HMAC_SECRET_BLOCKED", flush=True)
    return CONFIGURATION_READY


def run_polling():
    global TELEGRAM_CONNECTED, CONSECUTIVE_POLL_FAILURES
    offset = 0
    bot_verified = False
    while True:
        try:
            if not bot_verified:
                telegram_api("getMe", {})
                bot_verified = True
                TELEGRAM_CONNECTED = True
                CONSECUTIVE_POLL_FAILURES = 0
            result = telegram_api("getUpdates", {"offset": offset, "timeout": 20, "allowed_updates": ["message"]})
            TELEGRAM_CONNECTED = True
            CONSECUTIVE_POLL_FAILURES = 0
            for update in result.get("result", []):
                offset = max(offset, int(update.get("update_id", 0)) + 1)
                try:
                    process_update(update)
                except Exception as update_error:
                    print(f"WORKER_BOT_UPDATE_ERROR code={escape(safe_error_summary(update_error))}", flush=True)
        except Exception as error:
            CONSECUTIVE_POLL_FAILURES += 1
            if CONSECUTIVE_POLL_FAILURES >= 3:
                TELEGRAM_CONNECTED = False
            print(f"WORKER_BOT_POLL_RETRY attempt={CONSECUTIVE_POLL_FAILURES} code={escape(safe_error_summary(error))}", flush=True)
            time.sleep(min(2 * CONSECUTIVE_POLL_FAILURES, 5))


def main():
    install_ipv4_preference()
    configure()
    threading.Thread(target=run_health_server, daemon=True).start()
    if not CONFIGURATION_READY:
        while True:
            time.sleep(60)
    threading.Thread(target=run_notifications_loop, daemon=True).start()
    run_polling()


if __name__ == "__main__":
    main()
