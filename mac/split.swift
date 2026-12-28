// A song into drums, bass and voice: the same steps as js/vocalsep.js and js/vendor/demucs/processor.js, with
// Apple's FFT and the models on the graphics chip. First the voice comes out, then the band is split without it.
import Accelerate
import Foundation

typealias Side = [Float]

// Left and right at once: a complex FFT of left + i·right holds both spectra.
private final class Stereo {
  let n: Int, half: Int, win: [Float]
  private let there: vDSP_DFT_Setup, back: vDSP_DFT_Setup
  init(_ n: Int) {
    self.n = n; half = n / 2
    win = (0 ..< n).map { Float(0.5 - 0.5 * cos(2 * Double.pi * Double($0) / Double(n))) }
    there = vDSP_DFT_zop_CreateSetup(nil, vDSP_Length(n), .FORWARD)!; back = vDSP_DFT_zop_CreateSetup(nil, vDSP_Length(n), .INVERSE)!
  }
  deinit { vDSP_DFT_DestroySetup(there); vDSP_DFT_DestroySetup(back) }

  // Frames `hop` apart. put(frame, bin, left re, left im, right re, right im)
  func spectrum(_ l: Side, _ r: Side, frames: Range<Int>, hop: Int, scale: Float, put: (Int, Int, Float, Float, Float, Float) -> Void) {
    var a = Side(repeating: 0, count: n), b = a, c = a, d = a
    for f in frames {
      l.withUnsafeBufferPointer { vDSP_vmul($0.baseAddress! + f * hop, 1, win, 1, &a, 1, vDSP_Length(n)) }
      r.withUnsafeBufferPointer { vDSP_vmul($0.baseAddress! + f * hop, 1, win, 1, &b, 1, vDSP_Length(n)) }
      vDSP_DFT_Execute(there, a, b, &c, &d)
      let s = scale / 2
      c.withUnsafeBufferPointer { c in d.withUnsafeBufferPointer { d in
        for k in 0 ... half { let m = (n - k) & (n - 1); put(f, k, (c[k] + c[m]) * s, (d[k] - d[m]) * s, (d[k] + d[m]) * s, (c[m] - c[k]) * s) }
      } }
    }
  }
  // Back to sound, added up and divided by the windows that met there.
  func sound(frames: Int, hop: Int, scale: Float, get: (Int, Int) -> (Float, Float, Float, Float)) -> (Side, Side) {
    let len = (frames - 1) * hop + n
    var l = Side(repeating: 0, count: len), r = l, w = l, re = Side(repeating: 0, count: n), im = re, a = re, b = re
    var s = scale / Float(n), sq = Side(repeating: 0, count: n), tiny: Float = 1e-8, big = Float.greatestFiniteMagnitude
    vDSP_vsq(win, 1, &sq, 1, vDSP_Length(n))
    var sw = Side(repeating: 0, count: n); vDSP_vsmul(win, 1, &s, &sw, 1, vDSP_Length(n))
    for f in 0 ..< frames {
      re.withUnsafeMutableBufferPointer { re in im.withUnsafeMutableBufferPointer { im in
        for k in 0 ... half {
          var (lr, li, rr, ri) = get(f, k)
          if k == 0 || k == half { li = 0; ri = 0 }
          re[k] = lr - ri; im[k] = li + rr
          if k > 0, k < half { re[n - k] = lr + ri; im[n - k] = rr - li }
        }
      } }
      vDSP_DFT_Execute(back, re, im, &a, &b)
      l.withUnsafeMutableBufferPointer { let p = $0.baseAddress! + f * hop; vDSP_vma(a, 1, sw, 1, p, 1, p, 1, vDSP_Length(n)) }
      r.withUnsafeMutableBufferPointer { let p = $0.baseAddress! + f * hop; vDSP_vma(b, 1, sw, 1, p, 1, p, 1, vDSP_Length(n)) }
      w.withUnsafeMutableBufferPointer { let p = $0.baseAddress! + f * hop; vDSP_vadd(sq, 1, p, 1, p, 1, vDSP_Length(n)) }
    }
    vDSP_vclip(w, 1, &tiny, &big, &w, 1, vDSP_Length(len))
    return (vDSP.divide(l, w), vDSP.divide(r, w))
  }
}

