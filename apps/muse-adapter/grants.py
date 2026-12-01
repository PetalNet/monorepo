import argparse
import hashlib
import json
import os
import re
import secrets
import sqlite3
import sys
import time
import unicodedata
from pathlib import Path

MAX_TTL = 86400
MAX_PROMPT = 8192
KEY_ALPHABET = "abcdefghjkmnpqrstuvwxyz"
REPLY_KEY = rf"\[k[{KEY_ALPHABET}]{{10}}\]"
HEADER = "Start your reply with {}, then give the answer.\n"
PROMPT_KEY = re.compile(re.escape(HEADER).replace(re.escape("{}"), f"({REPLY_KEY})"))
CREDENTIAL = r"(?:password|passwd|pwd|passphrase|(?:api|private|secret|access)[ _-]*key|(?:[\w]+[ _-])?token|client[ _-]*secret)"
CREDENTIAL_PATTERNS = re.compile(
    rf"(?<![a-z\d]){CREDENTIAL}[\"']?\s*(?:[:=]|\bis\b)\s*\S"
    rf"|--{CREDENTIAL}\s+\S|\b(?:bearer|authorization:\s*basic)\s+[\w./+~=-]{{8,}}"
    r"|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b[a-z][a-z\d+.-]*://[^\s/@:]+:[^\s/@]+@"
    r"|\b(?:gh[pousr]_|github_pat_|xox[baprs]-|sk-(?:proj-|ant-)?)[\w-]{12,}"
    r"|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bAIza[\w-]{35}\b|\beyJ[\w-]+\.[\w-]+\.[\w-]+",
    re.IGNORECASE,
)
SOCIAL_SECURITY_NUMBER = re.compile(
    r"(?<!\d)(?:\d{9}|\d{3}[-‐‑‒–— ]\d{2}[-‐‑‒–— ]\d{4})(?!\d)|\b(?:ssn|social security number)\b"
)
PRIVATE_DATA = {
    "government_id": r"\b(?:passport|driver[’'s ]+licen[cs]e|(?:state|national|government|taxpayer|voter|military)[ -]+id|alien registration|tax (?:id|identification number))\b",
    "financial": r"\b(?:credit card number|debit card number|(?:bank|routing|account|card)\s+(?:no\.?|number)|iban|swift code|cvv|cvc)\b|(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)",
    "health": r"\b(?:health (?:information|records?|history)|medical (?:records?|history|diagnosis|condition)|patient (?:records?|id|name)|diagnosed with|my (?:diagnosis|prescriptions?|medications?|symptoms?|blood (?:test|type))|prescribed me|(?:i|he|she|they) (?:has|have|had) (?:diabetes|asthma|cancer|depression|anxiety|hiv|adhd|epilepsy|covid))\b",
    "contact": (
        r"\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b|\b(?:(?:home|street|residential|mailing) address|(?:phone|mobile|telephone|cell)(?: number| no\.)|lives? at)\b"
        r"|(?<!\d)(?:\+?1[ .-]?)?\(?\d{3}\)?[ .-]?\d{3}[ .-]?\d{4}(?!\d)|(?<!\w)\+(?:\d[ ().-]?){7,14}\d(?!\d)"
        r"|(?<!\d)\d{3}[-.]\d{4}(?!\d)"
        r"|\b\d{1,6}\s+(?:[\w.'-]+\s+){1,6}(?:street|st|avenue|ave|road|rd|drive|dr|lane|ln|court|ct|boulevard|blvd|way|circle|cir|trail|trl|place|pl)\b"
        r"|\bcall\s+(?:(?:zero|one|two|three|four|five|six|seven|eight|nine|oh)[\s-]+){5}"
    ),
    "school_record": (
        r"\b(?:student|school|campus)[ _-]+(?:id|number|record)|\b(?:gpa|grade point average|report card|(?:academic|unofficial|official) transcript|my grades?|(?:earned|got|received) (?:a |an )?[a-f][+-]? in)\b"
        r"|\bgrades?\s*(?:[:=]|is\b|was\b)\s*(?:[a-f][+-]?\b|\d)"
    ),
    "private_message": r"\b(?:private (?:messages?|chats?|dms?|emails?|conversations?)|chat (?:logs?|transcripts?)|direct messages?|forwarded (?:from|message)|(?:whatsapp|text|discord) (?:conversation|thread|chat logs?))\b",
}
PERSONAL_DETAIL = re.compile(
    r"\b(?:ask|tell|email|text|contact|named|dr\.?|mr\.?|mrs\.?|ms\.?|prof\.?)\s+"
    r"[^\W\d_]+(?:(?:\s+|[-'’])[^\W\d_]+){0,4}(?=\s*(?:['’]s\s|at\s|,\s))"
    r"|\b[\w'-]+(?:\s+[\w'-]+){0,2}['’]s\s+(?:age|birth(?:day| date)|family|salary|relationship|messages?)\b"
    r"|\b(?:my|our) (?:friend|partner|classmate|coworker|neighbou?r|brother|sister) [^\W\d_]+(?:\s+[^\W\d_]+){0,3}\s+(?:is|has|was|said|wrote|told|sent|named)\b"
    r"|\b(?:date of birth|personal details|private information)\b",
)


class PromptError(ValueError):
    def __init__(self, message, reason="invalid_prompt"):
        super().__init__(message)
        self.reason = reason


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def valid_prompt(text):
    try:
        return (
            isinstance(text, str)
            and bool(text.strip())
            and len(text.encode()) <= MAX_PROMPT
        )
    except UnicodeEncodeError:
        return False


def folded_text(text):
    decomposed = unicodedata.normalize("NFKD", text.casefold())
    return " ".join(
        "".join(
            c for c in decomposed if not unicodedata.category(c).startswith("M")
        ).split()
    )


