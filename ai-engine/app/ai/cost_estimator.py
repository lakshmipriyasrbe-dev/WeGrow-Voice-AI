from dataclasses import dataclass

# Baseline rates from approved Section 15 architecture (estimation only, never a billing guarantee).
INR_PER_USD_BASELINE = 85.0


@dataclass(frozen=True)
class ModelPricingBaseline:
    input_per_million_usd: float
    cached_input_per_million_usd: float
    output_per_million_usd: float


MODEL_PRICING_BASELINES: dict[str, ModelPricingBaseline] = {
    "gpt-5.4-mini": ModelPricingBaseline(
        input_per_million_usd=0.75,
        cached_input_per_million_usd=0.075,
        output_per_million_usd=4.50,
    ),
}


@dataclass(frozen=True)
class CostEstimate:
    estimated_usd: float
    estimated_inr: float


def estimate_turn_cost(
    *,
    model: str,
    input_tokens: int | None,
    cached_input_tokens: int | None,
    output_tokens: int | None,
    usage_available: bool,
) -> CostEstimate | None:
    """
    Estimate baseline LLM turn cost when usage metadata is explicitly available.
    Returns None if usage was not reported or the model has no configured baseline.
    """
    if not usage_available or input_tokens is None or output_tokens is None:
        return None

    baseline = MODEL_PRICING_BASELINES.get(str(model or "").strip().lower())
    if baseline is None:
        return None

    cached = max(0, min(cached_input_tokens or 0, input_tokens))
    uncached = max(0, input_tokens - cached)

    usd = (
        (uncached * baseline.input_per_million_usd)
        + (cached * baseline.cached_input_per_million_usd)
        + (output_tokens * baseline.output_per_million_usd)
    ) / 1_000_000.0
    inr = usd * INR_PER_USD_BASELINE
    return CostEstimate(estimated_usd=round(usd, 8), estimated_inr=round(inr, 6))