struct Stopped: Error {}

final class Splitter {
  let voice: () throws -> Model, band: () throws -> Model
  init(voice: @escaping () throws -> Model, band: @escaping () throws -> Model) { self.voice = voice; self.band = band }

  // tell(0...1) gives false when nobody wants the answer any more.
  func split(_ l: Side, _ r: Side, tell: (Float) -> Bool) throws -> [Side] {
    let v = try voice(of: l, r) { tell($0 * 0.35) }
    let b = try band(of: vDSP.subtract(l, v.0), vDSP.subtract(r, v.1)) { tell(0.35 + 0.65 * $0) }
    return b + [v.0, v.1]
  }

  // ---------- the voice: pieces of 11 s, one every 8 s ----------
  private func voice(of l: Side, _ r: Side, tell: (Float) -> Bool) throws -> (Side, Side) {
    let model = try voice(), fft = Stereo(2048), hop = 441, frames = 1100, bins = 1025, piece = (frames - 1) * hop, n = l.count
    var starts = [0]
    while starts.last! + piece < n { starts.append(min(starts.last! + 8 * 44100, n - piece)) }
    let w = (0 ..< piece).map { Float(0.02 + pow(sin(Double.pi * (Double($0) + 0.5) / Double(piece)), 2)) }
    var ol = Side(repeating: 0, count: n), or = ol, sum = ol, spec = Side(repeating: 0, count: 2 * bins * frames * 2)
    for (i, s) in starts.enumerated() {
      try autoreleasepool {                                    // give each piece's memory back at once
        let m = min(piece, n - s)
        // Mirrored at both ends, so the first and last frames are full.
        func cut(_ x: Side) -> Side {
          let p = Side(x[s ..< s + m]) + Side(repeating: 0, count: piece - m)
          return (0 ..< 1024).map { p[1024 - $0] } + p + (0 ..< 1024).map { p[piece - 2 - $0] }
        }
        spec.withUnsafeMutableBufferPointer { q in
          fft.spectrum(cut(l), cut(r), frames: 0 ..< frames, hop: hop, scale: 1) { f, k, a, b, c, d in
            let at = 2 * (2 * k * frames + f); q[at] = a; q[at + 1] = b; q[at + 2 * frames] = c; q[at + 2 * frames + 1] = d
          }
        }
        let mask = try model.run([spec])[0]
        let (a, b) = spec.withUnsafeBufferPointer { q in mask.withUnsafeBufferPointer { m in
          fft.sound(frames: frames, hop: hop, scale: 1) { f, k in
            let x = 2 * (2 * k * frames + f), y = x + 2 * frames
            return (q[x] * m[x] - q[x + 1] * m[x + 1], q[x] * m[x + 1] + q[x + 1] * m[x], q[y] * m[y] - q[y + 1] * m[y + 1], q[y] * m[y + 1] + q[y + 1] * m[y])
          }
        } }
        add(a, from: 1024, times: w, m, to: &ol, at: s); add(b, from: 1024, times: w, m, to: &or, at: s); add(w, from: 0, times: nil, m, to: &sum, at: s)
        if !tell(Float(i + 1) / Float(starts.count)) { throw Stopped() }
      }
    }
    return (vDSP.divide(ol, sum), vDSP.divide(or, sum))
  }

