// What a written letter and a signed PDF have in common: the signature and the code beside it.
#let gray = rgb("#555555")
#let ui = ("Public Sans", "Noto Sans", "Noto Sans Arabic", "Noto Sans Hebrew", "Noto Sans CJK SC")
#let prose = ("Literata", "Noto Serif", "Noto Naskh Arabic", "Noto Serif Hebrew", "Noto Serif CJK SC")
#let script = ("Mrs Saint Delafield",) + prose

// The first letter with a direction decides it, as in a browser's dir="auto".
#let right-to-left = regex("^[^\p{L}]*[\p{Hebrew}\p{Arabic}\p{Syriac}\p{Thaana}\p{Nko}]")
#let words(s) = {
  let body = s.split("\n").join(linebreak())
  if s.contains(right-to-left) { block(width: 100%, align(right, text(dir: rtl, body))) } else { body }
}
#let lines(list) = list.map(s => [#s]).join(linebreak())

// d.ink: a drawn name in /ink.png. Without one, the typed name in a script.
#let signature(d) = if d.ink {
  image("/ink.png", height: 48pt, width: 220pt, fit: "contain", alt: d.name)
} else {
  text(font: script, size: calc.min(40pt, 800pt / d.name.clusters().len()), fill: rgb("#1b2a57"), top-edge: "bounds", bottom-edge: "bounds", d.name)
}

// The code, with the address it opens for people who have the letter on paper.
// who: the signer, when the letter prints their name another way.
#let code(d, when: "", who: "") = align(end, {
  set text(font: ui, size: 6pt, fill: gray)
  set par(leading: 0.45em)
  link(d.address, image("/qr.svg", width: 72pt, alt: d.address))
  v(4pt, weak: true)
  if who != "" { who; linebreak() }
  if when != "" { [Signed #when]; linebreak() }
  d.address.replace(regex("^https?://"), "")
})

#let closing(d, when: "") = grid(
  columns: (1fr, auto),
  column-gutter: 16pt,
  align: (start + bottom, end + bottom),
  {
    signature(d)
    v(10pt, weak: true)
    strong(d.name)
    if d.role.len() > 0 {
      linebreak()
      text(size: 0.9em, fill: gray, lines(d.role))
    }
  },
  code(d, when: when),
)
