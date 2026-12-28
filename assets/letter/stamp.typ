// What a signer adds to a PDF. all: a strip as wide as the text, with their name on it.
// ink: the signature alone, for the gap over a printed name. code: the code alone.
#let d = json(bytes(sys.inputs.letter))
#import "parts.typ": closing, code, prose, signature

#set page(width: if d.shows == "all" { d.width * 1pt } else { auto }, height: auto, margin: 0pt, fill: none)
#set text(font: prose, size: 11pt, fill: rgb("#1a1a1a"), hyphenate: false)
#set par(leading: 0.6em)

#if d.shows == "all" { closing(d, when: d.when) } else if d.shows == "ink" { signature(d) } else { code(d, when: d.when, who: d.who) }
