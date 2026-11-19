import Foundation
import ImageIO
import Vision

guard CommandLine.arguments.count >= 2 else {
    fputs("usage: vision_ocr.swift <image>\n", stderr)
    exit(2)
}

let imageURL = URL(fileURLWithPath: CommandLine.arguments[1]) as CFURL
guard
    let source = CGImageSourceCreateWithURL(imageURL, nil),
    let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
else {
    fputs("cannot decode image\n", stderr)
    exit(3)
}

let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
let orientationRaw = (properties?[kCGImagePropertyOrientation] as? NSNumber)?.uint32Value ?? 1
let orientation = CGImagePropertyOrientation(rawValue: orientationRaw) ?? .up
let tiff = properties?[kCGImagePropertyTIFFDictionary] as? [CFString: Any]
let capturedAt = tiff?[kCGImagePropertyTIFFDateTime] as? String

let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = true
request.recognitionLanguages = ["de-DE", "en-US"]
request.minimumTextHeight = 0.006

do {
    try VNImageRequestHandler(cgImage: image, orientation: orientation, options: [:]).perform([request])
} catch {
    fputs("Vision OCR failed: \(error)\n", stderr)
    exit(4)
}

let observations: [[String: Any]] = (request.results ?? []).map { observation in
    let candidates = observation.topCandidates(3)
    let top = candidates.first
    return [
        "text": top?.string ?? "",
        "confidence": top?.confidence ?? 0,
        "alternatives": candidates.map { $0.string },
        "x": observation.boundingBox.minX,
        "y": observation.boundingBox.minY,
        "width": observation.boundingBox.width,
        "height": observation.boundingBox.height,
    ]
}

let result: [String: Any] = [
    "capturedAt": capturedAt as Any,
    "observations": observations,
]

let data = try JSONSerialization.data(withJSONObject: result, options: [])
FileHandle.standardOutput.write(data)
