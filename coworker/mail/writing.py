"""Private, per-mailbox writing preferences. Sample text never enters the model prompt."""

from __future__ import annotations

import re
from collections import Counter
from statistics import median
from typing import Any

AUDIENCES = ("default", "colleagues", "students", "clients")
FIELDS = ("tone", "length", "greeting", "signoff")
# Only known phrases and aggregate measurements leave the sample. In particular
# names, dates, email addresses, URLs and arbitrary instructions cannot carry over.
_GREETINGS = (
    "Dear", "Good morning", "Good afternoon", "Good evening", "Hello", "Hi", "Hey",
    "Bonjour", "Bonsoir", "Chère", "Cher", "Salut", "Hei", "Kjære", "Hallo",
    "您好", "你好", "大家好", "Hola", "Buenos días", "Estimado", "Estimada",
)
_SIGNOFFS = (
    "With best wishes", "All the best", "Best wishes", "Best regards", "Kind regards",
    "Warm regards", "Regards", "Best", "Many thanks", "Thank you", "Thanks", "Cheers",
    "Yours sincerely", "Sincerely", "Warmly", "Bien cordialement", "Cordialement",
    "Bien à vous", "Merci", "À bientôt", "Med vennlig hilsen", "Hilsen", "Mvh",
    "谢谢", "祝好", "此致", "Saludos", "Un saludo", "Gracias",
)
_HISTORY = re.compile(
    r"^(?:>|On .{1,400} wrote:|Le .{1,400} a écrit\s*:|(?:From|De|Fra|发件人)\s*[:：]|"
    r"-{2,}\s*(?:Original Message|Forwarded message)|--\s*$|Sent from my )", re.I | re.M,
)


def clean_settings(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict) or type(raw.get("learn", False)) is not bool:
        raise ValueError
    profile = {"learn": raw.get("learn", False)}
    for field in FIELDS:
        value = raw.get(field, "")
        if not isinstance(value, str) or len(value) > 160:
            raise ValueError
        profile[field] = " ".join(value.split())
    return profile


def _phrase(line: str, phrases: tuple[str, ...]) -> str:
    for phrase in phrases:
        if re.match(re.escape(phrase) + r"(?:$|[\s,，!！:：.])", line, re.I):
            return phrase
    return ""


def traits(text: str) -> dict[str, Any]:
    """Summarise the author's part only, skipping quoted messages and signatures."""
    body = _HISTORY.split(text.strip(), maxsplit=1)[0].strip()
    lines = [line.strip() for line in body.splitlines() if line.strip()]
    if not lines:
        return {}
    first = _phrase(lines[0], _GREETINGS)
    last = next((match for line in reversed(lines[-5:]) if (match := _phrase(line, _SIGNOFFS))), "")
    return {
        "greeting": first,
        "signoff": last,
        "words": len(re.findall(r"[\u3400-\u9fff]|[^\W\u3400-\u9fff]+", body)),
        "tone": "Formal" if first in ("Dear", "Chère", "Cher", "Kjære", "您好", "Estimado", "Estimada")
        else "Warm" if first in ("Hey", "Hi", "Salut", "Hola", "Hei") or re.search(r"[!！]", body)
        else "Direct",
    }


def suggest(samples: list[dict[str, Any]]) -> dict[str, str]:
    def common(field: str) -> str:
        # Prefer the newest example when counts tie.
        return Counter(s[field] for s in samples).most_common(1)[0][0]

    words = median(s["words"] for s in samples)
    return {
        "length": "Brief" if words <= 60 else "A few paragraphs" if words <= 180 else "Detailed",
        **{field: common(field) for field in ("tone", "greeting", "signoff")},
    }


def prompt(profiles: dict, audience: str) -> dict[str, str]:
    """Explicit preferences take precedence, with a fallback to the mailbox default."""
    result = {}
    for key in dict.fromkeys(("default", audience)):
        profile = profiles.get(key) or {}
        learned = profile.get("samples", [])
        if profile.get("learn") and learned:
            result.update({k: v for k, v in suggest(learned).items() if v})
        result.update({k: profile[k] for k in FIELDS if profile.get(k)})
    if audience != "default":
        result["audience"] = audience
    return result