def screen(prompt, state_dir):
    if not valid_prompt(prompt):
        raise PromptError("Expected one text prompt of at most 8192 bytes")
    try:
        restricted = {
            re.sub(r"[\W_]+", "", folded_text(line))
            for line in (state_dir / "restricted-markers.txt").read_text().splitlines()
        } - {""}
        allowed_file = state_dir / "allowed-names.txt"
        allowed_names = (
            {folded_text(line) for line in allowed_file.read_text().splitlines()} - {""}
            if allowed_file.exists()
            else set()
        )
    except (OSError, UnicodeError):
        raise PromptError("Privacy policy unavailable", "policy_unavailable") from None
    if not restricted:
        raise PromptError("Restricted marker list is empty", "policy_unavailable")
    normalized = unicodedata.normalize("NFKC", prompt)
    folded = folded_text(normalized)
    compact = re.sub(r"[\W_]+", "", folded)
    if SOCIAL_SECURITY_NUMBER.search(folded):
        raise PromptError("Prompt contains a possible Social Security number", "ssn")
    if any(
        unicodedata.category(c).startswith("C") and c not in "\t\n\r"
        for c in normalized
    ):
        raise PromptError(
            "Prompt contains a disallowed control character", "control_character"
        )
    if CREDENTIAL_PATTERNS.search(folded):
        raise PromptError("Prompt contains a possible credential", "credential")
    if any(marker in compact for marker in restricted):
        raise PromptError("Prompt contains a restricted marker", "restricted_material")
    for reason, pattern in PRIVATE_DATA.items():
        if re.search(pattern, folded):
            raise PromptError(
                f"Prompt may contain private {reason.replace('_', ' ')} material",
                reason,
            )
    for name in sorted(allowed_names, key=len, reverse=True):
        folded = re.sub(r"(?<!\w)" + re.escape(name) + r"(?!\w)(?:['’]s)?", " ", folded)
    if PERSONAL_DETAIL.search(folded):
        raise PromptError(
            "Prompt may contain someone else's personal details", "other_person"
        )


def screen_and_audit(db, prompt, state_dir, request_id=None):
    try:
        screen(prompt, state_dir)
    except PromptError as refusal:
        with db:
            db.execute(
                "INSERT INTO public_audit(event,prompt,request_id) VALUES (?,'',?)",
                (f"refused:{refusal.reason}", request_id),
            )
        raise


def keyed_prompt(prompt):
    key = "[k" + "".join(secrets.choice(KEY_ALPHABET) for _ in range(10)) + "]"
    text = HEADER.format(key) + prompt
    if not valid_prompt(text):
        raise PromptError("Keyed prompt exceeds 8192 bytes")
    return text


def record_grant(db, prompt, ttl=600):
    return db.execute(
        "INSERT INTO public_audit(event,prompt,expires) VALUES ('granted',?,unixepoch()+?)",
        (prompt, ttl),
    ).lastrowid


def current(db, path, text):
    """Return the audit sequence of the current grant, or 0 for an operator grant."""
    now = time.time()
    row = db.execute(
        "SELECT seq FROM public_audit WHERE event='granted' AND prompt=? AND expires>? ORDER BY seq DESC LIMIT 1",
        (text, now),
    ).fetchone()
    if row:
        return row[0]
    try:
        grants = json.loads(path.read_text())
    except (OSError, ValueError):
        return None
    if not isinstance(grants, dict) or any(
        type(expiry) is not int or expiry > now + MAX_TTL for expiry in grants.values()
    ):
        return None
    return 0 if grants.get(digest(text), 0) > now else None


def main():
    parser = argparse.ArgumentParser(description="Maintain local public prompt grants")
    parser.add_argument("config", type=Path)
    commands = parser.add_subparsers(dest="command", required=True)
    grant = commands.add_parser("grant", help="Read the exact prompt from stdin")
    grant.add_argument("--ttl", type=int, default=600, help="Lifetime in seconds")
    grant.add_argument(
        "--keyed",
        action="store_true",
        help="Add a random reply key and print the exact granted text",
    )
    commands.add_parser(
        "audit", help="Print grant and reply status events as JSON Lines"
    )
    args = parser.parse_args()
    os.umask(0o077)
    try:
        root = Path(json.loads(args.config.read_text())["state_dir"]).absolute()
        if not root.is_dir() or root.stat().st_mode & 0o077:
            raise ValueError("A private state directory is required")
        if args.command == "grant":
            if not 1 <= args.ttl <= MAX_TTL:
                raise ValueError("Grant lifetime must be between 1 and 86400 seconds")
            prompt = sys.stdin.buffer.read(MAX_PROMPT + 1).decode("utf-8")
            mode = "rw"
        else:
            mode = "ro"
        with sqlite3.connect(
            f"{(root / 'turns.sqlite3').as_uri()}?mode={mode}", uri=True
        ) as db:
            if args.command == "grant":
                screen_and_audit(db, prompt, root)
                if args.keyed:
                    prompt = keyed_prompt(prompt)
                record_grant(db, prompt, args.ttl)
            else:
                db.row_factory = sqlite3.Row
                for row in db.execute("SELECT * FROM public_audit ORDER BY seq"):
                    print(json.dumps(dict(row)))
    except (OSError, KeyError, UnicodeError, sqlite3.Error, json.JSONDecodeError):
        parser.exit(1, "Grant state or UTF-8 input unavailable\n")
    except ValueError as exc:
        parser.exit(1, f"{exc}\n")
    if args.command == "grant":
        if args.keyed:
            sys.stdout.buffer.write(prompt.encode())
        else:
            print("Exact public prompt granted")


if __name__ == "__main__":
    main()
