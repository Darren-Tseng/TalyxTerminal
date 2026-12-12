"""Deterministic retrieval over the workspace and the connected knowledge folders (docsq)."""

from .corpus import available
from .service import KnowledgeRetrieval

__all__ = ["KnowledgeRetrieval", "available"]
