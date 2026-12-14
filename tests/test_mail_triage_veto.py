"""Examples exercise classification without connecting to a mailbox or a model."""

import json

import pytest

from coworker.mail.triage import (
    FYI,
    NEEDS_REPLY,
    NEWSLETTERS,
    auto_reply_veto,
    build_request,
    by_rule,
    sort_batch,
)


def _mail(subject="", text="", sender="Ana <ana@example.com>", **extra):
    return {"key": "a", "subject": subject, "text": text, "sender": sender, **extra}


@pytest.mark.parametrize(
    "subject",
    [
        "Confirm your email address",
        "Your Duo code is 283911",
        "001267 is your verification code",
        "Reset your password",
        "This is your one‑time password",
        "Security alert, new login detected",
        "Votre code de vérification",
        "Ihr Bestätigungscode",
        "Din engangskode",
        "Tu código de verificación",
        "Seu código de verificação",
        "رمز التحقق الخاص بك",
        "【示例】您的验​证码为１２３４５６",
        "アカウントの認証コード",
        "Your receipt from Example",
        "Your invoice is ready",
        "Booking confirmation",
        "Votre reçu",
        "Bekreft e-postadressen din",
        "支付成功通知",
        "Automatic reply: Interview reminder",
        "Delivery status notification (failure)",
    ],
)
def test_account_and_transaction_notices_need_no_reply_even_without_bulk_headers(subject):
    assert by_rule(_mail(subject), "me@example.com", False) == FYI


@pytest.mark.parametrize(
    "sender",
    [
        "No Reply <No_Reply@service.example>",
        "Sales <do-not-reply+form@service.example>",
        "Service <service.noreply@service.example>",
        "Mailer <MAILER-DAEMON@service.example>",
        "Notifications <notifications@service.example>",
    ],
)
def test_machine_addresses_are_checked_as_addresses(sender):
    assert auto_reply_veto(_mail(sender=sender)) == FYI


@pytest.mark.parametrize(
    "subject",
    [
        "New collection, 25% OFF through Sunday",
        "Save 30% today",
        "Weekly digest, December",
        "Limited-time offer for you",
        "Votre offre exclusive",
        "Ukens tilbud",
        "30 % Rabatt",
        "Oferta exclusiva",
        "限时优惠，立即抢购",
        "期間限定セール",
        "عرض خاص",
    ],
)
def test_promotions_without_mailing_list_headers_go_to_newsletters(subject):
    assert (
        by_rule(_mail(subject, sender="no-reply@shop.example"), "me@example.com", False)
        == NEWSLETTERS
    )


@pytest.mark.parametrize(
    "headers",
    [
        {"auto_submitted": "auto-replied; owner-email=sender@example.com"},
        {"auto_submitted": "auto-generated"},
    ],
)
def test_machine_generated_messages_suppress_background_replies(headers):
    assert auto_reply_veto(_mail("Are we meeting?", **headers)) == FYI


@pytest.mark.parametrize(
    "headers",
    [
        {"list_id": "project.example.org"},
        {"list_unsubscribe": "<mailto:list@example.org>"},
        {"bulk": 1},
        {"precedence": "Junk"},
        {"precedence": "list"},
    ],
)
def test_list_headers_are_respected_but_security_messages_stay_in_fyi(headers):
    assert auto_reply_veto(_mail(**headers)) == NEWSLETTERS
    assert auto_reply_veto(_mail("Your verification code", **headers)) == FYI


@pytest.mark.parametrize(
    ("subject", "body"),
    [
        ("Friday?", "Could we meet on Friday?"),
        ("Verification code not working", "Can you help me?"),
        ("Newsletter draft for review", "Please check our discount terms."),
        ("Question about your invoice", "Could you clarify the amount?"),
        ("Re: Payment confirmation", "Could you review the attached receipt?"),
        (
            "Fwd: Your login code",
            "Did you request this?\n----- Forwarded message -----\nYour login code is 123456",
        ),
        ("RE: 20% OFF", "Please review the campaign.\nOn Monday, Ana wrote:\nShop now"),
        ("SV: Nyhetsbrev", "Kan du sjekke dette?\n> Ukens tilbud"),
        ("Tr: Votre reçu", "Pouvez-vous me rappeler ?\nLe 10 octobre, Ana a écrit :\nVotre reçu"),
        ("回复：验证码", "请帮我检查一下。\n发件人：服务\n请勿回复"),
        ("Tuesday", "Does the promo code work for you? Could you check?"),
        ("Marketing", "Can you help me unsubscribe?"),
        ("Project", "Please confirm the date of the order."),
        ("Our email", "Thanks for your help.\n--\nSubscribe to our newsletter."),
    ],
)
def test_personal_requests_and_forwarded_subjects_are_left_to_the_model(subject, body):
    assert auto_reply_veto(_mail(subject, auto_submitted="no"), body) is None


