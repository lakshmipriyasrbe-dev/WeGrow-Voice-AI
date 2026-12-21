import math
import re
from dataclasses import dataclass

from app.schemas.common import ApprovedKnowledgeSnapshotItem, CallLanguage

TOKEN_RE = re.compile(r"[\w\u0B80-\u0BFF]+", re.UNICODE)

BILINGUAL_DOMAIN_ALIASES: dict[str, tuple[str, ...]] = {
    "fee": ("fees", "kattanam", "cost", "price", "tuition", "amount", "payment", "installment", "emi", "கட்டணம்", "பீஸ்"),
    "fees": ("fee", "kattanam", "cost", "price", "tuition", "payment", "installment", "கட்டணம்"),
    "kattanam": ("fee", "fees", "cost", "tuition", "payment"),
    "evlo": ("fee", "fees", "cost", "amount", "price", "how much"),
    "evalo": ("fee", "fees", "cost", "amount", "price", "how much"),
    "எவ்வளவு": ("fee", "fees", "cost", "amount", "duration", "கட்டணம்"),
    "கட்டணம்": ("fee", "fees", "cost", "payment", "tuition"),
    "course": ("program", "duration", "syllabus", "training", "months", "class", "பயிற்சி", "பாடத்திட்டம்"),
    "பயிற்சி": ("course", "program", "training", "syllabus"),
    "duration": ("months", "weeks", "hours", "course", "length", "காலம்"),
    "placement": ("job", "velai", "career", "interview", "internship", "company", "வேலை", "வேலைவாய்ப்பு"),
    "velai": ("placement", "job", "career", "interview"),
    "job": ("placement", "velai", "career", "company"),
    "வேலை": ("placement", "job", "career"),
    "eligibility": ("qualification", "degree", "12th", "diploma", "graduate", "fresher", "criteria", "தகுதி"),
    "qualification": ("eligibility", "degree", "12th", "diploma", "graduate", "தகுதி"),
    "தகுதி": ("eligibility", "qualification"),
    "batch": ("timing", "weekend", "weekday", "schedule", "online", "offline", "hours", "நேரம்", "வகுப்பு"),
    "weekend": ("batch", "timing", "saturday", "sunday", "schedule"),
    "timing": ("batch", "schedule", "hours", "morning", "evening", "நேரம்"),
    "நேரம்": ("timing", "batch", "schedule", "hours"),
    "வகுப்பு": ("batch", "class", "course", "timing"),
    "hostel": ("accommodation", "stay", "campus", "location"),
    "address": ("location", "campus", "branch", "where"),
    "irukka": ("available", "batch", "placement", "course"),
}


def estimate_token_count(text: str) -> int:
    """Deterministic lightweight token approximation (~4 chars per token, minimum 1 for non-empty)."""
    cleaned = str(text or "").strip()
    if not cleaned:
        return 0
    return max(1, math.ceil(len(cleaned) / 4))


def _tokenize_with_aliases(text: str) -> set[str]:
    base_tokens = {tok.lower() for tok in TOKEN_RE.findall(str(text or "")) if len(tok) >= 2}
    expanded = set(base_tokens)
    for tok in base_tokens:
        if tok in BILINGUAL_DOMAIN_ALIASES:
            expanded.update(BILINGUAL_DOMAIN_ALIASES[tok])
    return expanded


@dataclass(frozen=True)
class RetrievedKnowledgeChunk:
    item: ApprovedKnowledgeSnapshotItem
    score: float
    estimated_tokens: int


@dataclass(frozen=True)
class RetrievalResult:
    selected_chunks: list[RetrievedKnowledgeChunk]
    selected_ids: list[str]
    allowed_ids: set[str]
    estimated_tokens: int
    dropped_due_to_budget: int


class KnowledgeRetriever:
    """
    Deterministic bounded retriever over request-supplied approved KnowledgeBase items.
    Zero database access; strictly obeys top_k and max_kb_tokens budget caps.
    """

    def __init__(self, *, top_k: int = 4, max_kb_tokens: int = 1500) -> None:
        if top_k < 1:
            raise ValueError("top_k must be at least 1.")
        if max_kb_tokens < 50:
            raise ValueError("max_kb_tokens must be at least 50.")
        self.top_k = top_k
        self.max_kb_tokens = max_kb_tokens

    def retrieve(
        self,
        *,
        query: str,
        approved_knowledge: list[ApprovedKnowledgeSnapshotItem],
        preferred_language: CallLanguage,
        flagged_kb_ids: set[str] | None = None,
    ) -> RetrievalResult:
        flagged = flagged_kb_ids or set()
        approved_only = [
            item
            for item in approved_knowledge
            if item.status == "approved" and item.knowledgeBaseId not in flagged
        ]

        if not approved_only:
            return RetrievalResult(
                selected_chunks=[],
                selected_ids=[],
                allowed_ids=set(),
                estimated_tokens=0,
                dropped_due_to_budget=0,
            )

        query_tokens = _tokenize_with_aliases(query)
        scored: list[tuple[float, int, ApprovedKnowledgeSnapshotItem, int]] = []

        for idx, item in enumerate(approved_only):
            title_tokens = _tokenize_with_aliases(item.title)
            summary_tokens = _tokenize_with_aliases(item.summary)
            content_tokens = _tokenize_with_aliases(item.content)

            title_overlap = len(query_tokens & title_tokens)
            summary_overlap = len(query_tokens & summary_tokens)
            content_overlap = len(query_tokens & content_tokens)

            score = (title_overlap * 4.0) + (summary_overlap * 2.5) + (content_overlap * 1.5)
            if item.language == preferred_language:
                score += 0.75
            if item.type == "policy":
                score += 0.25

            chunk_text = f"[{item.knowledgeBaseId}] ({item.type}) {item.title}: {item.summary} {item.content}"
            est_tokens = estimate_token_count(chunk_text)
            scored.append((score, -idx, item, est_tokens))

        scored.sort(key=lambda entry: (entry[0], entry[1]), reverse=True)

        selected: list[RetrievedKnowledgeChunk] = []
        used_tokens = 0
        dropped_budget = 0

        for score, _neg_idx, item, est_tokens in scored:
            if len(selected) >= self.top_k:
                break
            if used_tokens + est_tokens > self.max_kb_tokens:
                dropped_budget += 1
                continue
            selected.append(RetrievedKnowledgeChunk(item=item, score=score, estimated_tokens=est_tokens))
            used_tokens += est_tokens

        selected_ids = [chunk.item.knowledgeBaseId for chunk in selected]
        return RetrievalResult(
            selected_chunks=selected,
            selected_ids=selected_ids,
            allowed_ids=set(selected_ids),
            estimated_tokens=used_tokens,
            dropped_due_to_budget=dropped_budget,
        )
