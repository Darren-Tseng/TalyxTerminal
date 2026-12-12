"""docsq locates passages in the workspace and in knowledge folders; a bot sees only its own.

Retrieval is lexical (docsq): hits are path:line, a Markdown section is read by heading, and a
code line is read with the file tools' read_file. Without docsq installed the tools are absent
and the Agent is unchanged; the module must not shadow the Agent's own knowledge.py.
"""
import asyncio
from pathlib import Path

import pytest
from talyx_sdk import ContractError

from modules.agent.backend.retrieval.corpus import available, virtualize
from modules.agent.backend.retrieval.service import KnowledgeRetrieval

needs_docsq = pytest.mark.skipif(not available(), reason="docsq is not installed")


class Platform:
    def __init__(self, folder):
        self.folder = folder

    async def workspace_folder(self, workspace):
        return str(self.folder)


class Files:
    def __init__(self, workspace, folders):
        self.workspace, self.items = workspace, folders

    async def roots(self, workspace):
        return {"/workspace/": Path(self.workspace),
                **{"/knowledge/" + item["id"] + "/": Path(item["path"]) for item in self.items}}


class Bots:
    def __init__(self, bot):
        self.bot = bot

    def profile(self, conversation):
        return self.bot


class Service:
    def __init__(self, workspace, folders, bot=None):
        self.ctx = type("Ctx", (), {"platform": Platform(workspace)})()
        self.files, self.bots = Files(workspace, folders), Bots(bot)

    def execution_conversation(self, turn):
        return {"botId": "bot-1" if self.bots.bot else None}


@pytest.fixture
def mounted(tmp_path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "AGENTS.md").write_text("# Rules\n\nUse English identifiers.\n", encoding="utf-8")
    (workspace / "code.py").write_text("def calculate_returns(prices):\n    return prices\n",
                                      encoding="utf-8")
    vault = tmp_path / "vault"
    (vault / "Projects").mkdir(parents=True)
    (vault / "Projects" / "Talyx.md").write_text(
        "# Talyx\n\n## Mac port\n\npywebview needs a Cocoa shell.\n", encoding="utf-8")
    (vault / "Journal").mkdir()
    (vault / "Journal" / "Day.md").write_text("# Day\n\nThe Keychain keeps secrets.\n",
                                             encoding="utf-8")
    return workspace, [{"id": "k1", "path": str(vault), "writable": False}]


def make(workspace, folders, bot=None):
    return KnowledgeRetrieval(Service(workspace, folders, bot), {"workspaceId": "ws"})


@needs_docsq
def test_search_returns_virtual_paths_from_both_mounts(mounted):
    workspace, folders = mounted
    knowledge = make(workspace, folders)

    async def scenario():
        assert "/knowledge/k1/Projects/Talyx.md" in await knowledge.search("pywebview")
        assert "/workspace/code.py" in await knowledge.search("calculate_returns")

    asyncio.run(scenario())


@needs_docsq
def test_outline_and_section(mounted):
    workspace, folders = mounted
    knowledge = make(workspace, folders)

    async def scenario():
        listing = await knowledge.outline()
        assert "/workspace/AGENTS.md" in listing and "/knowledge/k1/Projects/Talyx.md" in listing
        assert "## Mac port" in await knowledge.outline("/knowledge/k1/Projects/Talyx.md")
        section = await knowledge.read("/knowledge/k1/Projects/Talyx.md", "Mac port")
        assert "pywebview needs a Cocoa shell." in section

    asyncio.run(scenario())


@needs_docsq
def test_a_code_file_has_no_outline_and_is_read_by_line(mounted):
    workspace, folders = mounted
    knowledge = make(workspace, folders)

    async def scenario():
        assert "no Markdown headings" in await knowledge.outline("/workspace/code.py")
        with pytest.raises(ContractError):
            await knowledge.read("/workspace/code.py", "calculate_returns")

    asyncio.run(scenario())


@needs_docsq
def test_a_bot_reads_only_its_chosen_knowledge_folders(mounted):
    workspace, folders = mounted
    bot = make(workspace, folders, {"knowledge": ["/knowledge/k1/Projects/"]})
    chat = make(workspace, folders)

    async def scenario():
        assert "Keychain" not in await bot.search("Keychain")
        assert "pywebview" in await bot.search("pywebview")
        assert "Keychain" in await chat.search("Keychain")
        listing = await bot.outline("/knowledge/k1/")
        assert "Projects/Talyx.md" in listing and "Journal/Day.md" not in listing

    asyncio.run(scenario())


@needs_docsq
def test_a_folder_argument_narrows_to_its_paths(mounted):
    workspace, folders = mounted
    knowledge = make(workspace, folders)

    async def scenario():
        assert "Talyx" in await knowledge.search("pywebview", "/knowledge/k1/Projects")
        assert "no matches" in await knowledge.search("pywebview", "/knowledge/k1/Journal")
        listing = await knowledge.outline("/knowledge/k1/Projects/")
        assert "Projects/Talyx.md" in listing and "Journal/Day.md" not in listing

    asyncio.run(scenario())


