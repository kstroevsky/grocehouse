import Foundation
import Vision
import ImageIO
let url = URL(fileURLWithPath: CommandLine.arguments[1]) as CFURL
guard let src = CGImageSourceCreateWithURL(url,nil), let image = CGImageSourceCreateImageAtIndex(src,0,nil) else { exit(2) }
let req = VNRecognizeTextRequest(); req.recognitionLevel = .accurate; req.usesLanguageCorrection = true; req.recognitionLanguages=["de-DE","en-US"]; req.minimumTextHeight=0.006
try VNImageRequestHandler(cgImage:image, orientation:.up, options:[:]).perform([req])
for o in req.results ?? [] {
  let cands=o.topCandidates(5)
  if cands.contains(where: { $0.string.range(of:"6",options:.caseInsensitive) != nil || $0.string.range(of:"Summe",options:.caseInsensitive) != nil }) {
    print(String(format:"BOX %.4f %.4f %.4f %.4f",o.boundingBox.minX,o.boundingBox.minY,o.boundingBox.width,o.boundingBox.height))
    for c in cands { print(String(format:"  %.3f %@", c.confidence, c.string)) }
  }
}
