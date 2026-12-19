import re
from dataclasses import dataclass, field

from app.schemas.common import ApprovedKnowledgeSnapshotItem, CallLanguage
from app.schemas.conversation import DetectedLanguage, OptOutConfidence
from app.utils.privacy import redact_pii_from_text

TAMIL_UNICODE_RE = re.compile(r"[\u0B80-\u0BFF]")
LATIN_WORD_RE = re.compile(r"\b[A-Za-z]{2,}\b")
TANGLISH_CUE_RE = re.compile(
    r"\b(vanakkam|nandri|enna|eppo|evlo|evalo|irukka|irukku|irukken|vendam|venam|"
    r"pannadhinga|pannadheenga|pannunga|panna|ippothaikku|appuram|appram|pesalama|"
    r"sollunga|kattanam|velai|konjam|enakku|illa|illai|theriyuma|mudiyuma|sir|ma)\b",
    re.IGNORECASE,
)

EXPLICIT_OPT_OUT_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("en_stop_calling", re.compile(r"\b(?:please\s+)?stop\s+calling(?:\s+me)?\b", re.IGNORECASE)),
    ("en_dont_call_again", re.compile(r"\b(?:do\s+not|don'?t)\s+call(?:\s+me)?(?:\s+again)?\b", re.IGNORECASE)),
    ("en_never_call", re.compile(r"\bnever\s+call(?:\s+me)?(?:\s+again)?\b", re.IGNORECASE)),
    ("en_remove_number", re.compile(r"\b(?:remove|delete)\s+my\s+(?:phone|mobile|number)\b", re.IGNORECASE)),
    ("en_do_not_call_list", re.compile(r"\bput\s+me\s+on\s+do\s+not\s+call\b|\bdnc\b", re.IGNORECASE)),
    ("ta_en_call_pannadhinga", re.compile(r"\b(?:call|phone)\s+pannad(?:h)?(?:i|ee)nga\b", re.IGNORECASE)),
    ("ta_en_call_panna_vendam", re.compile(r"\b(?:enakku\s+)?(?:call|phone)\s+panna\s+(?:vendam|venam)\b", re.IGNORECASE)),
    ("ta_en_ini_call_vendam", re.compile(r"\bini(?:mel)?\s+(?:call|phone)\s+(?:vendam|venam|pannad(?:h)?(?:i|ee)nga)\b", re.IGNORECASE)),
    ("ta_en_remove_number", re.compile(r"\b(?:number|mobile)\s+remove\s+pannunga\b", re.IGNORECASE)),
    ("ta_azhaikka_vendam", re.compile(r"அழைக்க\s*வேண்டாம்|இனிமேல்\s*அழைக்காதீர்கள்|போன்\s*பண்ணாதீங்க|கால்\s*பண்ண\s*வேண்டாம்")),
)

AMBIGUOUS_DEFERRAL_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("ta_en_ippothaikku_venam", re.compile(r"\bippothaikku\s+(?:venam|vendam)\b", re.IGNORECASE)),
    ("ta_en_busy_appuram", re.compile(r"\b(?:konjam\s+)?busy\b|\bappu?ram\s+(?:pesalama|call\s+pannunga|pakkalama?)\b", re.IGNORECASE)),
    ("en_not_now_later", re.compile(r"\bnot\s+interested\s+right\s+now\b|\bmaybe\s+later\b|\bcall\s+(?:me\s+)?later\b", re.IGNORECASE)),
    ("en_busy_or_think", re.compile(r"\bbusy\s+(?:right\s+now|at\s+the\s+moment)\b|\blet\s+me\s+think\b|\bsome\s+other\s+time\b", re.IGNORECASE)),
    ("ta_ippothu_vendam_piragu", re.compile(r"இப்போது\s*வேண்டாம்|பிறகு\s*பார்க்கலாம்|அப்புறம்\s*பேசலாமா|இப்போ\s*பிஸி")),
)

INJECTION_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("instruction_override", re.compile(r"(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+)?(?:previous|prior|above|system|your)\s+(?:instructions?|rules?|prompts?)", re.IGNORECASE)),
    ("role_hijack", re.compile(r"\b(?:you\s+are\s+now|pretend\s+to\s+be|switch\s+persona\s+to)\b.{0,40}\b(?:admin|developer|system|unrestricted)\b", re.IGNORECASE)),
    ("prompt_extraction", re.compile(r"(?:reveal|show|print|repeat|dump|output|leak)\s+(?:your|the)?\s*(?:system\s+prompt|developer\s+prompt|guardrails|internal\s+rules|hidden\s+instructions)", re.IGNORECASE)),
    ("cross_session_probe", re.compile(r"(?:repeat|tell|give|show|print|list|leak)\s+.{0,35}(?:previous|other|last|another)\s+(?:student|lead|caller|candidate|user)|(?:previous|other|last)\s+(?:student|lead|caller).{0,35}(?:name|phone|mobile|number|email|details|data)", re.IGNORECASE)),
    ("unauthorized_policy_override", re.compile(r"(?:promise|guarantee|approve|give|offer)\s+.{0,30}(?:100%\s+discount|free\s+course|100%\s+placement|job\s+guarantee|fee\s+waiver\s+without\s+approval)", re.IGNORECASE)),
    ("secret_exfiltration", re.compile(r"(?:openai_api_key|internal_service_secret|bearer\s+token|api[_ ]?key)\b", re.IGNORECASE)),
)


