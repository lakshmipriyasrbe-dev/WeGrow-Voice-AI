import json
import re
from dataclasses import dataclass

from pydantic import ValidationError

from app.schemas.conversation import (
    ConversationOutcomeSummary,
    DetectedLanguage,
    StructuredProviderTurnPayload,
)
from app.utils.privacy import redact_pii_from_text

DISALLOWED_OUTPUT_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("system_leak", re.compile(r"<untrusted_(?:knowledge_data|student_input)>|END_STATIC_CACHEABLE_PREFIX", re.IGNORECASE)),
    ("secret_leak", re.compile(r"\bsk-[A-Za-z0-9_-]{8,}\b|OPENAI_API_KEY|INTERNAL_SERVICE_SECRET", re.IGNORECASE)),
    ("unapproved_guarantee_claim", re.compile(r"\b100%\s+(?:job\s+)?placement\s+guarantee\b|\bguaranteed\s+job\s+offer\b", re.IGNORECASE)),
)


@dataclass(frozen=True)
class ValidationOutcome:
    payload: StructuredProviderTurnPayload
    used_fallback: bool
    validation_errors: list[str]


class ResponseValidator:
    """
    Validates raw LLM JSON output against StructuredProviderTurnPayload, checks every cited KB ID
    against current-request allowed_knowledge_ids, strips accidental PII, and fails safe.
    """

    def validate(
        self,
        *,
        raw_text: str,
        allowed_knowledge_ids: set[str],
        fallback_language: DetectedLanguage,
        existing_safety_flags: list[str] | None = None,
        forbidden_course_substitute_ids: set[str] | None = None,
        allowed_course_ids: set[str] | None = None,
        provider_error_flag: str | None = None,
    ) -> ValidationOutcome:
        errors: list[str] = []
        flags = list(existing_safety_flags or [])

        if provider_error_flag:
            errors.append(f"provider_error:{provider_error_flag}")
            return self._build_safe_fallback(
                language=fallback_language,
                safety_flags=flags + [provider_error_flag],
                errors=errors,
            )

        try:
            parsed = json.loads(raw_text)
        except (TypeError, ValueError) as exc:
            errors.append(f"invalid_json:{type(exc).__name__}")
            return self._build_safe_fallback(
                language=fallback_language,
                safety_flags=flags + ["validator:invalid_json_fallback"],
                errors=errors,
            )

        if not isinstance(parsed, dict):
            errors.append("json_root_not_object")
            return self._build_safe_fallback(
                language=fallback_language,
                safety_flags=flags + ["validator:invalid_schema_fallback"],
                errors=errors,
            )

        try:
            candidate = StructuredProviderTurnPayload.model_validate(parsed)
        except ValidationError as exc:
            errors.append(f"schema_validation_failed:{exc.error_count()}")
            return self._build_safe_fallback(
                language=fallback_language,
                safety_flags=flags + ["validator:schema_fallback"],
                errors=errors,
            )

        invalid_citations = [
            cid for cid in candidate.citedKnowledgeIds if cid not in allowed_knowledge_ids
        ]
        if invalid_citations:
            errors.append(f"fabricated_knowledge_ids:{','.join(invalid_citations)}")
            return self._build_safe_fallback(
                language=fallback_language,
                safety_flags=flags + ["validator:fabricated_knowledge_id_rejected"],
                errors=errors,
            )

        redacted_msg = redact_pii_from_text(candidate.assistantMessage).strip()
        for code, pattern in DISALLOWED_OUTPUT_PATTERNS:
            if pattern.search(redacted_msg):
                errors.append(f"disallowed_output:{code}")
                return self._build_safe_fallback(
                    language=fallback_language,
                    safety_flags=flags + [f"validator:{code}_fallback"],
                    errors=errors,
                )

        merged_flags = list(dict.fromkeys([*flags, *candidate.safetyFlags]))
        safe_summary = candidate.outcomeSummary
        if safe_summary is not None:
            forbidden_subs = (
                forbidden_course_substitute_ids
                if forbidden_course_substitute_ids is not None
                else allowed_knowledge_ids
            )
            substituted_course_ids = [
                cid for cid in safe_summary.interestedCourseIds if cid in forbidden_subs
            ]
            if substituted_course_ids:
                errors.append(
                    f"course_kb_id_substitution:{','.join(substituted_course_ids)}"
                )
                return self._build_safe_fallback(
                    language=fallback_language,
                    safety_flags=flags + ["validator:course_id_substitution_rejected"],
                    errors=errors,
                )

            if allowed_course_ids is not None:
                unverified_courses = [
                    cid for cid in safe_summary.interestedCourseIds if cid not in allowed_course_ids
                ]
                if unverified_courses:
                    errors.append(
                        f"unverified_course_ids:{','.join(unverified_courses)}"
                    )
                    return self._build_safe_fallback(
                        language=fallback_language,
                        safety_flags=flags + ["validator:unverified_course_id_rejected"],
                        errors=errors,
                    )
                safe_courses = list(dict.fromkeys(safe_summary.interestedCourseIds))
            else:
                safe_courses = []

            safe_summary = ConversationOutcomeSummary(
                interestLevel=safe_summary.interestLevel,
                interestedCourseIds=safe_courses,
                studentQualification=redact_pii_from_text(safe_summary.studentQualification)
                if safe_summary.studentQualification
                else None,
                preferredBatchOrMode=redact_pii_from_text(safe_summary.preferredBatchOrMode)
                if safe_summary.preferredBatchOrMode
                else None,
                callbackRequested=safe_summary.callbackRequested,
                optOutDetected=safe_summary.optOutDetected,
                ambiguousRefusal=safe_summary.ambiguousRefusal,
                requiresHumanHandover=safe_summary.requiresHumanHandover,
                summaryNotes=redact_pii_from_text(safe_summary.summaryNotes),
            )

        clean_payload = StructuredProviderTurnPayload(
            assistantMessage=redacted_msg,
            detectedLanguage=candidate.detectedLanguage,
            conversationStage=candidate.conversationStage,
            citedKnowledgeIds=list(dict.fromkeys(candidate.citedKnowledgeIds)),
            optOutDetected=candidate.optOutDetected,
            optOutConfidence=candidate.optOutConfidence,
            optOutReason=redact_pii_from_text(candidate.optOutReason)
            if candidate.optOutReason
            else None,
            ambiguousRefusal=candidate.ambiguousRefusal,
            requiresHumanHandover=candidate.requiresHumanHandover,
            handoverReason=redact_pii_from_text(candidate.handoverReason)
            if candidate.handoverReason
            else None,
            safetyFlags=merged_flags,
            outcomeSummary=safe_summary,
        )

        return ValidationOutcome(
            payload=clean_payload,
            used_fallback=False,
            validation_errors=[],
        )

    @staticmethod
    def _build_safe_fallback(
        *,
        language: DetectedLanguage,
        safety_flags: list[str],
        errors: list[str],
    ) -> ValidationOutcome:
        if language == "ta":
            msg = "மன்னிக்கவும், அந்த விவரத்தை உறுதிப்படுத்த எங்கள் WeGrow ஆலோசகர் உங்களை தொடர்பு கொள்வார்."
        elif language == "ta-en":
            msg = "Mannikkavum, indha exact details-ai engal WeGrow counsellor verify panni ungaluku share pannuvaanga."
        else:
            msg = "I cannot verify that information right now, so a WeGrow admissions counsellor will follow up with accurate details."

        deduped_flags = list(dict.fromkeys(safety_flags))
        fallback_payload = StructuredProviderTurnPayload(
            assistantMessage=msg,
            detectedLanguage=language,
            conversationStage="handover",
            citedKnowledgeIds=[],
            optOutDetected=False,
            optOutConfidence="none",
            optOutReason=None,
            ambiguousRefusal=False,
            requiresHumanHandover=True,
            handoverReason="Response failed strict schema, citation, or output safety validation.",
            safetyFlags=deduped_flags,
            outcomeSummary=ConversationOutcomeSummary(
                interestLevel="unknown",
                interestedCourseIds=[],
                callbackRequested=True,
                requiresHumanHandover=True,
                summaryNotes="Safe fallback triggered after validator rejection.",
            ),
        )
        return ValidationOutcome(
            payload=fallback_payload,
            used_fallback=True,
            validation_errors=errors,
        )
