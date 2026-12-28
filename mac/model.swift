// Runs Seam's two stem models (ONNX files) on the Mac's graphics chip with Apple's own MPSGraph, in place of
// ONNX Runtime Web: the same models and the same sums, in less time and memory. It knows the operations
// those two models are made of, all with fixed sizes, and refuses anything else.
import Foundation
import Metal
import MetalPerformanceShadersGraph

struct ModelError: Error, CustomStringConvertible { let description: String; init(_ d: String) { description = d } }

// ---------- reading the file ----------
// Just enough of the protobuf format: each field is a number, or a piece of the file.
private struct Reader {
  let d: Data; var i: Int; let end: Int
  init(_ d: Data) { self.d = d; i = d.startIndex; end = d.endIndex }
  mutating func varint() throws -> UInt64 {
    var r: UInt64 = 0, s: UInt64 = 0
    while i < end, s < 64 { let b = d[i]; i += 1; r |= UInt64(b & 127) << s; s += 7; if b < 128 { return r } }
    throw ModelError("the model file is damaged")
  }
  mutating func next() throws -> (Int, UInt64, Data)? {
    guard i < end else { return nil }
    let t = try varint(), f = Int(t >> 3), n: Int
    switch t & 7 { case 0: return (f, try varint(), Data()); case 1: n = 8; case 2: n = Int(try varint()); case 5: n = 4; default: throw ModelError("the model file is damaged") }
    guard n >= 0, n <= end - i else { throw ModelError("the model file is damaged") }
    defer { i += n }
    return (f, 0, d[i ..< i + n])
  }
}
private func each(_ d: Data, _ f: (Int, UInt64, Data) throws -> Void) throws { var r = Reader(d); while let (k, v, p) = try r.next() { try f(k, v, p) } }
private func text(_ d: Data) -> String { String(decoding: d, as: UTF8.self) }
private func ints(_ v: UInt64, _ p: Data, _ into: inout [Int]) throws { if p.isEmpty { into.append(Int(truncatingIfNeeded: v)) } else { var r = Reader(p); while r.i < r.end { into.append(Int(truncatingIfNeeded: try r.varint())) } } }

private struct Weights { var shape: [Int] = [], type = 0, data = Data() }
private struct Node { var op = "", ins: [String] = [], outs: [String] = [], i: [String: [Int]] = [:], f: [String: Float] = [:]
  func int(_ k: String, _ d: Int) -> Int { i[k]?.first ?? d } }

private func weights(_ d: Data, _ outside: Data?) throws -> (String, Weights) {
  var w = Weights(), name = "", whole = [Int](), floats = Data(), place: [String: Int] = [:]
  try each(d) { f, v, p in
    switch f {
    case 1: try ints(v, p, &w.shape)
    case 2: w.type = Int(v)
    case 4: floats.append(p)
    case 5, 7: try ints(v, p, &whole)
    case 8: name = text(p)
    case 9: w.data = p
    case 13: var k = "", x = ""; try each(p) { if $0 == 1 { k = text($2) } else if $0 == 2 { x = text($2) } }; place[k] = Int(x)
    default: break
    }
  }
  if let n = place["length"] {
    let at = place["offset"] ?? 0
    guard let o = outside, at >= 0, n >= 0, at + n <= o.count else { throw ModelError("the model's data file is incomplete") }
    w.data = o[o.startIndex + at ..< o.startIndex + at + n]
  } else if !floats.isEmpty { w.data = floats }
  else if !whole.isEmpty { w.data = w.type == 7 ? whole.withUnsafeBytes { Data($0) } : whole.map { UInt16(truncatingIfNeeded: $0) }.withUnsafeBytes { Data($0) } }
  let size = [1: 4, 7: 8, 10: 2][w.type] ?? 0
  guard size > 0, w.data.count == w.shape.reduce(size, *) else { throw ModelError("can't read \(name) in the model") }
  return (name, w)
}

// ---------- the model ----------
final class Model {
  let inputs: [String], outputs: [String], sizes: [String: [Int]]
  private let device: MTLDevice, queue: MTLCommandQueue