  // ---------- the band: pieces of 7.8 s that overlap by a quarter ----------
  private func band(of l: Side, _ r: Side, tell: (Float) -> Bool) throws -> [Side] {
    let model = try band(), fft = Stereo(4096), hop = 1024, len = 343980, bins = 2048, frames = 336, n = l.count, stride = len * 3 / 4
    let all = max(1, (max(0, n - len) + stride - 1) / stride + 1), pad = 1536, right = pad + frames * hop - len
    var out = Array(repeating: Side(repeating: 0, count: n), count: 4), sum = Side(repeating: 0, count: n), spec = Side(repeating: 0, count: 4 * bins * frames)
    func mirrored(_ x: Side, _ a: Int, _ b: Int) -> Side { (0 ..< a).map { x[min(a - $0, x.count - 1)] } + x + (0 ..< b).map { x[max(0, x.count - 2 - $0)] } }
    for (i, s) in Swift.stride(from: 0, to: n, by: stride).enumerated() {
      try autoreleasepool {                                    // give each piece's memory back at once
        let m = min(len, n - s)
        let a = Side(l[s ..< s + m]) + Side(repeating: 0, count: len - m), b = Side(r[s ..< s + m]) + Side(repeating: 0, count: len - m)
        spec.withUnsafeMutableBufferPointer { q in
          fft.spectrum(mirrored(mirrored(a, pad, right), 2048, 2048), mirrored(mirrored(b, pad, right), 2048, 2048), frames: 2 ..< frames + 2, hop: hop, scale: 1 / 64) { f, k, a, b, c, d in
            if k == bins { return }
            let at = k * frames + f - 2, one = bins * frames; q[at] = a; q[at + one] = b; q[at + 2 * one] = c; q[at + 3 * one] = d
          }
        }
        let y = try model.run([a + b, spec]), half = Float(stride) * 0.5
        let w = (0 ..< m).map { min(min(Float($0) / half, 1), min(Float(m - $0) / half, 1)) }
        // Drums and bass are the first two of its four answers; the others aren't needed. Each comes as a spectrum and as sound.
        var parts = Array(repeating: (Side(), Side()), count: 2)
        parts.withUnsafeMutableBufferPointer { p in
          let p = UncheckedParts(p: p)
          DispatchQueue.concurrentPerform(iterations: 2) { t in
            let one = bins * frames, z = t * 4 * one
            p.p[t] = y[0].withUnsafeBufferPointer { q in
              fft.sound(frames: frames + 4, hop: hop, scale: 64) { f, k in
                if k == bins || f < 2 || f >= frames + 2 { return (0, 0, 0, 0) }
                let at = z + k * frames + f - 2
                return (q[at], q[at + one], q[at + 2 * one], q[at + 3 * one])
              }
            }
          }
        }
        for t in 0 ..< 2 {
          add(parts[t].0, from: 2048 + pad, times: w, m, to: &out[2 * t], at: s); add(parts[t].1, from: 2048 + pad, times: w, m, to: &out[2 * t + 1], at: s)
          add(y[1], from: t * 2 * len, times: w, m, to: &out[2 * t], at: s); add(y[1], from: (t * 2 + 1) * len, times: w, m, to: &out[2 * t + 1], at: s)
        }
        add(w, from: 0, times: nil, m, to: &sum, at: s)
        if !tell(min(1, Float(i + 1) / Float(all))) { throw Stopped() }
      }
    }
    for i in 0 ..< n where sum[i] <= 0 { sum[i] = 1 }
    return out.map { vDSP.divide($0, sum) }
  }

  private func add(_ x: Side, from: Int, times w: Side?, _ n: Int, to y: inout Side, at: Int) {
    x.withUnsafeBufferPointer { x in y.withUnsafeMutableBufferPointer { y in
      let a = x.baseAddress! + from, b = y.baseAddress! + at
      if let w { vDSP_vma(a, 1, w, 1, b, 1, b, 1, vDSP_Length(n)) } else { vDSP_vadd(a, 1, b, 1, b, 1, vDSP_Length(n)) }
    } }
  }
}
private struct UncheckedParts: @unchecked Sendable { let p: UnsafeMutableBufferPointer<(Side, Side)> }
