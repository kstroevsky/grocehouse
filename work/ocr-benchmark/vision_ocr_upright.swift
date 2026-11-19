import Foundation
import Vision
import ImageIO
let args = CommandLine.arguments
let url = URL(fileURLWithPath: args[1]) as CFURL
guard let src = CGImageSourceCreateWithURL(url,nil), let image = CGImageSourceCreateImageAtIndex(src,0,nil) else { exit(2) }
let req = VNRecognizeTextRequest(); req.recognitionLevel = .accurate; req.usesLanguageCorrection = false; req.recognitionLanguages=["de-DE","en-US"]; req.minimumTextHeight=0.008
try VNImageRequestHandler(cgImage:image, orientation:.up, options:[:]).perform([req])
for o in (req.results ?? []).sorted(by: { $0.boundingBox.midY > $1.boundingBox.midY }) { if let c=o.topCandidates(1).first { print(String(format:"%.4f\t%.4f\t%.3f\t%@",o.boundingBox.minX,o.boundingBox.minY,c.confidence,c.string)) } }
