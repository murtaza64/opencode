import AVFoundation
import Foundation

/// Voice clips for press and talk. The watch records small AAC (it fits one WatchConnectivity
/// message); the host's transcriber takes wav or ogg, so the iPhone converts to 16 kHz mono wav.
public enum VoiceClip {
    /// AAC, 16 kHz mono, about 3 KB a second.
    public static let recordSettings: [String: Any] = [
        AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 16_000, AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 24_000,
    ]
    /// The most WatchConnectivity carries in one message; bigger clips go as a file transfer.
    public static let messageLimit = 60_000

    /// Any clip AVAudioFile reads (m4a, caf, wav) as 16 kHz mono 16-bit little-endian wav.
    public static func wav(from url: URL) throws -> Data {
        let input = try AVAudioFile(forReading: url)
        guard let target = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true),
              let converter = AVAudioConverter(from: input.processingFormat, to: target) else { throw CocoaError(.fileReadCorruptFile) }
        var pcm = Data()
        let chunk: AVAudioFrameCount = 4096
        var done = false
        while true {
            guard let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: chunk) else { break }
            var error: NSError?
            let status = converter.convert(to: out, error: &error) { _, outStatus in
                if done { outStatus.pointee = .endOfStream; return nil }
                guard let buffer = AVAudioPCMBuffer(pcmFormat: input.processingFormat, frameCapacity: chunk) else { outStatus.pointee = .endOfStream; return nil }
                do { try input.read(into: buffer, frameCount: chunk) } catch { done = true; outStatus.pointee = .endOfStream; return nil }
                if buffer.frameLength == 0 { done = true; outStatus.pointee = .endOfStream; return nil }
                outStatus.pointee = .haveData
                return buffer
            }
            if let error { throw error }
            if out.frameLength > 0, let p = out.int16ChannelData { pcm.append(Data(bytes: p[0], count: Int(out.frameLength) * 2)) }
            if status == .endOfStream || status == .error { break }
        }
        return header(dataBytes: pcm.count) + pcm
    }

    public static func wav(from data: Data, extension ext: String) throws -> Data {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("clip-\(UUID().uuidString).\(ext)")
        try data.write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        return try wav(from: url)
    }

    static func header(dataBytes n: Int) -> Data {
        var d = Data()
        func u32(_ v: UInt32) { var x = v.littleEndian; d.append(Data(bytes: &x, count: 4)) }
        func u16(_ v: UInt16) { var x = v.littleEndian; d.append(Data(bytes: &x, count: 2)) }
        d.append(contentsOf: Array("RIFF".utf8)); u32(UInt32(36 + n)); d.append(contentsOf: Array("WAVE".utf8))
        d.append(contentsOf: Array("fmt ".utf8)); u32(16); u16(1); u16(1); u32(16_000); u32(32_000); u16(2); u16(16)
        d.append(contentsOf: Array("data".utf8)); u32(UInt32(n))
        return d
    }

    /// Duration of a 16 kHz mono 16-bit wav, in milliseconds.
    public static func durationMs(wav: Data) -> Int { max(0, (wav.count - 44) / 32) }
}
