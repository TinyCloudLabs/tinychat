//
//  ChannelTranscript.swift
//  CohereASRCore
//
//  Turns Cohere's decoded windows into one channel's `BatchAlternative`.
//  Every window's text is kept: windows the aligner timed give their words'
//  times; the others spread their words evenly over the window, so a stereo
//  transcript still orders each line by when it was said.
//

import Foundation

/// One decoded window, without the MLX model types.
struct DecodedWindow: Equatable, Sendable {
    let text: String
    /// Seconds from the start of the recording.
    let start: Double
    let end: Double
    /// Aligned words, when the window was timed.
    let words: [CohereWord]?
}

enum ChannelTranscript {

    static func alternative(_ windows: [DecodedWindow]) -> BatchAlternative {
        var texts: [String] = []
        var words: [BatchWord] = []
        for window in windows {
            let text = window.text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { continue }
            texts.append(text)
            let timed = (window.words ?? []).compactMap(batchWord)
            words += timed.isEmpty ? spread(text, start: window.start, end: window.end) : timed
        }
        return BatchAlternative(transcript: texts.joined(separator: " "), confidence: 1.0, words: words)
    }

    static func batchWord(_ word: CohereWord) -> BatchWord? {
        let punctuated = word.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !punctuated.isEmpty, word.start.isFinite, word.end.isFinite else { return nil }
        let start = max(0, word.start)
        return BatchWord(
            word: bare(punctuated), start: start, end: max(start, word.end), punctuatedWord: punctuated)
    }

    /// The window's words, one equal share of the window each.
    static func spread(_ text: String, start: Double, end: Double) -> [BatchWord] {
        let parts = text.split(whereSeparator: \.isWhitespace).map(String.init)
        guard !parts.isEmpty else { return [] }
        let from = start.isFinite ? max(0, start) : 0
        let to = end.isFinite ? max(from, end) : from
        let share = (to - from) / Double(parts.count)
        return parts.enumerated().map { index, part in
            BatchWord(
                word: bare(part), start: from + Double(index) * share, end: from + Double(index + 1) * share,
                punctuatedWord: part)
        }
    }

    /// The word without the punctuation around it (the word itself if that
    /// leaves nothing).
    static func bare(_ word: String) -> String {
        let trimmed = word.trimmingCharacters(in: .punctuationCharacters.union(.symbols))
        return trimmed.isEmpty ? word : trimmed
    }
}
