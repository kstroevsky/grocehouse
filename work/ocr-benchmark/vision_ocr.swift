import Foundation
import Vision
import ImageIO

let args = CommandLine.arguments
if args.count < 2 {
    fputs("usage: vision_ocr.swift <image>\n", stderr)
    exit(2)
}
let url = URL(fileURLWithPath: args[1]) as CFURL
guard let source = CGImageSourceCreateWithURL(url, nil),
      let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
    fputs("cannot decode image\n", stderr)
    exit(3)
}

let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = true
request.recognitionLanguages = ["de-DE", "en-US"]
request.minimumTextHeight = 0.006
let handler = VNImageRequestHandler(cgImage: image, orientation: .right, options: [:])
do {
    try handler.perform([request])
} catch {
    fputs("Vision error: \(error)\n", stderr)
    exit(4)
}
let observations = request.results ?? []
let sorted = observations.sorted { a, b in
    let ay = a.boundingBox.midY
    let by = b.boundingBox.midY
    if abs(ay - by) > 0.012 { return ay > by }
    return a.boundingBox.minX < b.boundingBox.minX
}
for obs in sorted {
    guard let top = obs.topCandidates(1).first else { continue }
    let b = obs.boundingBox
    print(String(format: "%.4f\t%.4f\t%.4f\t%.4f\t%.3f\t%@", b.minX, b.minY, b.width, b.height, top.confidence, top.string))
}
