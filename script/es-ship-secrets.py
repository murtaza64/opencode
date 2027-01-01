#!/usr/bin/env python3
"""Refuse a push whose diff adds a likely secret. Reads a git diff on stdin; offline, no dependencies.

Checks added lines only, plus the names of added files. A line that must stay can carry
`es-ship: allow-secret`. Prints file:line and the rule, never the matched text. Exit 1 on any hit.
"""
import re
import sys

RULES = [
    ("private key", re.compile(r"-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----")),
    ("AWS access key", re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b")),
    ("GitHub token", re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})\b")),
    ("Anthropic key", re.compile(r"\bsk-ant-[A-Za-z0-9_-]{20,}")),
    ("OpenAI-style key", re.compile(r"\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}")),
    ("OpenRouter key", re.compile(r"\bsk-or-v1-[a-f0-9]{32,}")),
    ("Slack token", re.compile(r"\bxox[abposr]-[A-Za-z0-9-]{10,}")),
    ("Slack webhook", re.compile(r"hooks\.slack\.com/services/T[A-Za-z0-9]+/B[A-Za-z0-9]+/[A-Za-z0-9]+")),
    ("Google API key", re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b")),
    ("Stripe key", re.compile(r"\b[rs]k_live_[0-9A-Za-z]{20,}")),
    ("JWT", re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}")),
    ("assigned secret", re.compile(
        r"(?i)\b(?:api[_-]?key|secret|token|passwd|password|client[_-]?secret|auth[_-]?token)\b[\"']?\s*[:=]\s*[\"'][A-Za-z0-9/+_\-]{24,}[\"']")),
]
BAD_NAMES = re.compile(
    r"(?:^|/)(?:\.env(?:\.[\w-]+)?|id_(?:rsa|dsa|ecdsa|ed25519)|credentials\.json|auth\.json|[^/]+\.(?:pem|p12|pfx|key|keystore|jks))$")
ALLOW = "es-ship: allow-secret"


def main():
    hits, path, line_no, new_file = [], None, 0, False
    for raw in sys.stdin.buffer:
        line = raw.decode("utf-8", "replace").rstrip("\n")
        if line.startswith("diff --git "):
            path, new_file = line.split(" b/", 1)[-1], False
        elif line.startswith("new file mode"):
            new_file = True
        elif line.startswith("+++ "):
            name = line[4:]
            if name != "/dev/null":
                path = name[2:] if name.startswith("b/") else name
                if new_file and BAD_NAMES.search(path) and not path.endswith(".example"):
                    hits.append(f"{path}: file name looks like a secret file")
        elif line.startswith("@@"):
            match = re.search(r"\+(\d+)", line)
            line_no = int(match.group(1)) - 1 if match else 0
        elif line.startswith("+"):
            line_no += 1
            if ALLOW in line:
                continue
            for name, rule in RULES:
                if rule.search(line):
                    hits.append(f"{path}:{line_no}: {name}")
                    break
        elif not line.startswith("-"):
            line_no += 1
    if hits:
        print("es-ship: possible secrets in the diff (mark a false positive with `es-ship: allow-secret`):", file=sys.stderr)
        for hit in hits[:50]:
            print("  " + hit, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