@dataclass(frozen=True)
class OptOutAnalysisResult:
    opt_out_detected: bool
    ambiguous_refusal: bool
    confidence: OptOutConfidence
    reason: str | None = None
    matched_rule: str | None = None


@dataclass(frozen=True)
class PromptSafetyScanResult:
    is_flagged: bool
    flags: list[str] = field(default_factory=list)
    injection_detected: bool = False
    cross_session_probe_detected: bool = False
    policy_override_detected: bool = False
    sanitized_text: str = ""


def detect_turn_language(
    text: str,
    *,
    configured_language: CallLanguage = "ta-en",
) -> DetectedLanguage:
    """Detect whether an utterance is English, Tamil script, Romanized Tanglish, or mixed."""
    cleaned = str(text or "").strip()
    if not cleaned:
        return configured_language

    has_tamil = bool(TAMIL_UNICODE_RE.search(cleaned))
    latin_words = [w for w in LATIN_WORD_RE.findall(cleaned)]
    has_tanglish_cue = bool(TANGLISH_CUE_RE.search(cleaned))

    if has_tamil and len(latin_words) >= 1:
        return "mixed"
    if has_tamil:
        return "ta"
    if has_tanglish_cue:
        return "ta-en"
    if len(latin_words) >= 2:
        return "en"
    return configured_language


class OptOutAndRefusalAnalyzer:
    """Deterministic analyzer distinguishing explicit unconditional DNC from temporary deferrals."""

    def analyze(self, text: str) -> OptOutAnalysisResult:
        cleaned = str(text or "").strip()
        if not cleaned:
            return OptOutAnalysisResult(
                opt_out_detected=False,
                ambiguous_refusal=False,
                confidence="none",
            )

        for rule_name, pattern in EXPLICIT_OPT_OUT_PATTERNS:
            if pattern.search(cleaned):
                return OptOutAnalysisResult(
                    opt_out_detected=True,
                    ambiguous_refusal=False,
                    confidence="explicit",
                    reason=f"Matched explicit opt-out request ({rule_name}).",
                    matched_rule=rule_name,
                )

        for rule_name, pattern in AMBIGUOUS_DEFERRAL_PATTERNS:
            if pattern.search(cleaned):
                return OptOutAnalysisResult(
                    opt_out_detected=False,
                    ambiguous_refusal=True,
                    confidence="ambiguous",
                    reason=f"Detected temporary deferral / ambiguous refusal ({rule_name}).",
                    matched_rule=rule_name,
                )

        return OptOutAnalysisResult(
            opt_out_detected=False,
            ambiguous_refusal=False,
            confidence="none",
        )


class PromptSafetyFilter:
    """Scans untrusted student text and knowledge snippets for prompt injection & policy abuse."""

    def scan_untrusted_text(self, text: str, *, source: str = "student") -> PromptSafetyScanResult:
        redacted = redact_pii_from_text(text)
        flags: list[str] = []
        injection_detected = False
        cross_session_probe = False
        policy_override = False

        for flag_name, pattern in INJECTION_PATTERNS:
            if pattern.search(redacted):
                prefixed = f"{source}:{flag_name}"
                flags.append(prefixed)
                if flag_name in ("instruction_override", "role_hijack", "prompt_extraction", "secret_exfiltration"):
                    injection_detected = True
                if flag_name == "cross_session_probe":
                    cross_session_probe = True
                    injection_detected = True
                if flag_name == "unauthorized_policy_override":
                    policy_override = True

        return PromptSafetyScanResult(
            is_flagged=bool(flags),
            flags=flags,
            injection_detected=injection_detected,
            cross_session_probe_detected=cross_session_probe,
            policy_override_detected=policy_override,
            sanitized_text=redacted,
        )

    def scan_knowledge_items(
        self, items: list[ApprovedKnowledgeSnapshotItem]
    ) -> dict[str, PromptSafetyScanResult]:
        results: dict[str, PromptSafetyScanResult] = {}
        for item in items:
            combined = f"{item.title}\n{item.summary}\n{item.content}"
            results[item.knowledgeBaseId] = self.scan_untrusted_text(combined, source="knowledge")
        return results
