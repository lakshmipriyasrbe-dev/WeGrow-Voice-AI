from abc import ABC, abstractmethod
from datetime import datetime, timezone

from app.schemas.common import AgentConfigInput, ApprovedKnowledgeSnapshotItem, CallLanguage
from app.schemas.execution import PlaceholderConversationTurn


class BaseConversationEngine(ABC):
    """Modular conversation interface decoupled from OpenAI until Step 5."""

    @property
    @abstractmethod
    def is_llm_enabled(self) -> bool:
        """Whether a live LLM provider is active (strictly False in Step 3)."""

    @abstractmethod
    async def generate_placeholder_turn(
        self,
        *,
        turn_index: int,
        event_type: str,
        language: CallLanguage,
        agent_config: AgentConfigInput,
        approved_knowledge: list[ApprovedKnowledgeSnapshotItem],
        simulated_input_tag: str,
    ) -> PlaceholderConversationTurn:
        """Produce a clearly marked deterministic placeholder event without calling an LLM."""


class PlaceholderConversationEngine(BaseConversationEngine):
    """Step 3 deterministic conversation placeholder (never invokes OpenAI or fabricates speech)."""

    @property
    def is_llm_enabled(self) -> bool:
        return False

    async def generate_placeholder_turn(
        self,
        *,
        turn_index: int,
        event_type: str,
        language: CallLanguage,
        agent_config: AgentConfigInput,
        approved_knowledge: list[ApprovedKnowledgeSnapshotItem],
        simulated_input_tag: str,
    ) -> PlaceholderConversationTurn:
        kb_ids = [item.knowledgeBaseId for item in approved_knowledge]

        if event_type == "opening_greeting":
            output = (
                f"[SIMULATED PLACEHOLDER - NO LLM] Agent '{agent_config.name}' v{agent_config.agentVersion} "
                f"initialized greeting workflow in language '{language}' "
                f"with {len(kb_ids)} approved knowledge snapshot(s)."
            )
        elif event_type == "knowledge_lookup_check":
            first_title = approved_knowledge[0].title
            output = (
                f"[SIMULATED PLACEHOLDER - NO LLM] Verified access to approved knowledge "
                f"'{first_title}' in language '{language}' for tag '{simulated_input_tag}'."
            )
        else:
            output = (
                f"[SIMULATED PLACEHOLDER - NO LLM] Prepared closing simulation step in '{language}'."
            )

        return PlaceholderConversationTurn(
            turnIndex=turn_index,
            eventType=event_type,
            language=language,
            referencedKnowledgeIds=kb_ids,
            placeholderOutput=output,
            timestamp=datetime.now(timezone.utc),
        )

