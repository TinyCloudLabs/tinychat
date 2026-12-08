import Foundation

/// The decode loop the downloaded models share: a note's audio is read a window at a time
/// (`StreamingAudioWindows`), `checkpoint` runs before every window (capture, cancel, the app leaving the
/// foreground, a model change: each throws to stop), and each window's text becomes one phrase over the
/// window's audio. Progress is reported only when its whole percent moves.
enum WindowedTranscription {
    static func run(url: URL, windowSamples: Int, searchSamples: Int,
                    checkpoint: () throws -> Void,
                    decode: (AudioWindow) throws -> String,
                    onProgress: (Int, Int) -> Void,
                    onSegment: (Int) -> Void) throws -> [SpeechPhrase] {
        let windows = try StreamingAudioWindows(url: url, windowSamples: windowSamples, searchSamples: searchSamples)
        let rate = StreamingAudioWindows.sampleRate
        var phrases: [SpeechPhrase] = []
        var windowsDone = 0
        var lastPercent = -1
        while true {
            try checkpoint()
            guard let window = try windows.next() else { break }
            let text = try decode(window).trimmingCharacters(in: .whitespacesAndNewlines)
            windowsDone += 1
            let endSeconds = Double(window.end) / rate
            if !text.isEmpty {
                phrases.append(SpeechPhrase(text: text, startSeconds: Double(window.start) / rate, endSeconds: endSeconds))
                onSegment(phrases.count)
            }
            let percent = SpeechTranscript.percent(recognizedSeconds: endSeconds, durationSeconds: windows.durationSeconds)
            if percent > lastPercent {
                lastPercent = percent
                onProgress(percent, windowsDone)
            }
        }
        return phrases
    }

    /// The transcript object for a note decoded by a downloaded model. Times are whole milliseconds
    /// (`SpeechTranscript.segments`); the models detect the language themselves, so none is recorded.
    static func transcript(id: String, engine: String, model: String, phrases: [SpeechPhrase]) -> [String: Any] {
        let segments = SpeechTranscript.segments(phrases)
        return [
            "version": 2, "noteId": id, "transcriber": "on-device", "rev": 1,
            "engine": engine, "model": model, "language": NSNull(),
            "outcome": segments.isEmpty ? "no_speech" : "transcribed", "diarized": false,
            "segments": segments, "createdAt": ISO8601DateFormatter().string(from: Date()),
        ]
    }
}
