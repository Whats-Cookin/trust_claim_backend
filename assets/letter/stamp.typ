// What a signer adds to a PDF: a strip as wide as the text, laid over blank space on its last page.
#let d = json(bytes(sys.inputs.letter))
#import "parts.typ": closing, prose

#set page(width: d.width * 1pt, height: auto, margin: 0pt, fill: none)
#set text(font: prose, size: 11pt, fill: rgb("#1a1a1a"), hyphenate: false)
#set par(leading: 0.6em)

#if d.signed {
  align(end, link(d.address, image("/qr.svg", width: d.width * 1pt, alt: d.address)))
} else {
  closing(d)
}
