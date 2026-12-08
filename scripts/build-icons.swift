// Rebuild matching favicon and macOS app icons: swift scripts/build-icons.swift
import AppKit
import Foundation

let root = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
let temp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
let iconset = temp.appendingPathComponent("BatonLITE.iconset")
try FileManager.default.createDirectory(at: iconset, withIntermediateDirectories: true)
defer { try? FileManager.default.removeItem(at: temp) }
func png(_ size: Int) -> Data {
    let image = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size,
        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
        colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: image)
    let scale = CGFloat(size) / 1024
    let transform = AffineTransform(scale: scale)
    (transform as NSAffineTransform).concat()
    let rect = NSRect(x: 48, y: 48, width: 928, height: 928)
    let bg = NSBezierPath(roundedRect: rect, xRadius: 208, yRadius: 208)
    NSColor(srgbRed: 0.045, green: 0.10, blue: 0.13, alpha: 1).setFill()
    bg.fill()
    // The exact three-stroke / two-dot mark from public/index.html, inset on the tile.
    let unit: CGFloat = 26
    let origin: CGFloat = 200
    func point(_ x: CGFloat, _ y: CGFloat) -> NSPoint {
        NSPoint(x: origin + x * unit, y: origin + (24 - y) * unit)
    }
    NSColor(srgbRed: 0.46, green: 0.77, blue: 0.98, alpha: 1).setStroke()
    for (x1,y1,x2,y2): (CGFloat,CGFloat,CGFloat,CGFloat) in [(6,18,18,6),(4,13,9,8),(15,16,20,11)] {
        let line = NSBezierPath()
        line.lineWidth = 2.5 * unit
        line.lineCapStyle = .round
        line.move(to: point(x1,y1)); line.line(to: point(x2,y2)); line.stroke()
    }
    for (x,y): (CGFloat,CGFloat) in [(3,21),(21,3)] {
        let c = point(x,y)
        let circle = NSBezierPath(ovalIn: NSRect(x: c.x-unit, y: c.y-unit, width: unit*2, height: unit*2))
        circle.lineWidth = 1.55 * unit
        circle.stroke()
    }
    NSGraphicsContext.restoreGraphicsState()
    return image.representation(using: .png, properties: [:])!
}
for size in [16,32,128,256,512] {
    for factor in [1,2] {
        let suffix = factor == 2 ? "@2x" : ""
        try png(size * factor).write(to: iconset.appendingPathComponent("icon_\(size)x\(size)\(suffix).png"))
    }
}
try png(180).write(to: root.appendingPathComponent("public/apple-touch-icon.png"))
try png(32).write(to: root.appendingPathComponent("public/favicon.png"))
let tool = Process()
tool.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
tool.arguments = ["-c", "icns", iconset.path, "-o", root.appendingPathComponent("BatonLITE.app/Contents/Resources/BatonMark.icns").path]
try tool.run(); tool.waitUntilExit()
if tool.terminationStatus != 0 { exit(tool.terminationStatus) }
