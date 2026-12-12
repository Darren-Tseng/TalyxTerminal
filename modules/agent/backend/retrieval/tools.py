"""The Agent's retrieval tools: locate a passage with docsq, then read only its section."""

from __future__ import annotations

from langchain_core.tools import StructuredTool

from .corpus import available
from .service import KnowledgeRetrieval


def retrieval_tools(service, turn):
    """This turn's retrieval tools, or none when docsq is not installed."""
    if not available():
        return []
    retrieval = KnowledgeRetrieval(service, turn)

    async def search_knowledge(query: str, folder: str | None = None, limit: int = 8) -> str:
        """Locate passages in the workspace folder or a connected knowledge folder.

        Matching is literal and word based, so search what the files would say: English
        identifiers, file names, error text. For an idea in another language, translate it to
        English keywords or synonyms first. Every hit is path:line with a short snippet: read a
        code line with read_file at that offset, or a Markdown heading with read_knowledge.
        folder narrows the search to a mount or a subfolder, such as /knowledge/<id>/ or
        /workspace/docs/. Use outline_knowledge when you do not know what words to search for."""
        return await retrieval.search(query, folder, limit)

    async def outline_knowledge(path: str | None = None, depth: int = 2) -> str:
        """List the workspace and knowledge folders, or one Markdown file's headings with lines.

        With no path it lists every mounted folder (path, line count, size, kind). With a
        folder path (ending in /) it lists that folder. With a Markdown file it shows the
        file's table of contents, so a section can then be read by heading. depth is how many
        heading levels to show (1-4)."""
        return await retrieval.outline(path, depth)

    async def read_knowledge(path: str, heading: str) -> str:
        """Read one Markdown section by heading, after search_knowledge or outline_knowledge.

        It returns the section's lines with path:line kept, and when truncated says at which
        line and how to continue. For code or any non-Markdown file use read_file with the
        hit's offset instead."""
        return await retrieval.read(path, heading)

    return [StructuredTool.from_function(coroutine=tool)
            for tool in (search_knowledge, outline_knowledge, read_knowledge)]
