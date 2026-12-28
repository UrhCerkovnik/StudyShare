# StudyShare

StudyShare je spletna aplikacija za deljenje zapiskov. Uporabnik se registrira, naloži PDF ali sliko, brska po zapiskih s filtri izobraževanja, ocenjuje, komentira, shranjuje zapiske in sledi avtorjem.

Vmesnik je v slovenščini. Strežnik teče na Node.js (Express), podatki in datoteke so v MongoDB (GridFS).

## Zahteve

- Node.js 20 ali novejši
- MongoDB (lokalno ali MongoDB Atlas)

## Namestitev

```bash
git clone https://github.com/UrhCerkovnik/StudyShare.git
cd StudyShare
npm ci
cp .env.example .env
```

V `.env` po potrebi nastavite spremenljivke. Datoteka `.env` se ne pošilja v git.

## Spremenljivke okolja

| Ime | Pomen |
| --- | --- |
| `SESSION_SECRET` | Skrivnost seje. V produkciji obvezna. |
| `MONGO_URI` | Niz za MongoDB. Lokalno lahko ostane prazen (`mongodb://127.0.0.1:27017`). |
| `PORT` | Vrata HTTP. Privzeto `3000`. Render nastavi `PORT` sam. |
| `NODE_ENV` | `production` na Renderju; lokalno pustite prazno. |

Strežnik ob zagonu prebere `.env` z `dotenv`. Vrednosti iz okolja (npr. na Renderju) imajo prednost.

## Zagon lokalno

Zaženite MongoDB, nato:

```bash
npm start
```

Aplikacija je na [http://localhost:3000](http://localhost:3000).

## Namestitev na Render

1. Ustvarite spletno storitev iz tega repozitorija (ali uporabite `render.yaml`).
2. Nastavite `MONGO_URI` na Atlasov niz.
3. `SESSION_SECRET` naj Render ustvari sam; `NODE_ENV` naj bo `production`.
4. Gradnja: `npm ci --omit=dev`. Zagon: `npm start`.
5. Storitev posluša na `0.0.0.0` in vratih iz `PORT`.

Datotečni sistem na Renderju je začasen, zato so datoteke zapiskov v GridFS, seje pa v MongoDB.

## Licenca

MIT. Glejte [LICENSE](LICENSE).
