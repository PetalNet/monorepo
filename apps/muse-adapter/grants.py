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
from itertools import pairwise
from pathlib import Path

MAX_TTL = 86400
MAX_PROMPT = 8192
KEY_ALPHABET = "abcdefghjkmnpqrstuvwxyz"
REPLY_KEY = rf"\[k[{KEY_ALPHABET}]{{10}}\]"
HEADER = "Start your reply with {}, then give the answer.\n"
PROMPT_KEY = re.compile(re.escape(HEADER).replace(re.escape("{}"), f"({REPLY_KEY})"))
PRIVATE_PATTERNS = re.compile(
    r"@|(?:https?|ssh)://|\b(?:[a-z0-9-]+(?:\.|\[\.\]))+[a-z][a-z0-9-]*\b"
    r"|\b(?:\d{1,3}\.){3}\d{1,3}\b|::|(?:[0-9a-f]{0,4}:){2,}[0-9a-f]{1,4}\b"
    r"|(?:\d[\s().+/-]*){6}|\b(?:student|campus|school)[\s_-]*(?:id|number)\b"
    r"|\b(?:phone|mobile|telephone)\s+(?:number\b|no\.)"
    r"|\bcall\s+(?:(?:zero|one|two|three|four|five|six|seven|eight|nine|oh)[\s-]+){5}"
    r"|\b(?:mr|mrs|ms|dr|prof)\.?\s+[^\W\d_]+\b"
    r"|\b(?:my name is|named|contact)\s+[^\W\d_]+\b",
    re.IGNORECASE,
)
NAME_WORD = re.compile(r"\b[^\W\d_]+(?:[-'’][^\W\d_]+)*\b")


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def valid_prompt(text):
    return (
        isinstance(text, str)
        and bool(text.strip())
        and len(text.encode()) <= MAX_PROMPT
    )


def folded_text(text):
    decomposed = unicodedata.normalize("NFKD", text.casefold())
    return " ".join(
        "".join(
            c for c in decomposed if not unicodedata.category(c).startswith("M")
        ).split()
    )


def screen(prompt, markers):
    if not valid_prompt(prompt):
        raise ValueError("Expected one public text prompt of at most 8192 bytes")
    normalized = unicodedata.normalize("NFKC", prompt)
    folded = folded_text(normalized)
    compact = re.sub(r"[\W_]+", "", folded)
    names = [match for match in NAME_WORD.finditer(normalized) if match[0][0].isupper()]
    if (
        any(
            unicodedata.category(c).startswith("C") and c not in "\t\n\r"
            for c in normalized
        )
        or PRIVATE_PATTERNS.search(normalized)
        or any(
            a[0] != "I"
            and re.fullmatch(r"\s+(?:[A-Z]\.\s+)?", normalized[a.end() : b.start()])
            for a, b in pairwise(names)
        )
        or any(
            re.search(r"(?<![^\W_])" + re.escape(marker) + r"(?![^\W_])", folded)
            or (len(key) >= 5 and key in compact)
            for marker in markers
            for key in [re.sub(r"[\W_]+", "", marker)]
        )
    ):
        raise ValueError("Prompt contains a possible private marker; no grant recorded")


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
            markers = {
                folded_text(line)
                for line in (root / "private-markers.txt").read_text().splitlines()
                if any(c.isalnum() for c in line)
            }
            if not markers:
                raise ValueError(
                    "Configure local private markers before granting prompts"
                )
            prompt = sys.stdin.buffer.read(MAX_PROMPT + 1).decode("utf-8")
            screen(prompt, markers)
            if args.keyed:
                key = (
                    "[k"
                    + "".join(secrets.choice(KEY_ALPHABET) for _ in range(10))
                    + "]"
                )
                prompt = HEADER.format(key) + prompt
                if not valid_prompt(prompt):
                    raise ValueError("Keyed prompt exceeds 8192 bytes")
            mode = "rw"
        else:
            mode = "ro"
        with sqlite3.connect(
            f"{(root / 'turns.sqlite3').as_uri()}?mode={mode}", uri=True
        ) as db:
            if args.command == "grant":
                db.execute(
                    "INSERT INTO public_audit(event,prompt,expires) VALUES ('granted',?,unixepoch()+?)",
                    (prompt, args.ttl),
                )
            else:
                db.row_factory = sqlite3.Row
                for row in db.execute("SELECT * FROM public_audit ORDER BY seq"):
                    print(json.dumps(dict(row)))
    except (OSError, KeyError, UnicodeError, sqlite3.Error, json.JSONDecodeError):
        parser.exit(1, "Grant state, private markers, or UTF-8 input unavailable\n")
    except ValueError as exc:
        parser.exit(1, f"{exc}\n")
    if args.command == "grant":
        if args.keyed:
            sys.stdout.buffer.write(prompt.encode())
        else:
            print("Exact public prompt granted")


if __name__ == "__main__":
    main()
