const HTML_ELEMENTS = new Set(`a abbr address article aside b bdi bdo blockquote br caption cite code col colgroup data dd del details dfn div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hgroup hr i img ins kbd li main mark meter nav ol p pre progress q rp rt ruby s samp section small span strong style sub summary sup table tbody td tfoot th thead time tr u ul var wbr`.split(' '))
const SVG_ELEMENTS = new Set(`svg circle clippath defs desc ellipse g line lineargradient marker mask path pattern polygon polyline radialgradient rect stop symbol text textpath title tspan use`.split(' '))
const SVG_REFERENCES = new Set(['lineargradient', 'pattern', 'radialgradient', 'textpath', 'use'])
const REMOTE_ATTRIBUTES = new Set(['action', 'attributionsrc', 'background', 'cite', 'download', 'formaction', 'ping', 'poster', 'srcdoc', 'srcset', 'target'])
const PREVIEW_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'"

/** The frame also has an empty sandbox. Parse inside an inert template before preserving static HTML, styles and SVG. */
export function artifactPreviewDocument(bytes: Uint8Array): string {
  const template = document.createElement('template')
  template.innerHTML = new TextDecoder().decode(bytes)
  for (const element of template.content.querySelectorAll('*')) {
    const tag = element.localName.toLowerCase()
    const svg = element.namespaceURI === 'http://www.w3.org/2000/svg'
    if (!(svg ? SVG_ELEMENTS : HTML_ELEMENTS).has(tag)) {
      element.remove()
      continue
    }
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase()
      if (name.startsWith('on') || REMOTE_ATTRIBUTES.has(name)
        || ((name === 'href' || name === 'xlink:href') && !(svg && SVG_REFERENCES.has(tag) && /^#[\w:.-]+$/.test(attribute.value)))
        || (name === 'src' && !(tag === 'img' && /^data:image\/(?:png|jpeg|gif|webp|bmp|avif|tiff|x-icon);base64,/i.test(attribute.value)))) {
        element.removeAttributeNode(attribute)
      }
    }
  }
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>${template.innerHTML}</body></html>`
}
