// Safari 14 / iOS 14 compatibility. Keep this module free of application imports so it
// executes before the bridge and renderer modules evaluate.
type MethodMap = Record<string, unknown>

const define = (target: object, key: string, value: unknown) => {
  Object.defineProperty(target, key, { configurable: true, enumerable: false, value, writable: true })
}

const escaped = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const stringPrototype = String.prototype as unknown as MethodMap
if (typeof stringPrototype.replaceAll !== 'function') {
  define(String.prototype, 'replaceAll', function (this: string, search: string | RegExp, replacement: string | ((substring: string, ...args: unknown[]) => string)) {
    if (search instanceof RegExp) {
      if (!search.global) throw new TypeError('replaceAll requires a global regular expression')
      return this.replace(search, replacement as string)
    }
    const source = String(this)
    const pattern = String(search) === '' ? /(?:)/g : new RegExp(escaped(String(search)), 'g')
    return source.replace(pattern, replacement as string)
  })
}

const relativeIndex = (index: number, length: number) => {
  const integer = Math.trunc(index) || 0
  return integer >= 0 ? integer : length + integer
}

const arrayPrototype = Array.prototype as unknown as MethodMap
if (typeof arrayPrototype.at !== 'function') {
  define(Array.prototype, 'at', function <T>(this: T[], index: number) { return this[relativeIndex(index, this.length)] })
}
if (typeof stringPrototype.at !== 'function') {
  define(String.prototype, 'at', function (this: string, index: number) { return this[relativeIndex(index, this.length)] })
}

const typedArrayPrototypes = [
  Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array,
  Int32Array, Uint32Array, Float32Array, Float64Array,
  typeof BigInt64Array === 'undefined' ? null : BigInt64Array,
  typeof BigUint64Array === 'undefined' ? null : BigUint64Array,
].filter((constructor): constructor is typeof Uint8Array => constructor !== null)
for (const constructor of typedArrayPrototypes) {
  const prototype = constructor.prototype as unknown as MethodMap
  if (typeof prototype.at !== 'function') {
    define(constructor.prototype, 'at', function (this: Uint8Array, index: number) { return this[relativeIndex(index, this.length)] })
  }
}

if (typeof arrayPrototype.findLast !== 'function') {
  define(Array.prototype, 'findLast', function <T>(this: T[], predicate: (value: T, index: number, array: T[]) => unknown, thisArg?: unknown) {
    for (let index = this.length - 1; index >= 0; index -= 1) {
      const value = this[index]
      if (predicate.call(thisArg, value, index, this)) return value
    }
    return undefined
  })
}
if (typeof arrayPrototype.findLastIndex !== 'function') {
  define(Array.prototype, 'findLastIndex', function <T>(this: T[], predicate: (value: T, index: number, array: T[]) => unknown, thisArg?: unknown) {
    for (let index = this.length - 1; index >= 0; index -= 1) {
      if (predicate.call(thisArg, this[index], index, this)) return index
    }
    return -1
  })
}
if (typeof arrayPrototype.toSpliced !== 'function') {
  define(Array.prototype, 'toSpliced', function <T>(this: T[], start: number, deleteCount?: number, ...items: T[]) {
    const result = this.slice()
    if (arguments.length < 2) result.splice(start)
    else result.splice(start, deleteCount === undefined ? 0 : deleteCount, ...items)
    return result
  })
}

const objectConstructor = Object as unknown as MethodMap
if (typeof objectConstructor.hasOwn !== 'function') {
  define(Object, 'hasOwn', (object: object, property: PropertyKey) => Object.prototype.hasOwnProperty.call(object, property))
}

const globalScope = globalThis as typeof globalThis & {
  queueMicrotask?: (callback: () => void) => void
  structuredClone?: (value: unknown, options?: { transfer?: unknown[] }) => unknown
}

interface SafariRoundedRectPath {
  moveTo(x: number, y: number): void
  lineTo(x: number, y: number): void
  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void
  closePath(): void
  roundRect?: (x: number, y: number, width: number, height: number, radii?: number | number[]) => void
}

const installRoundRect = (prototype: SafariRoundedRectPath | undefined) => {
  if (!prototype || typeof prototype.roundRect === 'function') return
  define(prototype, 'roundRect', function (
    this: SafariRoundedRectPath,
    x: number,
    y: number,
    width: number,
    height: number,
    radii: number | number[] = 0,
  ) {
    if (width < 0) {
      x += width
      width = -width
    }
    if (height < 0) {
      y += height
      height = -height
    }
    const values = (Array.isArray(radii) ? radii : [radii]).map((radius) => Math.max(0, Number(radius) || 0))
    const [topLeft, topRight = topLeft, bottomRight = topLeft, bottomLeft = topRight] =
      values.length === 1 ? [values[0]!] :
      values.length === 2 ? [values[0]!, values[1]!] :
      values.length === 3 ? [values[0]!, values[1]!, values[2]!] : values
    const factor = Math.min(1, width / Math.max(1, topLeft + topRight), height / Math.max(1, topLeft + bottomLeft),
      width / Math.max(1, bottomRight + bottomLeft), height / Math.max(1, topRight + bottomRight))
    const tl = topLeft * factor
    const tr = topRight * factor
    const br = bottomRight * factor
    const bl = bottomLeft * factor
    this.moveTo(x + tl, y)
    this.lineTo(x + width - tr, y)
    this.quadraticCurveTo(x + width, y, x + width, y + tr)
    this.lineTo(x + width, y + height - br)
    this.quadraticCurveTo(x + width, y + height, x + width - br, y + height)
    this.lineTo(x + bl, y + height)
    this.quadraticCurveTo(x, y + height, x, y + height - bl)
    this.lineTo(x, y + tl)
    this.quadraticCurveTo(x, y, x + tl, y)
    this.closePath()
  })
}

