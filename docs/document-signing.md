# Signing a PDF that exists

A person signs one exact PDF: they draw their name, the file comes back with their ink on it, a
QR code to the claim, and a digital signature from LinkedTrust inside the file. A signed claim says
that they signed that document. The file keeps its own name.

Not a recommendation letter: the letter view (`src/views/letter.ts`) asks someone to recommend the
asker, and its claim says so. This is a separate API, used by a separate app.

## Who uses it

- **The owner of the document** (a founder filing a certificate, a team with an agreement). Has the
  PDF, wants it signed by one named person, then files or keeps it. Quits if they have to set up an
  account for the signer or pay per envelope.
- **The signer.** Gets a link, reads every page, draws their name, signs. Quits if asked to make an
  account, install anything, or if the page hides what they are signing.
- **Whoever receives the signed PDF** (a state filing office, an investor, a court). Opens it in any
  PDF reader. Sees the ink, a signature panel naming LinkedTrust with a trusted time, and a QR code
  to the claim that names the signer and the file's hash.

## Parts

Each part does one thing and can be used without the others.

| Part | Does | Where |
|---|---|---|
| Stamp | Puts the drawn name on a printed signature line (a run of underscores by the signer's name), or in the gap above the printed name, or under the last lines; and the QR code | `src/lib/letter/files.ts` `signPdf` |
| Seal | PAdES signature inside the PDF, with a timestamp | `src/lib/seal/` |
| Claim | `SIGNED` claim about the document, hashes inside its signature | `src/api/documents.ts`, `createClaim` |
| App | The owner's page, the signer's page, the done page | its own repo, calls this API |

PDF work runs in its own process with limits on time and memory (`src/lib/letter/jobs.ts`), like
the letter files: the file comes from outside.

Order matters: stamp first, seal last. Any change to the file after the seal breaks it. A PDF that
already carries a digital signature is sealed again without a stamp (a new revision keeps the first
signature valid).

## The seal

- Standard: PAdES (ETSI EN 319 142), `ETSI.CAdES.detached`, level **B-T**: the signature plus an
  RFC 3161 timestamp from a timestamp authority, so the time is proven, not claimed.
- Library: [`@libpdf/core`](https://github.com/LibPDF-js/core) (MIT, pure TypeScript, by the
  Documenso team; PAdES B-B to B-LTA, incremental saves). No system dependency, so live deploys it
  with `npm i`.
- Timestamps: `LT_SEAL_TSA`, default `https://freetsa.org/tsr` (free).
- Reason in the signature: `Signed by <name> on LinkedTrust`. Contact: the claim's address.
- Later: B-LTA (archival timestamp) for documents kept for decades.

## The certificate

We issue our own; no paid certificate.

- **LinkedTrust Root CA**: EC P-256, key kept offline by the owner, certificate published at
  `https://live.linkedtrust.us/api/documents/root-ca.pem` so anyone can import it.
- **LinkedTrust Document Seal**: issued by the root, key on the server only.
  `LT_SEAL_KEY` (PEM, PKCS#8) and `LT_SEAL_CERT` (PEM: seal certificate, then root). Not set: the
  API answers 503 and signs nothing; it never returns an unsealed file as if sealed.
- Readers show the signature as valid and the file as unchanged. Until a reader trusts our root,
  they also show the signer as not yet trusted. The claim, through the QR code, is where identity
  is shown.
- Trust lists, later and separately: applying to the Adobe Approved Trust List (its Technical
  Requirements, contact through Adobe), and our own trust list built on the claims graph
  (progressive trust registry, `projects/Ideas/progressive-trust`).

## API

From an app's server, with its client credentials (`x-lt-client-id`, `x-lt-client-secret`), or a
signed-in session. The app is the issuer; the signer is the author
(`LinkedClaims/docs/integrating-claims-in-an-app.md`).

`POST /api/documents/signatures`

```json
{
  "file": "<PDF, base64>",
  "filename": "Certificate of Incorporation.pdf",
  "digest": "<sha-256 multibase of the file the signer read>",
  "name": "The signer's name, as printed on the document",
  "ink": "<drawn name, SVG path, as the letter pad sends it>",
  "exposure": "PUBLIC"
}
```

- `digest` must match `file`: the signer signs what they read.
- Answers `{ claim: { id, address }, pdf: { url, digest, filename } }`. `url` serves the signed PDF
  byte for byte, under `filename`.
- PRIVATE: files are kept closed, like private letters (`src/lib/closedFiles.ts`).

## The claim

| Field | Value |
|---|---|
| `subject` | `ni:///sha-256;<base64url>` of the PDF as it came (RFC 6920): the document itself, by its bytes |
| `claim` | `SIGNED` |
| `statement` | `<name> signed <filename>.` |
| `author` | the signer's name |
| `howKnown` | `FIRST_HAND` |
| issuer | the app, or the signed-in account |
| evidence | the PDF as it came, and the signed PDF; both hashes inside the claim's signature (`witness.evidence`) |

The QR code opens `/claims/<id>`. The claim's id is taken before the stamp, as for letters.

## The app

Its own repo, its own small server; this backend holds none of its pages.

- Owner: signs in with LinkedTrust, uploads the PDF, names the signer, gets the signer's link.
  The pending PDF is kept by the app.
- Signer: no account. Reads every page (rendered in the browser with pdf.js), draws their name,
  signs. The app's server calls `POST /api/documents/signatures` with its credentials.
- Done, for both: download the signed PDF, open the claim.

## Not yet

- `POST /api/claims` refuses PDF evidence (`images[]` takes `image/*` only) and keeps evidence
  hashes out of the claim's signature. Documents go through `/api/documents/signatures` until
  evidence files are general.
- Letters are not sealed yet; they can use the same seal.
- govkit and act keep their own signature pads and write no claims.
