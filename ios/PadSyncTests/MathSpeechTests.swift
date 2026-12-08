import Testing
@testable import padSync

/// Maths read aloud (plan 13.1): VoiceOver hears a card's formulas in words, not nothing.
@MainActor
struct MathSpeechTests {
    @Test func commonMathsIsReadInWords() {
        #expect(MathSpeech.words(#"a \sim b \Rightarrow b \sim a"#).trimmingCharacters(in: .whitespaces) == "a is related to b implies b is related to a")
        #expect(MathSpeech.words(#"x \in \mathbb{R}"#).trimmingCharacters(in: .whitespaces) == "x in R")
        #expect(MathSpeech.words(#"\infty"#).trimmingCharacters(in: .whitespaces) == "infinity")
    }

    @Test func aRunWithMathsSpellsItOut() {
        #expect(InlineText.spoken("reflexive: $a \\sim a$.") == "reflexive:  a is related to a .")
    }
}
