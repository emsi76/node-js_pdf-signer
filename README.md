# PDF Signer

Self-hosted Node.js service that cryptographically signs PDF files (PKCS#7 / P12) and offers a public verification page. Built to be called from an iOS Shortcut and to run on ZimaOS (Docker).

## Features

- Cryptographic PDF signature (PKCS#7) with a P12 certificate fetched per request from a URL
- `/multisign`: two signatures in one call
- Optional visible footer (bottom or left) with signer name, timestamp (German/English) and a QR code
- Verification page `/verify`:
  - `?id=<uuid>` opens the stored report and a preview of the signed PDF (QR code target)
  - Without `id`: select a PDF, the hash is computed in the browser and compared with the stored records
  - If nothing is found, the PDF can be uploaded for a cryptographic check
  - Browser language decides between German and English
- Access log per document (`/verify/check?id=<uuid>&log=true`)
- API token protects all endpoints except `/verify*`

## Environment variables

| Variable | Description |
|---|---|
| `API_TOKEN` | Required. Value expected in the `x-api-token` header for `/sign` and `/multisign` |
| `BASE_URL` | Public base URL, used for the QR code and link (e.g. `https://sign.example.com`) |
| `LOGO_SVG_URL` | Optional logo shown on the verification page |

## API

`POST /sign` (multipart/form-data, header `x-api-token`)

| Field | Required | Description |
|---|---|---|
| `pdf` | yes | PDF file |
| `p12_url` | yes | URL of the P12 certificate |
| `p12_passphrase` | yes | Certificate password |
| `token` | yes | Sent as `Authorization` header when fetching the P12 (e.g. GitHub token) |
| `lang` | no | `de` (default) or `en` |
| `pos` | no | `no` (default, no visible footer), `left`, or any other value for the bottom footer |

`POST /multisign` additionally takes `p12_url2` and `p12_passphrase2` for the second signer.

## Setup on ZimaOS

The existing app folder is reused, so the compose configuration does not have to change.

```bash
# 1. Pull the code into the existing app folder (existing signatures/ and node_modules/ stay untouched)
docker run --rm -v /DATA/AppData/pdf-signer:/git -w /git alpine/git init -b main
docker run --rm -v /DATA/AppData/pdf-signer:/git -w /git alpine/git remote add origin https://github.com/emsi76/node-js_pdf-signer.git
docker run --rm -v /DATA/AppData/pdf-signer:/git -w /git alpine/git fetch origin
docker run --rm -v /DATA/AppData/pdf-signer:/git -w /git alpine/git checkout -f -B main origin/main

# 2. Install dependencies
docker run --rm -v /DATA/AppData/pdf-signer:/app -w /app node:24-alpine npm install --omit=dev

# 3. Restart
sudo docker restart pdf-signer
```

Compose template: `docker-compose.example.yml` (replace the placeholders in ZimaOS, never commit real values).

## Updating

```bash
docker run --rm -v /DATA/AppData/pdf-signer:/git -w /git alpine/git pull origin main
docker run --rm -v /DATA/AppData/pdf-signer:/app -w /app node:24-alpine npm install --omit=dev
sudo docker restart pdf-signer
```

Enable Dependabot alerts and security updates in the repository settings; `.github/dependabot.yml` also checks weekly for version updates.

## Backup / rebuild

Not in the repository, back up separately:

- `signatures/` (JSON records, signed PDFs, access logs; needed for old QR links)
- Real values of `API_TOKEN`, the P12 certificate and its password (password manager)

## Security notes

- Keep the repository free of certificates, tokens and `signatures/` (see `.gitignore`)
- The P12 password is sent per request: use HTTPS, or keep the service inside your LAN
- `/verify` is public by design; it exposes only what was stored for a document ID