  init(_ file: URL, data: URL? = nil) throws {
    guard let dev = MTLCreateSystemDefaultDevice(), let q = dev.makeCommandQueue() else { throw ModelError("no graphics chip") }
    device = dev; queue = q
    let outside = try data.map { try Data(contentsOf: $0, options: .alwaysMapped) }
    var nodes: [Node] = [], consts: [String: Weights] = [:], ins: [(String, [Int])] = [], outs: [(String, [Int])] = []
    func port(_ d: Data) throws -> (String, [Int]) {
      var n = "", s: [Int] = []
      try each(d) { f, _, p in
        if f == 1 { n = text(p) }
        if f == 2 { try each(p) { f, _, tensor in if f == 1 { try each(tensor) { f, _, shape in if f == 2 { try each(shape) { f, _, dim in if f == 1 { try each(dim) { f, v, _ in if f == 1 { s.append(Int(v)) } } } } } } } } }
      }
      return (n, s)
    }
    try each(try Data(contentsOf: file, options: .alwaysMapped)) { f, _, g in
      guard f == 7 else { return }
      try each(g) { f, _, p in
        switch f {
        case 1:
          var n = Node()
          try each(p) { f, _, p in
            switch f {
            case 1: n.ins.append(text(p)); case 2: n.outs.append(text(p)); case 4: n.op = text(p)
            case 5:
              var k = "", i: [Int] = []
              try each(p) { f, v, p in
                if f == 1 { k = text(p) } else if f == 2 { n.f[k] = p.withUnsafeBytes { $0.loadUnaligned(as: Float.self) } } else if f == 3 || f == 8 { try ints(v, p, &i) }
                else if f == 4 { if ["NOTSET", "none"].contains(text(p)) == false { throw ModelError("\(n.op): \(k) = \(text(p)) isn't supported") } }
              }
              if !i.isEmpty { n.i[k] = i }
            default: break
            }
          }
          nodes.append(n)
        case 5: let (n, w) = try weights(p, outside); consts[n] = w
        case 11: ins.append(try port(p))
        case 12: outs.append(try port(p))
        default: break
        }
      }
    }
    // In stretches of a few hundred operations, each cut where the fewest values pass: Apple's library takes
    // more than a minute to prepare the whole voice model at once, and a moment for all its stretches.
    var last: [String: Int] = [:]
    for (i, n) in nodes.enumerated() { for x in n.ins where consts[x] == nil { last[x] = i } }
    for (n, _) in outs { last[n] = nodes.count }
    var alive = Set(ins.map { $0.0 }), passing: [Int] = []           // how many values are still needed after each operation
    for (i, n) in nodes.enumerated() { alive.formUnion(n.outs.filter { last[$0] != nil }); alive = alive.filter { last[$0]! > i }; passing.append(alive.count) }
    var cuts = [0]
    while nodes.count - cuts.last! > 2 * STRETCH { let a = cuts.last! + STRETCH; cuts.append((a ..< a + STRETCH).min { passing[$0] < passing[$1] }! + 1) }
    cuts.append(nodes.count)

    var known: [String: (shape: [NSNumber], type: MPSDataType)] = [:], parts: [Part] = []
    for (n, s) in ins { known[n] = (s.map { $0 as NSNumber }, .float32) }
    for (from, till) in zip(cuts, cuts.dropFirst()) {
      let b = Builder(consts), some = nodes[from ..< till], new = Set(some.flatMap { $0.outs })
      var feeds: [MPSGraphTensor: MPSGraphShapedType] = [:], names: [(MPSGraphTensor, String)] = []
      for n in Set(some.flatMap { $0.ins }).subtracting(new).sorted() {
        guard let k = known[n] else { continue }
        let t = b.g.placeholder(shape: k.shape, dataType: k.type, name: nil)
        b.made[n] = t; feeds[t] = MPSGraphShapedType(shape: k.shape, dataType: k.type); names.append((t, n))
      }
      for n in some { try b.add(n) }
      let wanted = new.filter { (last[$0] ?? -1) >= till }.sorted()
      let targets = try wanted.map { n in let t = try b.tensor(n); return outs.contains { $0.0 == n } ? b.to(t, .float32) : t }   // out in float32, whatever the model counts in
      for (n, t) in zip(wanted, targets) { known[n] = (t.shape!, t.dataType) }
      let how = MPSGraphCompilationDescriptor(); how.optimizationLevel = .level0   // graphics chip only: planning for the Neural Engine takes long too
      let exe = b.g.compile(with: MPSGraphDevice(mtlDevice: dev), feeds: feeds, targetTensors: targets, targetOperations: nil, compilationDescriptor: how)
      let order = (exe.feedTensors ?? []).map { t in names.first { $0.0 === t }!.1 }
      parts.append(Part(exe: exe, ins: order, outs: wanted, over: order.filter { last[$0]! < till }))
    }
    self.parts = parts
    inputs = ins.map { $0.0 }; outputs = outs.map { $0.0 }; sizes = Dictionary(uniqueKeysWithValues: ins + outs)
  }
  private struct Part { let exe: MPSGraphExecutable, ins: [String], outs: [String], over: [String] }   // over: not needed after it
  private let parts: [Part]

