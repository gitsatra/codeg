import { describe, expect, it } from "vitest"

import type { VoiceModel } from "@/lib/voice/types"

import { recommendModel } from "./recommend-model"

const NANO = "cohere-transcribe-2-nano-q8"
const QWEN = "qwen3-asr-0.6b-q8"

const models = [
  { id: QWEN, languages: ["en", "fa", "zh"] },
  { id: NANO, languages: ["en"] },
  { id: "sense-voice", languages: ["en"] },
].map((model) => model as unknown as VoiceModel)

describe("recommendModel", () => {
  it.each([
    ["zh-CN", true, QWEN],
    ["zh-TW", true, QWEN],
    // Too slow without a graphics card.
    ["zh-CN", false, NANO],
    ["en", true, NANO],
    ["ja", false, NANO],
  ])("%s, graphics card: %s", (locale, gpuExpected, id) => {
    expect(recommendModel({ gpuExpected, models }, locale)).toBe(id)
  })

  it("picks the model that lists the chosen language, Persian by default", () => {
    // Qwen lists Persian, so it wins even without a graphics card and on an
    // English UI.
    expect(recommendModel({ gpuExpected: false, models }, "en", "fa")).toBe(
      QWEN
    )
    // Without a model that lists it, the usual rule applies.
    const noPersian = [models[1], models[2]]
    expect(
      recommendModel({ gpuExpected: false, models: noPersian }, "en", "fa")
    ).toBe(NANO)
  })

  it("takes the first there is when the wanted one is not offered", () => {
    const status = { gpuExpected: false, models: [models[2]] }
    expect(recommendModel(status, "en")).toBe("sense-voice")
    expect(recommendModel({ gpuExpected: false, models: [] }, "en")).toBeNull()
  })
})
