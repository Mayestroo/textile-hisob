"""Offline update/transport regressions; never configure the bot or open a socket."""
import copy
import importlib.util
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch


SPEC = importlib.util.spec_from_file_location("worker_privacy_test", Path(__file__).resolve().parent.parent / "src" / "worker_bot.py")
bot = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(bot)
USER = {"id": 123456789, "username": "fixture"}
BINDING = {"telegram_id": "123456789", "company_id": "company-a", "worker_id": 27,
           "worker_name": "Fixture <Worker>", "username": "fixture"}
PROFILE = {"worker_name": "Fixture <Worker>", "worker_id": 27, "period_name": "Fixture period",
           "gross": 12345, "avans": 100, "jarima": 50, "net": 12195, "pieces": 3,
           "models_breakdown": {"model": {"name": "Fixture model", "earnings": 12345,
               "operations": [{"name": "Sew", "qty": 3, "rate": 4115, "amount": 12345}]}}}


def update(text, chat_type="private", chat_id=123456789, user=None):
    return {"message": {"chat": {"id": chat_id, "type": chat_type}, "from": USER if user is None else user,
                        "text": text, "message_id": 8}}


class WorkerPrivacyTests(unittest.TestCase):
    def setUp(self):
        bot.USER_STATES.clear()
        self.addCleanup(bot.USER_STATES.clear)
        # Catch accidental use of either HTTP transport, even in failure paths.
        self.net = patch.object(bot.urllib.request, "urlopen", side_effect=AssertionError("Network forbidden")).start()
        self.addCleanup(patch.stopall)
        patch.object(bot, "WORKER_WEBAPP_URL", "https://example.invalid/worker-app").start()
        patch.object(bot, "WORKER_AUTH_HMAC_SECRET", "fixture-only-hmac").start()
        patch.object(bot, "DEFAULT_COMPANY_ID", "company-a").start()
        self.telegram = patch.object(bot, "telegram_api", return_value={"ok": True}).start()
        self.binding = BINDING
        self.profile = copy.deepcopy(PROFILE)
        self.api = patch.object(bot, "api_request", side_effect=self.api_response).start()

    def api_response(self, method, route, payload=None, query=None):
        if route.startswith("/api/worker/bindings/by-telegram/"):
            return {"success": True, "binding": self.binding}
        if route == "/api/worker/profile":
            return {"success": True, "profile": self.profile}
        if route == "/api/worker/tickets":
            return {"success": True, "tickets": [{"model_id": "Fixture model", "patta_number": 2,
                "party_number": 4, "size": "M", "qty": 3, "my_operations": "Sew"}]}
        if method == "POST" and route == "/api/worker/bindings":
            return {"success": True, "binding": BINDING}
        if method == "POST" and route == "/api/worker/onboarding-contact":
            return {"success": True}
        raise AssertionError(f"Unexpected API call: {method} {route}")

    def test_nonprivate_updates_neither_read_data_nor_change_registration_state(self):
        states = [{}, {"step": "BOUND", "binding": BINDING},
                  {"step": "WAITING_COMPANY_ID"},
                  {"step": "WAITING_WORKER_ID", "company_id": "company-a"},
                  {"step": "WAITING_PIN", "company_id": "company-a", "worker_id": 27}]
        commands = ["/start", "/hisob", "/refresh", "/operatsiyalar", "/pattalar", "/help", "27", "1234"]
        for chat_type in ("group", "supergroup", "channel", None):
            for state in states:
                for command in commands:
                    with self.subTest(chat_type=chat_type, state=state.get("step"), command=command):
                        self.api.reset_mock()
                        self.telegram.reset_mock()
                        self.binding = BINDING if state.get("step") == "BOUND" else None
                        bot.USER_STATES.clear()
                        if state:
                            bot.USER_STATES[str(USER["id"])] = copy.deepcopy(state)
                        before = copy.deepcopy(bot.USER_STATES)
                        bot.process_update(update(command, chat_type, -100123))
                        self.assertEqual(bot.USER_STATES, before)
                        self.api.assert_not_called()
                        self.telegram.assert_not_called()

    def test_group_cannot_receive_bound_workers_finances_or_webapp_credentials(self):
        bot.USER_STATES[str(USER["id"])] = {"step": "BOUND", "binding": BINDING}
        bot.process_update(update("/hisob", "group", -100123))
        messages = [call.args[1] for call in self.telegram.call_args_list]
        self.assertEqual(messages, [], "A group must receive neither the financial profile nor its signed WebApp keyboard")
        self.api.assert_not_called()

    def test_removed_binding_cannot_reuse_cached_worker_name_or_signed_keyboard(self):
        bot.USER_STATES[str(USER["id"])] = {"step": "BOUND", "binding": BINDING}
        self.binding = None
        bot.process_update(update("/help"))
        messages = [call.args[1] for call in self.telegram.call_args_list]
        self.assertFalse(any("Fixture &lt;Worker&gt;" in message["text"] for message in messages))
        self.assertFalse(any("authToken" in json.dumps(message) for message in messages))
        self.assertEqual(bot.USER_STATES[str(USER["id"])]["step"], "WAITING_CONTACT")

    def test_private_identity_must_match_destination(self):
        for user in ({}, {"id": 999}, {"id": USER["id"], "is_bot": True}):
            with self.subTest(user=user):
                self.api.reset_mock()
                self.telegram.reset_mock()
                bot.process_update(update("/hisob", user=user))
                self.api.assert_not_called()
                self.telegram.assert_not_called()
        self.api.reset_mock()
        bot.process_update({"callback_query": {"from": USER, "data": "/hisob"}})
        self.api.assert_not_called()

    def test_private_type_is_required_even_if_chat_and_sender_ids_match(self):
        for chat_type in ("group", "supergroup", "channel", None):
            with self.subTest(chat_type=chat_type):
                bot.process_update(update("/hisob", chat_type))
                self.api.assert_not_called()
                self.telegram.assert_not_called()

    def test_private_bound_commands_render_profile_operations_tickets_and_signed_keyboard(self):
        for command, expected in (("/start", "hisob"), ("/hisob", "12 195"),
                                  ("/refresh", "hisob"), ("/operatsiyalar", "Sew"),
                                  ("/pattalar", "Patta #2"), ("/help", "hisob")):
            with self.subTest(command=command):
                self.telegram.reset_mock()
                bot.process_update(update(command))
                messages = [call.args[1] for call in self.telegram.call_args_list]
                self.assertTrue(any(expected in message["text"] for message in messages))
                for message in messages:
                    self.assertEqual(message["chat_id"], USER["id"])
                    url = message["reply_markup"]["keyboard"][0][0]["web_app"]["url"]
                    self.assertIn("authToken=", url)
                    self.assertIn("telegramId=123456789", url)
        self.assertEqual(bot.USER_STATES[str(USER["id"])]["step"], "BOUND")

    def test_incomplete_unknown_vs_known_zero_and_legacy_profile_render_offline(self):
        for rate, status, expected in ((None, 'INCOMPLETE', 'Hisob to‘liq emas'),
                                       (0, 'COMPLETE', '0 so\'m'),
                                       (5, 'COMPLETE', '5 so\'m')):
            with self.subTest(rate=rate, status=status):
                profile = copy.deepcopy(PROFILE)
                profile.update(accountingStatus=status, unknownEntryCount=int(rate is None))
                profile['models_breakdown']['model']['operations'][0].update(rate=rate, amount=None if rate is None else rate)
                with patch.object(bot, 'get_worker_profile_and_stats', return_value=profile):
                    self.telegram.reset_mock()
                    bot.send_profile(USER['id'], str(USER['id']), BINDING)
                    bot.send_operations(USER['id'], str(USER['id']), BINDING)
                texts = [call.args[1]['text'] for call in self.telegram.call_args_list]
                self.assertIn(expected, texts[1] if rate is not None else '\n'.join(texts))
                self.assertEqual('Hisob to‘liq emas' in '\n'.join(texts), rate is None)
                if rate is None:
                    self.assertIn('narx noma’lum', texts[1])
                    self.assertNotIn('0 so\'m =', texts[1])
        with patch.object(bot, 'get_worker_profile_and_stats', return_value=PROFILE):
            self.telegram.reset_mock()
            bot.send_profile(USER['id'], str(USER['id']), BINDING)
        self.assertIn('Hisob to‘liq emas', self.telegram.call_args.args[1]['text'])

    def test_finances_are_fetched_again_for_the_bound_worker_on_each_command(self):
        bot.process_update(update('/hisob'))
        self.assertIn('12 195', self.telegram.call_args.args[1]['text'])
        self.profile['net'] = 9876
        bot.process_update(update('/hisob'))
        self.assertIn('9 876', self.telegram.call_args.args[1]['text'])
        self.api.assert_any_call('GET', '/api/worker/profile', query={
            'companyId': 'company-a', 'workerId': 27, 'telegramId': '123456789'})

    def test_missing_or_invalid_amounts_are_not_presented_as_real_zero(self):
        self.assertEqual(bot.format_money(None), 'Noma’lum')
        self.assertEqual(bot.format_money('invalid'), 'Noma’lum')
        self.assertEqual(bot.format_money(0), "0 so'm")

    def test_missing_company_configuration_never_substitutes_a_hardcoded_tenant(self):
        self.binding = None
        with patch.object(bot, "DEFAULT_COMPANY_ID", ""):
            bot.process_update(update('/start'))
        self.assertNotIn(str(USER['id']), bot.USER_STATES)
        self.assertIn('WORKER_COMPANY_NOT_CONFIGURED', self.telegram.call_args.args[1]['text'])

    def test_start_requests_contact_before_opening_onboarding_webapp(self):
        with patch.object(bot, "get_worker_binding", return_value=None), patch.object(bot, "DEFAULT_COMPANY_ID", "company-a"):
            bot.process_update(update("/start"))
            self.assertEqual(bot.USER_STATES[str(USER["id"])]["step"], "WAITING_CONTACT")
            self.assertTrue(self.telegram.call_args.args[1]["reply_markup"]["keyboard"][0][0]["request_contact"])
            bot.process_update({"message": {"chat": {"id": USER["id"], "type": "private"}, "from": USER,
                                "contact": {"user_id": USER["id"], "phone_number": "+998901234567",
                                            "first_name": "Fixture", "last_name": "Worker"}}})
        self.assertEqual(bot.USER_STATES[str(USER["id"])]["step"], "WAITING_WEBAPP")
        self.api.assert_any_call("POST", "/api/worker/onboarding-contact", {
            "telegramId": str(USER["id"]), "companyId": "company-a", "phoneNumber": "+998901234567",
            "contactName": "Fixture Worker"})
        webapp_button = self.telegram.call_args.args[1]["reply_markup"]["inline_keyboard"][0][0]
        self.assertIn("onboarding=1", webapp_button["web_app"]["url"])
        self.assertIn("authToken=", webapp_button["web_app"]["url"])