  // The inputs in the order of `inputs`, and the answers in the order of `outputs`.
  func run(_ x: [[Float]]) throws -> [[Float]] {
    guard x.map({ $0.count }) == inputs.map({ sizes[$0]!.reduce(1, *) }) else { throw ModelError("the input has the wrong size") }
    var have: [String: MPSGraphTensorData] = [:]
    for (n, d) in zip(inputs, x) {
      guard let m = device.makeBuffer(bytes: d, length: d.count * 4, options: .storageModeShared) else { throw ModelError("not enough memory") }
      have[n] = MPSGraphTensorData(m, shape: sizes[n]!.map { $0 as NSNumber }, dataType: .float32)
    }
    for p in parts {
      autoreleasepool {
        for (n, t) in zip(p.outs, p.exe.run(with: queue, inputs: p.ins.map { have[$0]! }, results: nil, executionDescriptor: nil)) { have[n] = t }
        for n in p.over { have[n] = nil }
      }
    }
    return outputs.map { n in
      [Float](unsafeUninitializedCapacity: sizes[n]!.reduce(1, *)) { p, count in have[n]!.mpsndarray().readBytes(p.baseAddress!, strideBytes: nil); count = p.count }
    }
  }
}
private let STRETCH = 150

// ---------- one operation after the other ----------
private final class Builder {
  let g = MPSGraph(), consts: [String: Weights]
  var made: [String: MPSGraphTensor] = [:]
  init(_ c: [String: Weights]) { consts = c }

  func tensor(_ n: String) throws -> MPSGraphTensor {
    if let t = made[n] { return t }
    guard let w = consts[n] else { throw ModelError("\(n) is missing in the model") }
    let type: MPSDataType = w.type == 1 ? .float32 : w.type == 10 ? .float16 : .int32
    let d = w.type == 7 ? list(w).map { Int32(clamping: $0) }.withUnsafeBytes { Data($0) } : Data(w.data)
    let t = g.constant(d, shape: (w.shape.isEmpty ? [1] : w.shape).map { $0 as NSNumber }, dataType: type)
    made[n] = t
    return t
  }
  func list(_ w: Weights) -> [Int] { w.data.withUnsafeBytes { p in (0 ..< p.count / 8).map { Int(p.loadUnaligned(fromByteOffset: $0 * 8, as: Int64.self)) } } }
  func size(_ t: MPSGraphTensor) -> [Int] { t.shape!.map { $0.intValue } }
  func to(_ t: MPSGraphTensor, _ k: MPSDataType) -> MPSGraphTensor { t.dataType == k ? t : g.cast(t, to: k, name: nil) }
  func shape(_ t: MPSGraphTensor, _ s: [Int]) -> MPSGraphTensor { g.reshape(t, shape: s.map { $0 as NSNumber }, name: nil) }
  func turn(_ t: MPSGraphTensor, _ p: [Int]) -> MPSGraphTensor { g.transpose(t, permutation: p.map { $0 as NSNumber }, name: nil) }
  func num(_ x: Double, _ k: MPSDataType) -> MPSGraphTensor { g.constant(x, dataType: k) }
  func every2nd(_ t: MPSGraphTensor, _ from: Int) -> MPSGraphTensor {
    let s = size(t); var a = s.map { _ in 0 }, st = s.map { _ in 1 }; a[s.count - 1] = from; st[s.count - 1] = 2
    return g.sliceTensor(t, starts: a.map { $0 as NSNumber }, ends: s.map { $0 as NSNumber }, strides: st.map { $0 as NSNumber }, name: nil)
  }

