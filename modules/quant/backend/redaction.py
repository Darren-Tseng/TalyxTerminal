"""What a user reads never names a folder or an internal run id: those stay in Quant's log.

Windows and POSIX paths are both stripped, because a run's diagnostics reach a user unchanged whichever platform made
them (the run's own copy of the author's sources keeps the part that says which file the code was in).
"""
from __future__ import annotations

import re

# The run's fixed copy of the author's files: keep the relative part, which says which file the code was in.
_RUN_SOURCE = re.compile(r'[A-Za-z]:\\[^\s"\'<>|]*?\\qruns\\run-[0-9a-f-]+\\source\\')
_RUN_SOURCE_POSIX = re.compile(r'/[^\s"\'<>|]*?/qruns/run-[0-9a-f-]+/source/')
# Quant's own sources: quant/<file> is useful, the checkout it was installed in is not.
_MODULE_WINDOWS = re.compile(r'[A-Za-z]:\\[^\s"\'<>|]*?\\modules\\quant\\')
_MODULE_POSIX = re.compile(r'/[^\s"\'<>|]*?/modules/quant/')
# Anything else absolute (a data folder, a run directory, site-packages): a user never needs the folder itself.
_ABSOLUTE = re.compile(r'(?<![\w:/])(?:[A-Za-z]:[\\/]|/)(?:[\w.@+-]+[\\/])+[\w.@+-]*')
_RUN_ID = re.compile(r"\brun-[0-9a-f]{8,}\b")


def clean_text(text):
    """`text` without raw filesystem paths or internal run ids."""
    if not text:
        return text
    cleaned = str(text)
    for pattern, replacement in ((_RUN_SOURCE, ""), (_RUN_SOURCE_POSIX, ""), (_MODULE_WINDOWS, "quant/"), (_MODULE_POSIX, "quant/")):
        cleaned = pattern.sub(replacement, cleaned)
    cleaned = _ABSOLUTE.sub("", cleaned)
    return _RUN_ID.sub("run", cleaned)


def clean_details(value):
    """`value` with every string cleaned, for the copyable details of Quant's own failures."""
    if isinstance(value, str):
        return clean_text(value)
    if isinstance(value, dict):
        return {key: clean_details(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [clean_details(item) for item in value]
    return value
