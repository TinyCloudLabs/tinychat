//
//  main.swift
//  exo-cohere-asr
//
//  TinyCloud One's Cohere Transcribe 2.0 helper. The app starts it with a
//  verified model folder and a staged recording, reads JSON lines from stdout
//  (see HelperProtocol.swift) and stops it with SIGTERM. Nothing it writes, to
//  stdout or stderr, carries transcript text except the `completed` line.
//

import CohereASRCore
import Foundation

#if canImport(Darwin)
import Darwin
#endif

/// SIGTERM / SIGINT end the process at once; the kernel frees its Metal and
/// model memory with it.
func installSignalHandlers() {
    _ = signal(SIGTERM) { _ in _exit(143) }
    _ = signal(SIGINT) { _ in _exit(130) }
}

/// Writes all of `data` to a file descriptor, unbuffered.
func writeAll(_ data: Data, to descriptor: Int32) {
    data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
        guard var pointer = raw.baseAddress else { return }
        var remaining = raw.count
        while remaining > 0 {
            let written = write(descriptor, pointer, remaining)
            if written < 0 {
                if errno == EINTR { continue }
                // The app closed the pipe: nobody reads the result.
                _exit(141)
            }
            remaining -= written
            pointer = pointer.advanced(by: written)
        }
    }
}

func emit(_ message: HelperMessage) {
    guard let line = try? message.jsonLine() else { return }
    writeAll(line, to: STDOUT_FILENO)
}

/// A one-line diagnostic for the app's log: a code and a fixed message.
func diagnose(_ error: HelperError) {
    writeAll(Data("exo-cohere-asr: \(error.code)\n".utf8), to: STDERR_FILENO)
}

installSignalHandlers()
let arguments = Array(CommandLine.arguments.dropFirst())
let command: HelperCommand
do {
    command = try HelperCommand.parse(arguments)
} catch let error as HelperError {
    emit(.error(code: error.code, message: error.message))
    diagnose(error)
    exit(64)
} catch {
    exit(64)
}

switch command {
case .selftest:
    let report = HelperSelftest.run(
        metallib: MetallibLocator.locateForCurrentProcess(), metalAvailable: CohereRunner.metalAvailable)
    if let line = try? report.jsonLine() { writeAll(line, to: STDOUT_FILENO) }
    exit(report.ok ? 0 : 1)
case .transcribe(let options):
    MetallibLocator.prepare()
    do {
        let response = try CohereRunner.run(options, emit: emit)
        emit(.completed(response))
        exit(0)
    } catch let error as HelperError {
        emit(.error(code: error.code, message: error.message))
        diagnose(error)
        exit(1)
    } catch {
        let failure = HelperError.transcriptionFailed("Cohere Transcribe stopped unexpectedly")
        emit(.error(code: failure.code, message: failure.message))
        diagnose(failure)
        exit(1)
    }
}