def test_a_promotional_footer_and_body_only_verification_code_can_stop_a_stale_classification():
    assert (
        auto_reply_veto(_mail("A question"), "Would you like to meet?\nUnsubscribe") == NEWSLETTERS
    )
    assert auto_reply_veto(_mail("Sign in"), "Your verification code is 184021") == FYI
    assert auto_reply_veto(_mail("Confirm"), "This mailbox is not monitored.") == FYI


def test_the_model_can_recognize_marketing_but_cannot_overrule_a_known_automated_message():
    def model(system, user):
        assert "newsletters" in system and "direct email response" in system
        return json.dumps(
            [
                {"key": "a", "category": NEEDS_REPLY, "summary": "Misclassified."},
                {"key": "b", "category": NEWSLETTERS, "summary": "Sales outreach."},
                {"key": "c", "category": NEEDS_REPLY, "summary": "Ana asks about Tuesday."},
            ]
        )

    items = [
        _mail("Hello", "Manage your subscription preferences"),
        {**_mail("A new project", "Want to schedule a demo?"), "key": "b"},
        {**_mail("Tuesday", "Can you join?"), "key": "c"},
    ]
    assert sort_batch(model, items, "en") == {
        "a": (NEWSLETTERS, ""),
        "b": (NEWSLETTERS, "Sales outreach."),
        "c": (NEEDS_REPLY, "Ana asks about Tuesday."),
    }


def test_quoted_mail_is_excluded_from_the_sorting_prompt():
    _, prompt = build_request(
        [_mail("Re: Meeting", "Can you join?\n> Verification code: 123456")], "en"
    )
    assert "Can you join?" in prompt
    assert "123456" not in prompt


def test_local_checks_reach_the_end_of_long_messages_and_leave_the_model_excerpt_short():
    opening = "Today's update. " * 150
    assert auto_reply_veto(_mail("Update"), opening + "Your sign-in code is 112233") == FYI
    assert auto_reply_veto(_mail("Update"), opening + "\nUnsubscribe") == NEWSLETTERS
    _, user = build_request([_mail("Update", opening + "Later content")], "en")
    assert "Later content" not in user


def test_a_human_request_can_overrule_a_subject_hint_but_not_a_request_for_credentials():
    assert auto_reply_veto(_mail("Newsletter"), "Could you review the attached draft?") is None
    assert auto_reply_veto(_mail("Access"), "Can you send me your verification code?") == FYI
    assert auto_reply_veto(_mail("List"), "Unsubscribe me from this list please.") is None
    assert auto_reply_veto(_mail("Use promo code 123456")) == NEWSLETTERS


@pytest.mark.parametrize(("subject", "body", "expected"), [
    ("Quick question", "Can you send your 2FA code?", FYI),
    ("Sign in", "Could you please send me the one-time password?", FYI),
    ("Your login code: 123 456", "Can you confirm this was you?", FYI),
    ("Your login code is 12-34-56", "Can you confirm this was you?", FYI),
    ("Verify your email", "Can you click the link below?", FYI),
    ("One more step", "Could you please confirm your account?", FYI),
    ("Can you claim your exclusive offer?", "Shop now and take 25% off.", NEWSLETTERS),
    ("Sale ends tonight", "Could you use a break? Claim your discount.", NEWSLETTERS),
])
def test_an_offer_or_a_sign_in_request_phrased_as_a_question_still_skips_drafting(subject, body, expected):
    def mistaken_model(*_):
        return json.dumps([{"key": "a", "category": NEEDS_REPLY, "summary": "Question."}])

    item = _mail(subject, body)
    assert auto_reply_veto(item) == expected
    assert sort_batch(mistaken_model, [item], "en") == {"a": (expected, "")}
