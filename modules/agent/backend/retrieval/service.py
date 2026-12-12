"""The workspace folder and the connected knowledge folders, located through docsq.

Paths in and out are the ones the file tools use: /workspace/... for the workspace folder and
/knowledge/<id>/... for a folder the user bound. A bot sees only the knowledge chosen for it,
the same selection the file tools enforce: a mount it did not choose is not searched at all, and
one it chose in part is filtered to those paths.

Search is lexical: docsq matches the words literally, so the model should search identifiers and
file names rather than ideas. A section is read by Markdown heading; a code line is read with the
file tools' read_file, which already takes an offset.
"""

from __future__ import annotations

import asyncio
import re
from pathlib import Path, PurePosixPath

from talyx_sdk import ContractError
from talyx_sdk.i18n import t

from .corpus import Corpus, virtualize

SEARCH_CHARS = 1400
SEARCH_TOTAL_CHARS = 3000
OUTLINE_CHARS = 1400
SECTION_CHARS = 4000
HIT = re.compile(r"^(.+?):(\d+) \[([^\]]*)\] ?(.*)$")
MODE = re.compile(r" mode=(.+?) hits=")
CHOOSE = "Choose a file in this workspace or a connected knowledge folder"


def _prefix(folder):
    """A virtual folder argument as a mount prefix, or None for every mount."""
    if folder is None:
        return None
    if not isinstance(folder, str) or ".." in PurePosixPath(folder).parts:
        raise ContractError("invalid_input", t(CHOOSE))
    folder = folder.strip()
    return folder.rstrip("/") + "/" if folder else None


def _under(rel, selection):
    return any(rel == item.rstrip("/") or rel.startswith(item.rstrip("/") + "/")
               for item in selection)


def _allowed(rels, selection, narrow):
    """The files a bot's selection and a folder argument both keep, or None for all of them."""
    constraints = [item for item in (selection, [narrow] if narrow else None) if item is not None]
    if not constraints:
        return None
    return {rel for rel in rels if all(_under(rel, item) for item in constraints)}


def _hits(text):
    """The located lines of docsq output as path, line, heading and snippet."""
    result = []
    for line in text.splitlines():
        matched = HIT.match(line)
        if matched:
            label = matched.group(3)
            result.append({"path": matched.group(1), "line": int(matched.group(2)),
                           "heading": label.split(" · ", 1)[1] if " · " in label else "",
                           "snippet": matched.group(4)})
    return result


