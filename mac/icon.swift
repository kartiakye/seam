// Draws Seam's icon (the logo) at every size a Mac app needs: icon.swift <folder.iconset>
import Cocoa
let dir = CommandLine.arguments[1]
func draw(_ px: Int) -> Data {
  let r = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
  NSGraphicsContext.saveGraphicsState(); NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: r)
  let s = CGFloat(px) / 1024, box = NSRect(x: 100 * s, y: 100 * s, width: 824 * s, height: 824 * s)
  NSBezierPath(roundedRect: box, xRadius: 186 * s, yRadius: 186 * s).addClip()
  NSColor(srgbRed: 1, green: 122 / 255, blue: 69 / 255, alpha: 1).setFill(); box.fill()
  NSColor(srgbRed: 60 / 255, green: 198 / 255, blue: 1, alpha: 1).setFill(); NSRect(x: 512 * s, y: 100 * s, width: 412 * s, height: 824 * s).fill()
  NSGraphicsContext.restoreGraphicsState()
  return r.representation(using: .png, properties: [:])!
}
for n in [16, 32, 128, 256, 512] {
  try! draw(n).write(to: URL(fileURLWithPath: "\(dir)/icon_\(n)x\(n).png"))
  try! draw(n * 2).write(to: URL(fileURLWithPath: "\(dir)/icon_\(n)x\(n)@2x.png"))
}