if (typeof CanvasRenderingContext2D !== 'undefined') {
  installRoundRect(CanvasRenderingContext2D.prototype as unknown as SafariRoundedRectPath)
}
if (typeof Path2D !== 'undefined') {
  installRoundRect(Path2D.prototype as unknown as SafariRoundedRectPath)
}

type WeakRefConstructor = new <T extends object>(target: T) => { deref(): T | undefined }
const weakRefScope = globalThis as typeof globalThis & { WeakRef?: WeakRefConstructor }
if (typeof weakRefScope.WeakRef !== 'function') {
  // Safari 14.0 lacks WeakRef. A strong fallback keeps old clients working at the cost of retaining a few
  // window references until reload; newer browsers keep their native weak behavior.
  class LegacyWeakRef<T extends object> {
    private value: T

    constructor(target: T) {
      if ((typeof target !== 'object' || target === null) && typeof target !== 'function') {
        throw new TypeError('WeakRef target must be an object')
      }
      this.value = target
    }

    deref(): T {
      return this.value
    }
  }
  define(globalThis, 'WeakRef', LegacyWeakRef)
}

if (typeof globalScope.queueMicrotask !== 'function') {
  globalScope.queueMicrotask = (callback: () => void) => {
    Promise.resolve().then(callback).catch((error) => setTimeout(() => { throw error }, 0))
  }
}

const cloneValue = (value: unknown, seen: WeakMap<object, unknown>): unknown => {
  if (typeof value !== 'object' || value === null) return value
  if (seen.has(value)) return seen.get(value)
  if (value instanceof Date) return new Date(value.getTime())
  if (value instanceof RegExp) return new RegExp(value.source, value.flags)
  if (value instanceof ArrayBuffer) return value.slice(0)
  if (ArrayBuffer.isView(value)) {
    if (value instanceof DataView) return new DataView(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength))
    return new (value.constructor as { new (source: ArrayBufferLike): ArrayBufferView })(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength))
  }
  if (typeof Blob !== 'undefined' && value instanceof Blob) return value.slice(0, value.size, value.type)
  if (value instanceof Map) {
    const result = new Map()
    seen.set(value, result)
    value.forEach((entryValue, entryKey) => result.set(cloneValue(entryKey, seen), cloneValue(entryValue, seen)))
    return result
  }
  if (value instanceof Set) {
    const result = new Set()
    seen.set(value, result)
    value.forEach((entryValue) => result.add(cloneValue(entryValue, seen)))
    return result
  }
  if (Array.isArray(value)) {
    const result: unknown[] = []
    seen.set(value, result)
    for (let index = 0; index < value.length; index += 1) {
      if (index in value) result[index] = cloneValue(value[index], seen)
    }
    return result
  }
  const result: Record<string, unknown> = Object.create(Object.getPrototypeOf(value))
  seen.set(value, result)
  for (const key of Object.keys(value)) result[key] = cloneValue((value as Record<string, unknown>)[key], seen)
  return result
}

if (typeof globalScope.structuredClone !== 'function') {
  globalScope.structuredClone = (value: unknown, options?: { transfer?: unknown[] }) => {
    if (options && options.transfer && options.transfer.length) throw new TypeError('structuredClone transfer is not available on this browser')
    return cloneValue(value, new WeakMap())
  }
}

const cryptoObject = globalThis.crypto as Crypto & { randomUUID?: () => string }
if (cryptoObject && typeof cryptoObject.randomUUID !== 'function') {
  define(cryptoObject, 'randomUUID', () => {
    const bytes = new Uint8Array(16)
    if (typeof cryptoObject.getRandomValues === 'function') cryptoObject.getRandomValues(bytes)
    else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256)
    bytes[6] = (bytes[6] & 0x0f) | 0x40
    bytes[8] = (bytes[8] & 0x3f) | 0x80
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  })
}

const abortSignalConstructor = AbortSignal as typeof AbortSignal & { timeout?: (milliseconds: number) => AbortSignal }
if (typeof abortSignalConstructor.timeout !== 'function') {
  define(AbortSignal, 'timeout', (milliseconds: number) => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), milliseconds)
    return controller.signal
  })
}

export {}