class KnowledgeRetrieval:
    def __init__(self, service, turn=None, *, workspace=None):
        self.service, self.turn = service, turn
        self.workspace = workspace if workspace is not None else (turn["workspaceId"] if turn else None)
        self.conversation = service.execution_conversation(turn) if turn else None
        self.bot = service.bots.profile(self.conversation) if self.conversation else None
        # Shared by every turn of this process, so a scan outlives one conversation.
        self._corpora = getattr(service, "retrieval_corpora", None)
        if self._corpora is None:
            self._corpora = service.retrieval_corpora = {}

    def selection(self, prefix):
        """None when the whole mount may be read, else the relative paths this bot chose."""
        if not self.bot or prefix == "/workspace/":
            # A bot reads the workspace through the file tools without a selection; only the
            # folders it was given are narrowed.
            return None
        chosen = [path for path in self.bot["knowledge"]
                  if (path.rstrip("/") + "/").startswith(prefix)]
        if not chosen:
            return []
        relatives = []
        for path in chosen:
            relative = path[len(prefix):].lstrip("/") if path.startswith(prefix) else ""
            if not relative:
                return None
            relatives.append(relative)
        return relatives

    async def mounts(self):
        """(prefix, physical folder, kind, selection) for what this conversation may read."""
        if not self.workspace:
            return []
        roots = await self.service.files.roots(self.workspace)
        mounts = []
        for prefix, root in roots.items():
            kind = "workspace" if prefix == "/workspace/" else "knowledge"
            selection = self.selection(prefix)
            if selection != []:
                mounts.append((prefix, Path(root), kind, selection))
        return mounts

    def corpus(self, root, kind):
        key = (str(Path(root).resolve()), kind)
        if key not in self._corpora:
            self._corpora[key] = Corpus(root, kind)
        return self._corpora[key]

    async def locate(self, virtual):
        if not isinstance(virtual, str) or not virtual or ".." in PurePosixPath(virtual).parts:
            raise ContractError("invalid_input", t(CHOOSE))
        for prefix, root, kind, selection in await self.mounts():
            if virtual.startswith(prefix) and len(virtual) > len(prefix):
                relative = virtual[len(prefix):]
                if selection is not None and not _under(relative, selection):
                    continue
                corpus = self.corpus(root, kind)
                # docsq resolves a name loosely (a suffix or a substring), so the file it picks can
                # sit outside the paths this bot chose; check the resolved path, not the argument.
                rel = await asyncio.to_thread(corpus.resolve, relative)
                if selection is not None and not _under(rel, selection):
                    continue
                return prefix, corpus, rel
        raise ContractError("not_found", t(CHOOSE))

    async def search(self, query, folder=None, limit=8):
        if not isinstance(query, str) or not query.strip():
            raise ContractError("invalid_input", t("Search needs words to find"))
        if type(limit) is not int:
            raise ContractError("invalid_input", t("Choose how many hits to show"))
        limit, wanted, hits, used, modes = max(1, min(limit, 20)), _prefix(folder), [], 0, []
        for prefix, root, kind, selection in await self.mounts():
            if wanted is not None and not (prefix.startswith(wanted) or wanted.startswith(prefix)):
                continue
            budget = min(SEARCH_CHARS, SEARCH_TOTAL_CHARS - used)
            if budget <= 0:
                break
            corpus = self.corpus(root, kind)
            text = await asyncio.to_thread(corpus.search, query.split(), limit, budget)
            rels = await asyncio.to_thread(corpus.files)
            inside = wanted is not None and wanted.startswith(prefix)
            allowed = _allowed(rels, selection, wanted[len(prefix):].rstrip("/") if inside else None)
            text = virtualize(text, rels, prefix, allowed)
            matched = MODE.search(text)
            if matched and matched.group(1) not in modes:
                modes.append(matched.group(1))
            hits.extend(_hits(text))
            used += len(text)
        if not hits:
            return ("# no matches; try the English identifiers or synonyms the files would use, "
                    "or outline_knowledge to see what exists")
        mode = " · mode=" + "|".join(modes) if modes else ""
        rows = [f"# knowledge · {len(hits[:limit])} hits{mode}"]
        for hit in hits[:limit]:
            heading = " [" + hit["heading"] + "]" if hit.get("heading") else ""
            rows.append(f"{hit['path']}:{hit['line']}{heading} {hit['snippet'][:220]}")
        return "\n".join(rows)

    async def outline(self, path=None, depth=2):
        if type(depth) is not int:
            raise ContractError("invalid_input", t("Choose how deep to show headings"))
        depth = max(1, min(depth, 4))
        mounts = await self.mounts()
        if path:
            normalized = path.rstrip("/") + "/"
            mount = next((item for item in mounts if normalized.startswith(item[0])), None)
            if mount is not None and (path.endswith("/") or normalized == mount[0]):
                prefix, root, kind, selection = mount
                narrow = normalized[len(prefix):].rstrip("/")
                corpus = self.corpus(root, kind)
                rels = await asyncio.to_thread(corpus.files)
                return await self._listing(prefix, corpus, _allowed(rels, selection, narrow))
            prefix, corpus, rel = await self.locate(path)
            if not rel.lower().endswith(".md"):
                return (f"# {prefix}{rel} has no Markdown headings; search its words and read "
                        "the hit's line with read_file")
            text = await asyncio.to_thread(corpus.toc, rel, depth, OUTLINE_CHARS)
            return virtualize(text, await asyncio.to_thread(corpus.files), prefix)
        rows = []
        for prefix, root, kind, selection in mounts:
            corpus = self.corpus(root, kind)
            rels = await asyncio.to_thread(corpus.files)
            text = await self._listing(prefix, corpus, _allowed(rels, selection, None))
            if text:
                rows.append("# " + prefix + "\n" + text)
        return "\n".join(rows) or "# no files"

    async def _listing(self, prefix, corpus, allowed):
        if allowed is not None and not allowed:
            return ""
        try:
            text = await asyncio.to_thread(corpus.listing, OUTLINE_CHARS)
        except ContractError:
            return ""
        return virtualize(text, await asyncio.to_thread(corpus.files), prefix, allowed)

    async def read(self, path, heading=None):
        if not isinstance(heading, str) or not heading.strip():
            raise ContractError("invalid_input", t("Give a Markdown heading to read"))
        prefix, corpus, rel = await self.locate(path)
        if not rel.lower().endswith(".md"):
            raise ContractError("invalid_input",
                                t("Only Markdown files have sections; use read_file for other files"))
        text = await asyncio.to_thread(corpus.section, rel, heading, SECTION_CHARS)
        virtual = virtualize(text, await asyncio.to_thread(corpus.files), prefix)
        return virtual.replace("read " + rel + " offset=", "read_file " + prefix + rel + " offset=")
