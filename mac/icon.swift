import AppKit

// INFO: Draws the app icon and the menu bar image as PNG files: icon.swift <iconset folder> <menu bar folder>.
let background = NSColor(red: 0.133, green: 0.145, blue: 0.165, alpha: 1)
let teal = NSColor(red: 0.302, green: 0.675, blue: 0.698, alpha: 1)
let orange = NSColor(red: 0.878, green: 0.482, blue: 0.271, alpha: 1)

func drawPNG(pixels: Int, to path: URL, _ draw: (CGFloat) -> Void) throws {
  let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels, bitsPerSample: 8, samplesPerPixel: 4,
                                hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
  NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
  draw(CGFloat(pixels))
  try bitmap.representation(using: .png, properties: [:])!.write(to: path)
}

/// INFO: The chat bubble with ">" cut out of it, in a square with the given corner and side.
func drawBubble(x: CGFloat, y: CGFloat, side: CGFloat, color: NSColor, cut: CGFloat) {
  let point = { (px: CGFloat, py: CGFloat) in NSPoint(x: x + px * side, y: y + py * side) }
  let bubble = NSBezierPath(roundedRect: NSRect(x: x, y: y + side * 0.2, width: side, height: side * 0.76), xRadius: side * 0.22, yRadius: side * 0.22)
  let tail = NSBezierPath()
  tail.move(to: point(0.17, 0.32))
  tail.line(to: point(0.17, 0.02))
  tail.line(to: point(0.5, 0.24))
  tail.close()
  let prompt = NSBezierPath()
  prompt.move(to: point(0.38, 0.76))
  prompt.line(to: point(0.62, 0.58))
  prompt.line(to: point(0.38, 0.4))
  prompt.lineWidth = side * cut
  prompt.lineCapStyle = .round
  prompt.lineJoinStyle = .round
  color.setFill()
  bubble.fill()
  tail.fill()
  NSGraphicsContext.current!.compositingOperation = .destinationOut
  prompt.stroke()
  NSGraphicsContext.current!.compositingOperation = .sourceOver
}

let folders = CommandLine.arguments.dropFirst().map { URL(fileURLWithPath: $0) }
for size in [16, 32, 128, 256, 512] {
  for scale in [1, 2] {
    let isSmall = size <= 32
    let name = scale == 1 ? "icon_\(size)x\(size).png" : "icon_\(size)x\(size)@2x.png"
    try drawPNG(pixels: size * scale, to: folders[0].appendingPathComponent(name)) { side in
      let margin = side * (isSmall ? 0.04 : 0.1), plate = side - 2 * margin
      // REASON: The ">" is a hole in the bubble, so the bubble comes first and the plate is drawn behind it.
      let bubble = plate * (isSmall ? 0.7 : 0.58)
      drawBubble(x: (side - bubble) / 2, y: (side - bubble) / 2, side: bubble, color: teal, cut: isSmall ? 0.16 : 0.12)
      NSGraphicsContext.current!.compositingOperation = .destinationOver
      background.setFill()
      NSBezierPath(roundedRect: NSRect(x: margin, y: margin, width: plate, height: plate), xRadius: plate * 0.225, yRadius: plate * 0.225).fill()
      NSGraphicsContext.current!.compositingOperation = .sourceOver
      guard !isSmall else { return }
      orange.setFill()
      let dot = plate * 0.13
      NSBezierPath(ovalIn: NSRect(x: margin + plate * 0.79, y: margin + plate * 0.79, width: dot, height: dot)).fill()
    }
  }
}
for (pixels, name) in [(18, "MenuBar.png"), (36, "MenuBar@2x.png")] {
  try drawPNG(pixels: pixels, to: folders[1].appendingPathComponent(name)) { side in
    drawBubble(x: side * 0.08, y: side * 0.08, side: side * 0.84, color: .black, cut: 0.14)
  }
}
