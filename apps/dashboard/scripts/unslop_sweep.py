"""Mechanical unslop sweep for the dashboard.

Exact-string replacements only. Reports a count per rule so nothing is
silently missed. Semantic rewrites (layout, copy, structure) stay manual.
"""
from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1] / "src"

# Order matters where one rule could feed another.
RULES: list[tuple[str, str]] = [
    # --- stale design tokens renamed in theme.css ---
    ("var(--bg-elevated)", "var(--bg-raised)"),
    ("var(--emerald)", "var(--ok)"),
    ("var(--amber)", "var(--warn)"),
    ("var(--rose)", "var(--err)"),
    ("var(--ease-out)", "var(--ease)"),
    ("var(--ease-spring)", "var(--ease)"),
    # --- hardcoded palette -> tokens (dark-surface slate family) ---
    ('"#6366F1"', '"var(--chart-1)"'),
    ("'#6366F1'", "'var(--chart-1)'"),
    ('"#6366f1"', '"var(--chart-1)"'),
    ('"#10B981"', '"var(--chart-2)"'),
    ("'#10B981'", "'var(--chart-2)'"),
    ('"#10b981"', '"var(--chart-2)"'),
    ('"#22d3ee"', '"var(--accent)"'),
    ("'#22d3ee'", "'var(--accent)'"),
    ('"#0891b2"', '"var(--accent)"'),
    ("'#0891b2'", "'var(--accent)'"),
    ('"#34d399"', '"var(--ok)"'),
    ("'#34d399'", "'var(--ok)'"),
    ('"#f87171"', '"var(--err)"'),
    ("'#f87171'", "'var(--err)'"),
    ('"#fbbf24"', '"var(--warn)"'),
    ("'#fbbf24'", "'var(--warn)'"),
    ('"#94a3b8"', '"var(--text-muted)"'),
    ("'#94a3b8'", "'var(--text-muted)'"),
    ('"#64748b"', '"var(--text-muted)"'),
    ("'#64748b'", "'var(--text-muted)'"),
    ('"#cbd5e1"', '"var(--text-secondary)"'),
    ("'#cbd5e1'", "'var(--text-secondary)'"),
    ('"#e2e8f0"', '"var(--text-primary)"'),
    ("'#e2e8f0'", "'var(--text-primary)'"),
    ('"#f8fafc"', '"var(--text-primary)"'),
    ("'#f8fafc'", "'var(--text-primary)'"),
    # --- type: hierarchy from size and colour, not weight ---
    ("fontWeight: 700", "fontWeight: 500"),
    ("fontWeight: 800", "fontWeight: 500"),
    ("fontWeight: 900", "fontWeight: 500"),
    ("fontWeight: 600", "fontWeight: 500"),
    ('letterSpacing: "-0.02em"', "letterSpacing: 0"),
    ('letterSpacing: "-0.01em"', "letterSpacing: 0"),
    ('letterSpacing: "0.03em"', "letterSpacing: 0"),
    ('letterSpacing: "0.04em"', "letterSpacing: 0"),
    ('letterSpacing: "0.06em"', "letterSpacing: 0"),
    ('letterSpacing: "0.05em"', "letterSpacing: 0"),
    # --- motion: no spring, no hover lift, no sparkline draw ---
    ("className=\"pulse-dot\"", "className=\"lamp lamp-ok\""),
    ("className={`pulse-dot`}", "className=\"lamp lamp-ok\""),
    # --- radius: pills reserved for toggles and dots ---
    ("borderRadius: 999,", "borderRadius: 6,"),
    ("borderRadius: 999px,", "borderRadius: 6,"),
    ("borderRadius: \"999px\",", "borderRadius: 6,"),
]

# Trailing "..." in placeholders and short UI strings is decoration.
ELLIPSIS_PLACEHOLDER = re.compile(r'(placeholder="[^"]*?)\.\.\."')


def sweep(text: str) -> tuple[str, dict[str, int]]:
    counts: dict[str, int] = {}
    for old, new in RULES:
        n = text.count(old)
        if n:
            text = text.replace(old, new)
            counts[f"{old!r} -> {new!r}"] = n

    def _strip_dots(m: re.Match[str]) -> str:
        return m.group(1) + '"'

    text, n = ELLIPSIS_PLACEHOLDER.subn(_strip_dots, text)
    if n:
        counts["placeholder trailing '...'"] = n
    return text, counts


def main() -> None:
    total = 0
    for path in sorted(ROOT.rglob("*.tsx")):
        original = path.read_text(encoding="utf-8")
        updated, counts = sweep(original)
        if not counts:
            continue
        path.write_text(updated, encoding="utf-8", newline="\n")
        n = sum(counts.values())
        total += n
        print(f"\n{path.relative_to(ROOT)}  ({n} replacements)")
        for rule, count in counts.items():
            print(f"  {count:>3}x  {rule}")
    print(f"\nTOTAL: {total} replacements")


if __name__ == "__main__":
    main()
