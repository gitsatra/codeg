import type { VoiceStatus } from "@/lib/voice/types"

const ALL_ROUND = "cohere-transcribe-2-nano-q8"
/** Better at Chinese with English words in it, but slow without a graphics
 *  card. It is also the model that lists Persian (`fa`). */
const CHINESE = "qwen3-asr-0.6b-q8"

/**
 * The id of the model to offer first, for the chosen dictation language (and
 * the language SCode is shown in, `zh-CN`, `en`, …). A model that lists the
 * wanted language wins; otherwise the all-round/Chinese rule applies.
 * `null` only when there is none to choose from.
 */
export function recommendModel(
  status: Pick<VoiceStatus, "gpuExpected" | "models">,
  uiLocale: string,
  language?: string | null
): string | null {
  const forLanguage = language
    ? status.models.find((candidate) => candidate.languages?.includes(language))
        ?.id
    : undefined
  const wanted =
    forLanguage ??
    (status.gpuExpected && /^zh/i.test(uiLocale) ? CHINESE : ALL_ROUND)
  const model =
    status.models.find((candidate) => candidate.id === wanted) ??
    status.models[0]
  return model?.id ?? null
}