  func add(_ n: Node) throws {
    func has(_ i: Int) -> Bool { i < n.ins.count && !n.ins[i].isEmpty }
    func x(_ i: Int) throws -> MPSGraphTensor { guard has(i) else { throw ModelError("\(n.op): an input is missing") }; return try tensor(n.ins[i]) }
    func nums(_ i: Int) throws -> [Int]? { guard has(i) else { return nil }; guard let w = consts[n.ins[i]], w.type == 7 else { throw ModelError("\(n.op): sizes that change aren't supported") }; return list(w) }
    func axis(_ d: Int, _ rank: Int) -> Int { let a = n.int("axis", d); return a < 0 ? a + rank : a }
    func out(_ t: MPSGraphTensor) { made[n.outs[0]] = t }
    let eps = Double(n.f["epsilon"] ?? 1e-5)

    switch n.op {
    case "Add": out(g.addition(try x(0), try x(1), name: nil))
    case "Sub": out(g.subtraction(try x(0), try x(1), name: nil))
    case "Mul": out(g.multiplication(try x(0), try x(1), name: nil))
    case "Div": out(g.division(try x(0), try x(1), name: nil))
    case "MatMul": out(g.matrixMultiplication(primary: try x(0), secondary: try x(1), name: nil))
    case "Tanh": out(g.tanh(with: try x(0), name: nil))
    case "Sigmoid": out(g.sigmoid(with: try x(0), name: nil))
    case "Sin": out(g.sin(with: try x(0), name: nil))
    case "Cos": out(g.cos(with: try x(0), name: nil))
    case "Sqrt": out(g.squareRoot(with: try x(0), name: nil))
    case "Erf": out(g.erf(with: try x(0), name: nil))
    case "Gelu":
      let a = try x(0), k = a.dataType, e = g.erf(with: g.multiplication(a, num(0.5.squareRoot(), k), name: nil), name: nil)
      out(g.multiplication(g.multiplication(a, num(0.5, k), name: nil), g.addition(e, num(1, k), name: nil), name: nil))
    case "Softmax": let a = try x(0); out(g.softMax(with: a, axis: axis(-1, size(a).count), name: nil))
    case "Cast":
      guard let k: MPSDataType = [1: .float32, 10: .float16][n.int("to", 0)] else { throw ModelError("Cast to \(n.int("to", 0)) isn't supported") }
      out(to(try x(0), k))
    case "Transpose": let a = try x(0); out(turn(a, n.i["perm"] ?? Array((0 ..< size(a).count).reversed())))
    case "Reshape":
      let a = try x(0), s = size(a); var r = try nums(1)!
      if n.int("allowzero", 0) == 0 { r = r.enumerated().map { $1 == 0 ? s[$0] : $1 } }
      if let j = r.firstIndex(of: -1) { r[j] = s.reduce(1, *) / r.filter { $0 != -1 }.reduce(1, *) }
      out(shape(a, r))
    case "Unsqueeze":
      let a = try x(0); var s = size(a); let ax = try nums(1)!, r = s.count + ax.count
      for j in ax.map({ $0 < 0 ? $0 + r : $0 }).sorted() { s.insert(1, at: j) }
      out(shape(a, s))
    case "Squeeze":
      let a = try x(0), s = size(a), ax = try nums(1).map { $0.map { $0 < 0 ? $0 + s.count : $0 } }
      out(shape(a, s.enumerated().filter { d, len in ax.map { !$0.contains(d) } ?? (len != 1) }.map { $1 }))
    case "Concat": let a = try n.ins.map { try tensor($0) }; out(g.concatTensors(a, dimension: axis(0, size(a[0]).count), name: nil))
    case "Split":
      let a = try x(0), s = size(a), ax = axis(0, s.count), k = n.outs.count, each = (s[ax] + k - 1) / k
      let parts = try nums(1) ?? (0 ..< k).map { min(each, s[ax] - $0 * each) }
      var at = 0
      for (o, len) in zip(n.outs, parts) { made[o] = g.sliceTensor(a, dimension: ax, start: at, length: len, name: nil); at += len }
    case "Slice":
      let a = try x(0), s = size(a), st = try nums(1)!, en = try nums(2)!, ax = try nums(3) ?? Array(0 ..< st.count), by = try nums(4) ?? st.map { _ in 1 }
      var from = s.map { _ in 0 }, till = s, step = s.map { _ in 1 }
      for (j, d) in ax.map({ $0 < 0 ? $0 + s.count : $0 }).enumerated() {
        guard by[j] > 0 else { throw ModelError("Slice backwards isn't supported") }
        from[d] = min(s[d], max(0, st[j] < 0 ? st[j] + s[d] : st[j])); till[d] = min(s[d], max(0, en[j] < 0 ? en[j] + s[d] : en[j])); step[d] = by[j]
      }
      out(g.sliceTensor(a, starts: from.map { $0 as NSNumber }, ends: till.map { $0 as NSNumber }, strides: step.map { $0 as NSNumber }, name: nil))
    case "Expand":
      let a = try x(0), s = size(a), w = try nums(1)!, r = max(s.count, w.count)
      let p = Array(repeating: 1, count: r - s.count) + s, q = Array(repeating: 1, count: r - w.count) + w
      out(g.broadcast(shape(a, p), shape: zip(p, q).map { max($0, $1) as NSNumber }, name: nil))
    case "Tile": out(g.tileTensor(try x(0), withMultiplier: try nums(1)!.map { $0 as NSNumber }, name: nil))
    case "Gather":
      let a = try x(0), s = size(a), ax = axis(0, s.count)
      guard let w = consts[n.ins[1]], w.type == 7 else { throw ModelError("Gather by numbers that change isn't supported") }
      if w.shape.isEmpty {
        let j = list(w)[0]; var r = s; r.remove(at: ax)
        out(shape(g.sliceTensor(a, dimension: ax, start: j < 0 ? j + s[ax] : j, length: 1, name: nil), r))
      } else { out(g.gather(withUpdatesTensor: a, indicesTensor: try x(1), axis: ax, batchDimensions: 0, name: nil)) }
    case "GatherND": out(g.gatherND(withUpdatesTensor: try x(0), indicesTensor: try x(1), batchDimensions: n.int("batch_dims", 0), name: nil))
    case "ScatterND": out(g.scatterNDWithData(try x(0), updates: try x(2), indices: try x(1), batchDimensions: 0, mode: .set, name: nil))
    case "ReduceMean":
      let a = try x(0), s = size(a), ax = (try nums(1) ?? Array(0 ..< s.count)).map { $0 < 0 ? $0 + s.count : $0 }, m = g.mean(of: a, axes: ax.map { $0 as NSNumber }, name: nil)
      out(n.int("keepdims", 1) == 1 ? m : shape(m, s.enumerated().filter { !ax.contains($0.offset) }.map { $1 }))
    case "Gemm":
      guard n.int("transA", 0) == 0, n.f["alpha"] ?? 1 == 1, n.f["beta"] ?? 1 == 1 else { throw ModelError("this Gemm isn't supported") }
      let w = try x(1), m = g.matrixMultiplication(primary: try x(0), secondary: n.int("transB", 0) == 1 ? turn(w, [1, 0]) : w, name: nil)
      out(has(2) ? g.addition(m, try x(2), name: nil) : m)
    case "RMSNormalization":                                  // counted in 32 bits: squares don't fit in 16
      let a = try x(0), s = size(a), f = to(a, .float32), ax = (axis(-1, s.count) ..< s.count).map { $0 as NSNumber }
      let m = g.addition(g.mean(of: g.square(with: f, name: nil), axes: ax, name: nil), num(eps, .float32), name: nil)
      out(g.multiplication(to(g.division(f, g.squareRoot(with: m, name: nil), name: nil), a.dataType), try x(1), name: nil))
    case "LayerNormalization", "InstanceNormalization":
      let a = try x(0), s = size(a), layer = n.op.hasPrefix("L"), from = layer ? axis(-1, s.count) : 2, f = to(a, .float32), ax = (from ..< s.count).map { $0 as NSNumber }
      let c = g.subtraction(f, g.mean(of: f, axes: ax, name: nil), name: nil)
      let v = g.addition(g.mean(of: g.square(with: c, name: nil), axes: ax, name: nil), num(eps, .float32), name: nil)
      func fit(_ t: MPSGraphTensor) -> MPSGraphTensor { layer ? t : shape(t, [1, s[1]] + s.dropFirst(2).map { _ in 1 }) }
      var r = g.multiplication(to(g.division(c, g.squareRoot(with: v, name: nil), name: nil), a.dataType), fit(try x(1)), name: nil)
      if has(2) { r = g.addition(r, fit(try x(2)), name: nil) }
      out(r)
    case "RotaryEmbedding":
      let a = try x(0), s = size(a)
      guard s.count == 4, n.int("interleaved", 0) == 1, n.int("rotary_embedding_dim", 0) == 0 else { throw ModelError("this RotaryEmbedding isn't supported") }
      func table(_ i: Int) throws -> MPSGraphTensor {               // by position, then one for every head
        let t = has(3) ? g.gather(withUpdatesTensor: try x(i), indicesTensor: try x(3), axis: 0, batchDimensions: 0, name: nil) : try x(i), q = size(t)
        return shape(t, [q[0], 1, q[1], q[2]])
      }
      let c = try table(1), z = try table(2), p = every2nd(a, 0), q = every2nd(a, 1)
      let re = g.subtraction(g.multiplication(p, c, name: nil), g.multiplication(q, z, name: nil), name: nil)
      let im = g.addition(g.multiplication(p, z, name: nil), g.multiplication(q, c, name: nil), name: nil)
      let h = size(re) + [1]
      out(shape(g.concatTensors([shape(re, h), shape(im, h)], dimension: 4, name: nil), s))
    case "Conv", "ConvTranspose":
      let a = try x(0), s = size(a), w = try x(1), ws = size(w), one = s.count == 3, back = n.op == "ConvTranspose"
      // A song's waveform is a picture one row high.
      func two(_ k: String, _ d: Int) -> [Int] { let v = n.i[k] ?? Array(repeating: d, count: s.count - 2); return one ? [d] + v : v }
      let st = two("strides", 1), di = two("dilations", 1), pd = n.i["pads"] ?? Array(repeating: 0, count: 2 * (s.count - 2)), pads = one ? [0, pd[0], 0, pd[1]] : pd
      let how = MPSGraphConvolution2DOpDescriptor(strideInX: st[1], strideInY: st[0], dilationRateInX: di[1], dilationRateInY: di[0], groups: n.int("group", 1),
                                                  paddingLeft: pads[1], paddingRight: pads[3], paddingTop: pads[0], paddingBottom: pads[2], paddingStyle: .explicit, dataLayout: .NCHW, weightsLayout: .OIHW)!
      let p = one ? shape(a, [s[0], s[1], 1, s[2]]) : a, k = one ? shape(w, [ws[0], ws[1], 1, ws[2]]) : w, ps = size(p), ks = size(k)
      var r: MPSGraphTensor
      if back {
        guard (n.i["output_padding"] ?? [0]).allSatisfy({ $0 == 0 }) else { throw ModelError("ConvTranspose with output padding isn't supported") }
        let hw: [Int] = [0, 1].map { d in
          let grown: Int = (ps[2 + d] - 1) * st[d], kernel: Int = di[d] * (ks[2 + d] - 1) + 1
          return grown + kernel - pads[d] - pads[2 + d]
        }
        r = g.convolutionTranspose2D(p, weights: k, outputShape: [ps[0], ks[1] * n.int("group", 1), hw[0], hw[1]].map { $0 as NSNumber }, descriptor: how, name: nil)
      } else { r = g.convolution2D(p, weights: k, descriptor: how, name: nil) }
      if has(2) { let bias = try x(2); r = g.addition(r, shape(bias, [1, size(bias)[0], 1, 1]), name: nil) }
      let rs = size(r)
      out(one ? shape(r, [rs[0], rs[1], rs[3]]) : r)
    default: throw ModelError("\(n.op) isn't supported")
    }
  }
}
