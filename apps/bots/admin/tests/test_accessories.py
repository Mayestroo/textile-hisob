"""Tests for Admin Bot Accessories command and role-based access messaging."""

from unittest.mock import patch
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

import admin_bot  # pyrefly: ignore[missing-import]


def test_format_accessories_summary_message():
    report = {
        "companyId": "comp_novda",
        "companyName": "Novda Textile",
        "date": "2026-12-18",
        "summary": {"activeItems": 4, "lowStockCount": 1},
        "todayMovements": [
            {"name": "Tugma 18mm", "color": "Qora", "unit": "dona", "inQty": 500, "outQty": 120, "currentQty": 380}
        ],
        "lowStockItems": [
            {"name": "Etiketka S", "color": None, "unit": "dona", "currentQty": 40, "minQty": 100}
        ],
    }

    msg = admin_bot.format_accessories_summary_message(report)
    assert "Aksesuarlar hisoboti" in msg
    assert "18.12.2026" in msg
    assert "Novda Textile" in msg
    assert "Tugma 18mm (Qora): +500 / -120 dona (qoldiq: <b>380</b>)" in msg
    assert "Kam qolgan aksesuarlar" in msg
    assert "Etiketka S: <b>40</b> dona (min: 100)" in msg


def test_accessories_only_role_commands():
    access = {"companyIds": ["comp_novda"], "role": "ACCESSORIES_ONLY"}

    start_reply = admin_bot.handle_admin_command("555666", "/start", access=access)
    assert "Aksesuarlar bo'limi" in start_reply
    assert "/aksesuar" in start_reply

    blocked_hisobot = admin_bot.handle_admin_command("555666", "/hisobot", access=access)
    assert "umumiy administratorlar uchun" in blocked_hisobot
    assert "/aksesuar" in blocked_hisobot

    with patch("admin_bot.api_request") as mock_api:
        mock_api.return_value = {
            "companyId": "comp_novda",
            "companyName": "Novda Textile",
            "date": "2026-12-18",
            "summary": {"activeItems": 2, "lowStockCount": 0},
            "todayMovements": [],
            "lowStockItems": [],
        }
        acc_reply = admin_bot.handle_admin_command("555666", "/aksesuar 18.12.2026", access=access)
        assert "Aksesuarlar hisoboti" in acc_reply
        assert "18.12.2026" in acc_reply
        mock_api.assert_called_once_with(
            "GET",
            "/internal/admin/accessories-summary?date=2026-12-18&companyId=comp_novda",
        )
