// A recommendation letter on its writer's letterhead (src/lib/letter/files.ts fills it in).
// Every word comes in as data, so nothing a person types is read as markup.
#let d = json(bytes(sys.inputs.letter))
#import "parts.typ": closing, gray, lines, prose, ui, words

#set document(title: d.title, author: d.name)
#set page(paper: "us-letter", margin: (x: 1in, top: 0.8in, bottom: 0.8in))
#set text(font: prose, size: d.size * 1pt, fill: rgb("#1a1a1a"), hyphenate: false)
#set par(leading: 0.72em, spacing: 1.35em)

#{
  set text(font: ui)
  set par(leading: 0.5em)
  let name = text(size: 17pt, weight: "bold", words(d.head))
  if d.banner {
    image("/logo.png", width: 100%, alt: if d.head == "" { "Letterhead" } else { d.head })
    v(8pt, weak: true)
  }
  grid(
    columns: (1fr, auto),
    column-gutter: 24pt,
    align: (start + horizon, end + horizon),
    if d.logo and not d.banner {
      grid(
        columns: (auto, 1fr),
        column-gutter: 10pt,
        align: horizon,
        image("/logo.png", height: 40pt, alt: d.head),
        name,
      )
    } else { name },
    text(size: 9pt, fill: gray, lines(d.contact)),
  )
  v(12pt, weak: true)
  line(length: 100%, stroke: 0.7pt + rgb("#c9c9c5"))
  v(26pt, weak: true)
}

#d.when

#strong(words(d.heading))

#words(d.greeting)

#for p in d.paragraphs {
  words(p)
  parbreak()
}

// The closing, the signature and the code are never split between pages.
#block(breakable: false, width: 100%, {
  words(d.closing)
  v(12pt, weak: true)
  closing(d)
})