@needs_docsq
def test_paths_outside_the_mounts_are_refused(mounted):
    workspace, folders = mounted
    knowledge = make(workspace, folders)

    async def scenario():
        for path in ("/workspace/../vault/Projects/Talyx.md", "/elsewhere/AGENTS.md"):
            with pytest.raises(ContractError):
                await knowledge.read(path, "Mac port")
        with pytest.raises(ContractError):
            await knowledge.read("/workspace/AGENTS.md", "")

    asyncio.run(scenario())


@needs_docsq
def test_tools_are_listed_when_docsq_is_available(mounted):
    pytest.importorskip("langchain_core")
    from modules.agent.backend.retrieval.tools import retrieval_tools

    workspace, folders = mounted
    names = sorted(tool.name for tool in retrieval_tools(Service(workspace, folders),
                                                         {"workspaceId": "ws"}))
    assert names == ["outline_knowledge", "read_knowledge", "search_knowledge"]


def test_tools_are_absent_without_docsq(monkeypatch):
    tools_module = pytest.importorskip("modules.agent.backend.retrieval.tools")
    monkeypatch.setattr(tools_module, "available", lambda: False)
    assert tools_module.retrieval_tools(object(), {"workspaceId": "ws"}) == []


def test_docsq_is_optional(monkeypatch):
    from modules.agent.backend.retrieval import corpus

    monkeypatch.setattr(corpus, "_LOADED", None)
    assert corpus.available() is False


def test_virtualize_keeps_a_longer_path_intact():
    text = "a/b.md:1 [doc] x\na/b.md.bak:2 [doc] y"
    assert virtualize(text, ["a/b.md", "a/b.md.bak"], "/k/").splitlines() == [
        "/k/a/b.md:1 [doc] x", "/k/a/b.md.bak:2 [doc] y"]


def test_virtualize_drops_files_outside_the_selection():
    text = "a/b.md:1 [doc] x\nc/d.md:2 [doc] y"
    assert virtualize(text, ["a/b.md", "c/d.md"], "/k/", {"a/b.md"}).splitlines() == [
        "/k/a/b.md:1 [doc] x"]


@needs_docsq
def test_dependency_folders_are_not_corpus(tmp_path):
    """A checkout keeps uv and npm dependencies in tree; they are never what the model searched."""
    workspace = tmp_path / "workspace"
    (workspace / "src").mkdir(parents=True)
    (workspace / "src" / "app.ts").write_text("export const port = 8080;\n", encoding="utf-8")
    (workspace / "web" / "node_modules" / "pkg").mkdir(parents=True)
    (workspace / "web" / "node_modules" / "pkg" / "index.ts").write_text(
        "export const needle = 1;\n", encoding="utf-8")
    (workspace / ".tools" / "venv").mkdir(parents=True)
    (workspace / ".tools" / "venv" / "tool.py").write_text("needle = 1\n", encoding="utf-8")
    knowledge = make(workspace, [])

    async def scenario():
        listing = await knowledge.outline()
        assert "src/app.ts" in listing
        assert "node_modules" not in listing and ".tools" not in listing
        assert "needle" not in await knowledge.search("needle")
        assert "src/app.ts" in await knowledge.search("port")

    asyncio.run(scenario())


@needs_docsq
def test_a_loose_name_cannot_escape_a_bots_selection(tmp_path):
    """docsq resolves a name by suffix; a file it lands on outside the selection is refused."""
    vault = tmp_path / "vault"
    (vault / "Other" / "Projects").mkdir(parents=True)
    (vault / "Other" / "Projects" / "Mine.md").write_text(
        "# Mine\n\n## Secret\n\nOnlyOther\n", encoding="utf-8")
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "AGENTS.md").write_text("# Rules\n", encoding="utf-8")
    bot = make(workspace, [{"id": "k1", "path": str(vault)}],
               {"knowledge": ["/knowledge/k1/Projects/"]})

    async def scenario():
        with pytest.raises(ContractError):
            await bot.read("/knowledge/k1/Projects/Mine.md", "Secret")
        with pytest.raises(ContractError):
            await bot.outline("/knowledge/k1/Projects/Mine.md")

    asyncio.run(scenario())


def test_the_agent_knowledge_module_is_not_shadowed():
    """A package named knowledge/ would hide knowledge.py and break the Agent at import time."""
    from modules.agent.backend import knowledge

    assert knowledge.__file__.endswith("knowledge.py")
    from modules.agent.backend.knowledge import AgentKnowledge
    assert AgentKnowledge.__name__ == "AgentKnowledge"
