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

func makeRequest() -> VNRecognizeTextRequest {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    request.recognitionLanguages = ["de-DE", "en-US"]
    request.minimumTextHeight = 0.006
    return request
}

func containsText(_ observation: VNRecognizedTextObservation, matching pattern: String) -> Bool {
    observation.topCandidates(3).contains { candidate in
        candidate.string.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil
    }
}

func isCompleteMoneyAmount(_ text: String) -> Bool {
    let normalized = text.uppercased()
        .replacingOccurrences(of: "EUR", with: "")
        .replacingOccurrences(of: "€", with: "")
        .filter { !$0.isWhitespace }
    let pattern = #"^\d+(?:[,.]\d{2})$|^\d{1,3}(?:\.\d{3})+,\d{2}$|^\d{1,3}(?:,\d{3})+\.\d{2}$"#
    return normalized.range(of: pattern, options: .regularExpression) != nil
}

func totalRecoveryRegion(for label: VNRecognizedTextObservation) -> CGRect? {
    let box = label.boundingBox
    let minX = max(0, box.maxX + box.width * 0.2)
    let maxX = min(1, box.maxX + box.width * 7.0)
    let minY = max(0, box.midY - box.height * 0.6)
    let height = max(0.035, box.height * 1.3)
    let maxY = min(1, minY + height)
    guard maxX > minX && maxY > minY else {
        return nil
    }
    return CGRect(x: minX, y: minY, width: maxX - minX, height: maxY - minY)
}

func observationPayload(
    _ observation: VNRecognizedTextObservation,
    in region: CGRect? = nil
) -> [String: Any] {
    let candidates = observation.topCandidates(3)
    let top = candidates.first
    let localBox = observation.boundingBox
    // Vision reports ROI observations in ROI-local normalized coordinates.
    let box = region.map { region in
        CGRect(
            x: region.minX + localBox.minX * region.width,
            y: region.minY + localBox.minY * region.height,
            width: localBox.width * region.width,
            height: localBox.height * region.height
        )
    } ?? localBox
    return [
        "text": top?.string ?? "",
        "confidence": top?.confidence ?? 0,
        "alternatives": candidates.map { $0.string },
        "totalRecovery": region != nil,
        "x": box.minX,
        "y": box.minY,
        "width": box.width,
        "height": box.height,
    ]
}

let request = makeRequest()
do {
    try VNImageRequestHandler(cgImage: image, orientation: orientation, options: [:]).perform([request])
} catch {
    fputs("Vision OCR failed: \(error)\n", stderr)
    exit(4)
}

let fullObservations = request.results ?? []
var observations = fullObservations.map { observationPayload($0) }

if let totalLabel = fullObservations.first(where: { containsText($0, matching: #"\bsumme\b"#) }),
   let region = totalRecoveryRegion(for: totalLabel) {
    let roiRequest = makeRequest()
    roiRequest.usesLanguageCorrection = false
    roiRequest.recognitionLanguages = ["de-DE"]
    roiRequest.minimumTextHeight = 0.003
    roiRequest.regionOfInterest = region
    do {
        try VNImageRequestHandler(cgImage: image, orientation: orientation, options: [:]).perform([roiRequest])
        let labelBox = totalLabel.boundingBox
        let maxVerticalDistance = max(0.015, labelBox.height * 0.75)
        let recoveredTotals = (roiRequest.results ?? []).compactMap { observation -> (payload: [String: Any], distance: CGFloat)? in
            guard let recognized = observation.topCandidates(3).first(where: { isCompleteMoneyAmount($0.string) }) else {
                return nil
            }
            let localBox = observation.boundingBox
            let globalBox = CGRect(
                x: region.minX + localBox.minX * region.width,
                y: region.minY + localBox.minY * region.height,
                width: localBox.width * region.width,
                height: localBox.height * region.height
            )
            let distance = abs(globalBox.midY - labelBox.midY)
            guard globalBox.minX > labelBox.maxX && distance <= maxVerticalDistance else {
                return nil
            }
            var payload = observationPayload(observation, in: region)
            payload["text"] = recognized.string
            payload["confidence"] = recognized.confidence
            return (payload, distance)
        }

        if let recoveredTotal = recoveredTotals.min(by: { $0.distance < $1.distance }) {
            observations.removeAll { existing in
                guard
                    let text = existing["text"] as? String,
                    let x = existing["x"] as? CGFloat,
                    let y = existing["y"] as? CGFloat,
                    let width = existing["width"] as? CGFloat,
                    let height = existing["height"] as? CGFloat
                else {
                    return false
                }
                let normalized = text.uppercased()
                    .replacingOccurrences(of: "EUR", with: "")
                    .replacingOccurrences(of: "€", with: "")
                    .filter { !$0.isWhitespace }
                guard
                    normalized.rangeOfCharacter(from: .decimalDigits) != nil,
                    normalized.rangeOfCharacter(from: .letters) == nil
                else {
                    return false
                }
                let box = CGRect(x: x, y: y, width: width, height: height)
                return box.minX > labelBox.maxX
                    && abs(box.midY - labelBox.midY) <= maxVerticalDistance
            }
            observations.append(recoveredTotal.payload)
        }
    } catch {
        fputs("Printed-total ROI OCR failed: \(error)\n", stderr)
    }
}

let result: [String: Any] = [
    "capturedAt": capturedAt as Any,
    "observations": observations,
]

let data = try JSONSerialization.data(withJSONObject: result, options: [])
FileHandle.standardOutput.write(data)
