"""One mounted folder as docsq sees it.

docsq is a deterministic locator: it scans Markdown and other text under a root, matches words
literally and answers with path:line plus a capped snippet, so the model reads a section instead
of a whole file. It keeps no persistent index, so a scan lives in this process and is rebuilt
when it gets old.

docsq is optional while it is not a declared dependency: it is imported when installed, or from
DOCSQ_SRC (its repository root) in development. Without it the retrieval tools are absent and
the rest of the Agent is unchanged.
"""

from __future__ import annotations

import copy
import os
import re
import sys
import threading
import time
from pathlib import Path

from talyx_sdk import ContractError
from talyx_sdk.i18n import t

# A scan serves later calls for this long, then the next call rescans: the user edits files
# while a conversation runs and docsq cannot hear about it.
SCAN_TTL = 30.0

WORKSPACE_INCLUDE = ["**/*.md", "**/*.py", "**/*.ts", "**/*.tsx", "**/*.toml"]
KNOWLEDGE_INCLUDE = ["**/*.md", "**/*.txt"]
# A bound folder belongs to the user: nothing is written there, and a tool's cache is not corpus.
EXCLUDE = [".obsidian/**", ".trash/**", "output/**", ".pytest_cache/**", ".mypy_cache/**",
           ".ruff_cache/**", "**/*.lock", "**/package-lock.json", "**/pnpm-lock.yaml",
           "**/uv.lock", "**/*.min.js", "**/*.map",
           # Local tool and dependency folders: a macOS checkout keeps uv here, and npm keeps
           # node_modules under web/. docsq prunes only root-level names, so name them explicitly.
           ".tools/**", ".cache/**", "data/**", "node_modules/**", "web/node_modules/**",
           "web/dist/**"]
# A folder name that is never corpus, wherever it sits: docsq prunes only root-level directories,
# so a nested node_modules or .venv would otherwise fill search with third-party files.
NOISE = {"node_modules", ".venv", "venv", ".tools", ".cache", "__pycache__", ".git",
         ".pytest_cache", ".mypy_cache", ".ruff_cache", "dist", "build"}


def is_noise(rel):
    return any(part in NOISE for part in Path(rel).parts)


# A search hit starts with its corpus path, then ":<line> ".
HIT_PATH = re.compile(r"^(\S+?):\d+ ")


def _import():
    from docsq.config import DEFAULT_CONFIG
    from docsq.engine import Docsq
    from docsq.errors import DocsqError
    return DEFAULT_CONFIG, Docsq, DocsqError


def _load():
    """docsq's engine and defaults, from an installed package or from DOCSQ_SRC."""
    try:
        return _import()
    except ImportError:
        source = os.environ.get("DOCSQ_SRC")
        if not source:
            return None
        # Appended, never inserted: an installed docsq always wins.
        sys.path.append(str(Path(source).expanduser().resolve() / "src"))
        try:
            return _import()
        except ImportError:
            return None


_LOADED = _load()


def available():
    return _LOADED is not None


def corpus_config(kind):
    """A docsq configuration for a workspace folder or a bound knowledge folder."""
    defaults = _LOADED[0]
    include = WORKSPACE_INCLUDE if kind == "workspace" else KNOWLEDGE_INCLUDE
    config = copy.deepcopy(defaults)
    config.update({
        "include": include,
        "exclude": [*defaults["exclude"], *EXCLUDE],
        "scopes": {"all": include},
        "kinds": [{"kind": "doc", "patterns": ["**/*.md", "**/*.txt"]},
                  {"kind": "code", "patterns": ["**/*.py", "**/*.ts", "**/*.tsx", "**/*.toml"]}],
        "weights": {"doc": 1.0, "code": 0.95},
        "default_kind": "doc",
    })
    return config


class Corpus:
    """One folder, scanned once and reused, with docsq's failures as contract errors."""

    def __init__(self, root, kind):
        self.root, self.kind = Path(root), kind
        self._engine = None
        self._scanned = 0.0
        self._lock = threading.Lock()

    def _engine_for(self):
        now = time.monotonic()
        if self._engine is None or now - self._scanned > SCAN_TTL:
            self._engine = _LOADED[1](str(self.root), corpus_config(self.kind))
            self._scanned = now
        return self._engine

    def _run(self, method, *args):
        with self._lock:
            engine = self._engine_for()
            try:
                return getattr(engine, method)(*args)
            except _LOADED[2] as error:
                # docsq writes its notes in Chinese (its output is not translated yet); keep the
                # detail after our own sentence so the model can still recover.
                raise ContractError("invalid_input",
                                    t("docsq could not read that passage") + ": " + error.message) from error

    def files(self):
        with self._lock:
            return [rel for rel in self._engine_for().all_files() if not is_noise(rel)]

    def resolve(self, query):
        return self._run("resolve", query)

    def search(self, terms, limit, max_chars):
        text = self._run("cmd_search", terms, "all", limit, 2, False, False, False, max_chars)
        return self._without_noise(text)

    def listing(self, max_chars):
        text = self._run("cmd_list", "all", False, max_chars)
        return self._without_noise(text)

    def _without_noise(self, text):
        """Drop the rows docsq found under a dependency or tool folder.

        docsq prunes a folder name only at the corpus root, so a nested node_modules or .venv is
        scanned; the rows it returns are filtered here rather than handed to the model.
        """
        rows = []
        for line in text.splitlines():
            matched = HIT_PATH.match(line)
            if matched:
                if not is_noise(matched.group(1)):
                    rows.append(line)
                continue
            if line.startswith("#"):
                rows.append(line)
                continue
            if not is_noise(line.split(" ", 1)[0]):
                rows.append(line)
        return "\n".join(rows)

    def toc(self, rel, depth, max_chars):
        return self._run("cmd_toc", rel, depth, max_chars)

    def section(self, rel, heading, max_chars):
        return self._run("cmd_section", rel, heading, 0, max_chars)


def virtualize(text, rels, prefix, allowed=None):
    """Rewrite each output line's leading corpus path to the path the file tools use.

    A line whose leading path is not in allowed (when given) is dropped: that is how a bot's
    partial knowledge selection is enforced on docsq's own output.
    """
    known = sorted(rels, key=len, reverse=True)
    rows = []
    for line in text.splitlines():
        head, body = ("# ", line[2:]) if line.startswith("# ") else ("", line)
        for rel in known:
            if body.startswith(rel) and (len(body) == len(rel) or body[len(rel)] in " :"):
                body = None if allowed is not None and rel not in allowed else prefix + body
                break
        if body is not None:
            rows.append(head + body)
    return "\n".join(rows)