class WorkerPollingResilienceTests(unittest.TestCase):
    def test_single_update_failure_does_not_abort_batch_or_drop_health(self):
        bot.TELEGRAM_CONNECTED = False
        bot.CONSECUTIVE_POLL_FAILURES = 0
        processed = []

        class StopLoop(BaseException):
            pass

        def fake_telegram_api(method, payload):
            if method == "getMe":
                return {"ok": True}
            if method == "getUpdates":
                if payload["offset"] == 0:
                    return {"ok": True, "result": [{"update_id": 10}, {"update_id": 11}]}
                raise StopLoop()
            raise AssertionError(method)

        def fake_process_update(upd):
            processed.append(upd["update_id"])
            if upd["update_id"] == 10:
                raise RuntimeError("TELEGRAM_API_REJECTED")

        with patch.object(bot, "telegram_api", side_effect=fake_telegram_api), \
             patch.object(bot, "process_update", side_effect=fake_process_update):
            with self.assertRaises(StopLoop):
                bot.run_polling()

        self.assertEqual(processed, [10, 11])
        self.assertTrue(bot.TELEGRAM_CONNECTED)
        self.assertEqual(bot.CONSECUTIVE_POLL_FAILURES, 0)

    def test_safe_error_summary_redacts_bot_token(self):
        with patch.object(bot, "BOT_TOKEN", "999999:SECRET_TOKEN_ABC"):
            msg = bot.safe_error_summary("GET https://api.telegram.org/bot999999:SECRET_TOKEN_ABC/getUpdates failed")
        self.assertNotIn("SECRET_TOKEN_ABC", msg)
        self.assertIn("<redacted>", msg)

    def test_dispatch_pending_notifications_formats_and_acks(self):
        pending = [
            {
                "notificationId": "11111111-1111-4111-8111-111111111111",
                "companyId": "company-a",
                "workerId": 27,
                "telegramId": "123456789",
                "eventType": "TICKET_SUBMITTED",
                "payload": {
                    "modelName": "Polo Classic",
                    "pattaNumber": 12,
                    "partyNumber": "44",
                    "size": "L",
                    "color": "Qora",
                    "qty": 15,
                    "knownAmount": 30000,
                    "hasUnknownRate": False,
                    "operations": [{"opName": "Rashma", "qty": 15, "rate": 2000, "amount": 30000}],
                },
            },
            {
                "notificationId": "22222222-2222-4222-8222-222222222222",
                "companyId": "company-a",
                "workerId": 27,
                "telegramId": "123456789",
                "eventType": "ADJUSTMENT_POSTED",
                "payload": {"type": "AVANS", "amount": 100000},
            },
            {
                "notificationId": "33333333-3333-4333-8333-333333333333",
                "companyId": "company-a",
                "workerId": 27,
                "telegramId": "123456789",
                "eventType": "PAYOUT_PAID",
                "payload": {"periodName": "2026 — Dekabr", "amount": 1250000},
            },
        ]
        calls = []

        def fake_api(method, route, payload=None, query=None):
            calls.append((method, route, payload))
            if route == "/api/worker/notifications/pending":
                return {"success": True, "notifications": pending}
            if route == "/api/worker/notifications/ack":
                return {"success": True, "deliveredCount": 3, "failedCount": 0}
            raise AssertionError(f"Unexpected {method} {route}")

        with patch.object(bot, "WORKER_WEBAPP_URL", "https://example.invalid/worker-app"), \
             patch.object(bot, "WORKER_AUTH_HMAC_SECRET", "fixture-only-hmac"), \
             patch.object(bot, "api_request", side_effect=fake_api), \
             patch.object(bot, "send_message") as send_msg:
            result = bot.dispatch_pending_notifications()

        self.assertEqual(result, {"delivered": 3, "failed": 0})
        self.assertEqual(send_msg.call_count, 3)
        self.assertIn("Polo Classic", send_msg.call_args_list[0].args[1])
        self.assertIn("30 000", send_msg.call_args_list[0].args[1])
        self.assertIn("Avans", send_msg.call_args_list[1].args[1])
        self.assertIn("Oylik to‘landi", send_msg.call_args_list[2].args[1])
        ack_call = next(c for c in calls if c[1] == "/api/worker/notifications/ack")
        self.assertEqual(len(ack_call[2]["deliveredIds"]), 3)
        self.assertEqual(ack_call[2]["failed"], [])


def consume_binding_contract():
    """Consume actual Fastify POST responses supplied by the JS regression test."""
    responses = json.load(sys.stdin)
    for response in responses:
        bot.USER_STATES.clear()
        with patch.object(bot.urllib.request, "urlopen", side_effect=AssertionError("Network forbidden")), \
             patch.object(bot, "WORKER_WEBAPP_URL", ""), \
             patch.object(bot, "api_request", side_effect=[response, {"success": True, "profile": PROFILE}]), \
             patch.object(bot, "telegram_api", return_value={"ok": True}) as telegram:
            bot.finish_registration(USER["id"], USER, str(USER["id"]), {"company_id": "company-a", "worker_id": 27})
            assert bot.USER_STATES[str(USER["id"])]["step"] == "BOUND"
            assert len(telegram.call_args_list) == 2
            assert "Fixture &lt;Worker&gt;" in telegram.call_args_list[0].args[1]["text"]
            assert "12 195" in telegram.call_args_list[1].args[1]["text"]
    print("fresh and retry DTOs consumed by finish_registration")


if __name__ == "__main__":
    if sys.argv[1:] == ["--binding-contract"]:
        consume_binding_contract()
    else:
        unittest.main()
