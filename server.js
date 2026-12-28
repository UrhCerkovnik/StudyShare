
// Lokalne nastavitve iz .env; na Renderju ostanejo spremenljivke okolja.
require('dotenv').config();

const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const express = require('express');
const { MongoClient, ObjectId, GridFSBucket } = require('mongodb');
const session = require('express-session');
const { MongoStore } = require('connect-mongo');
const { rateLimit } = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const compression = require('compression');

const multer = require('multer');
const crypto = require('crypto');
// Skupna preverjanja in napisi kartic; JSON je isti, kot ga bere odjemalec.
const solstvo = require('./public/izobrazevanje');
const podatkiSol = {
  os: require('./data/osnovna_sola.json'),
  ss: require('./data/srednja_sola.json'),
  fak: require('./data/fakultete.json')
};

const app = express();
// Render nastavi PORT; lokalno ostane 3000. Vezava na vsa vmesnika.
const port = process.env.PORT || 3000;
app.disable('x-powered-by');
// Render je pred aplikacijo; omejitev poskusov šteje pravi IP odjemalca.
app.set('trust proxy', 1);

// Trajanje seje: 2 uri nedejavnosti; rolling podaljša sejo ob vsaki zahtevi.
const TRAJANJE_SEJE_MS = 2 * 60 * 60 * 1000;

// Omejitev prijave in registracije proti ugibanju gesel.
const omejitevPrijave = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    res.status(429).json({
      napaka: 'Preveč poskusov. Poskusite znova čez nekaj minut.'
    });
  }
});

// Omejitev urejanja, brisanja in prijav vsebine.
const omejitevDejanj = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    res.status(429).json({
      napaka: 'Preveč poskusov. Poskusite znova čez nekaj minut.'
    });
  }
});

let database;
let client;
// Datoteke zapiskov (GridFS), ista povezava kot ostale zbirke.
let gridfs;

// ==========================================
// POVEZAVA Z BAZO
// ==========================================

async function zagonBaze() {
  // Lokalni Mongo samo zunaj produkcije; na Renderju velja MONGO_URI.
  const mongoUri = process.env.MONGO_URI
    || (process.env.NODE_ENV !== 'production' ? 'mongodb://127.0.0.1:27017' : '');

  client = new MongoClient(mongoUri);

  await client.connect();

  database = client.db('StudyShare');
  // Ista baza; zbirki datoteke.files in datoteke.chunks nastaneta ob prvem zapisu.
  gridfs = new GridFSBucket(database, { bucketName: 'datoteke' });

  console.log('MongoDB povezan');

  //Comments hrani komentarje, Ratings ocene, Notifications obvestila, Reports prijave vsebine
  const imena = ['Users', 'Materials', 'Comments', 'Ratings', 'Notifications', 'Reports'];

  const obstojece = (
    await database.listCollections().toArray()
  ).map(c => c.name);

  for (const ime of imena) {
    if (!obstojece.includes(ime)) {
      await database.createCollection(ime);
    }
  }

  await database.collection('Users').createIndex(
    { email: 1 },
    { unique: true }
  );

  await database.collection('Users').createIndex(
    { username: 1 },
    { unique: true }
  );

  await database.collection('Materials').createIndex({ userId: 1 });
  // Profil in vir: zapiski avtorja, najnovejši prvi.
  await database.collection('Materials').createIndex({ userId: 1, uploadDate: -1 });
  // Privzeti seznam zapiskov, razvrščen po datumu.
  await database.collection('Materials').createIndex({ uploadDate: -1 });

  await database.collection('Materials').createIndex({
    educationalInstitution: 1,
    institution: 1,
    program: 1,
    year: 1,
    subject: 1
  });

  // Veriga filtrov: stopnja, fakulteta, smer, letnik, predmet.
  await database.collection('Materials').createIndex({
    stopnja: 1,
    fakulteta: 1,
    smer: 1,
    letnik: 1,
    predmet: 1
  });
  // Ista veriga s privzeto razvrstitvijo po datumu, da Mongo ne razvršča v pomnilniku.
  await database.collection('Materials').createIndex({
    stopnja: 1,
    fakulteta: 1,
    smer: 1,
    letnik: 1,
    predmet: 1,
    uploadDate: -1
  });

  await database.collection('Materials').createIndex({ tags: 1 });

  await database.collection('Materials').createIndex({
    title: 'text',
    description: 'text'
  });

  //Iskanje komentarjev enega zapiska
  await database.collection('Comments').createIndex({ materialId: 1 });
  await database.collection('Comments').createIndex({ materialId: 1, createdAt: 1 });

  //Ena ocena na par zapisek–uporabnik; isti indeks služi tudi seznamu ocen
  await database.collection('Ratings').createIndex(
    { materialId: 1, userId: 1 },
    { unique: true }
  );
  // Seznam mnenj bere ocene po materialId, najnovejše prve.
  await database.collection('Ratings').createIndex({ materialId: 1, createdAt: -1 });
  // Razvrstitev seznama po shranjenem povprečju, brez $lookup ob vsaki zahtevi.
  await database.collection('Materials').createIndex({ avgRating: -1, uploadDate: -1 });

  //Obvestila enega uporabnika (prehod po zvoncu)
  await database.collection('Notifications').createIndex({ userId: 1 });
  await database.collection('Notifications').createIndex({ userId: 1, createdAt: -1 });
  await database.collection('Notifications').createIndex({ userId: 1, read: 1 });

  // Štetje sledilcev in shranjenih zapiskov.
  await database.collection('Users').createIndex({ following: 1 });
  await database.collection('Users').createIndex({ saved: 1 });
  // Seznam administratorjev in preverjanje vloge ob vsaki zahtevi.
  await database.collection('Users').createIndex({ admin: 1 });

  await uskladiOceneZapiskov();

  //Ena prijava na uporabnika in predmet (zapisek ali komentar)
  await database.collection('Reports').createIndex(
    { userId: 1, tip: 1, ciljId: 1 },
    { unique: true }
  );
  // Odprte prijave za admin stran, združene po predmetu.
  await database.collection('Reports').createIndex({ stanje: 1, createdAt: -1 });
  await database.collection('Reports').createIndex({ tip: 1, ciljId: 1, stanje: 1 });
  // Skriti odstranjeni zapiski na seznamih, razvrščenih po datumu.
  await database.collection('Materials').createIndex({ odstranjen: 1, uploadDate: -1 });

  console.log('Kolekcije in indeksi pripravljeni');

  const ugasni = async () => {
    await client.close();
    process.exit(0);
  };

  process.on('SIGINT', ugasni);
  process.on('SIGTERM', ugasni);
}

// ==========================================
// NALAGANJE DATOTEK
// ==========================================

const DOVOLJENI_TIPI = {
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png'
};

const upload = multer({
  // Imena datotek v UTF-8, da šumniki ne postanejo latin1.
  defParamCharset: 'utf8',
  // V pomnilnik; v GridFS zapišemo šele, ko so preverjanja uspešna.
  storage: multer.memoryStorage(),

  limits: {
    fileSize: 20 * 1024 * 1024,
    files: 1
  },

  fileFilter: (req, file, cb) => {
    // Samo datoteka. req.body tu še ni napolnjen, če datoteka pride pred besedilnimi polji.
    const koncnica = path.extname(
      file.originalname
    ).toLowerCase();

    if (DOVOLJENI_TIPI[koncnica] !== file.mimetype) {
      return cb(new Error('Nedovoljen format datoteke.'));
    }

    cb(null, true);
  }
});

// Začetni bajti dovoljenih datotek; končnica in MIME sama nista dovolj.
function tipIzBajtov(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 3) return null;
  if (buf.length >= 5 && buf.subarray(0, 5).equals(Buffer.from('%PDF-'))) return 'pdf';
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  return null;
}

// E-pošta, geslo (8–128) in uporabniško ime (3–30, črke, številke, _ in -).
function napakaRegistracije(username, email, geslo) {
  if (!/^[A-Za-z0-9_-]{3,30}$/.test(username)) {
    return 'Uporabniško ime mora imeti 3–30 znakov (črke, številke, _ ali -)';
  }
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return 'Vnesite veljaven e-poštni naslov';
  }
  if (geslo.length < 8) return 'Geslo mora imeti vsaj 8 znakov';
  if (geslo.length > 128) return 'Geslo je predolgo (največ 128 znakov)';
  return null;
}

// Zapiše prejeto datoteko v GridFS in vrne njen id ter ime.
function shraniDatoteko(datoteka) {
  const koncnica = path.extname(datoteka.originalname).toLowerCase();
  const ime = crypto.randomUUID() + koncnica;
  // Gonilnik contentType ne shrani; tip je v metapodatkih datoteke.
  const tok = gridfs.openUploadStream(ime, {
    metadata: { contentType: DOVOLJENI_TIPI[koncnica] || datoteka.mimetype }
  });

  return pipeline(Readable.from(datoteka.buffer), tok).then(() => ({
    id: tok.id,
    ime,
    koncnica
  }));
}

// Pobriše datoteko iz GridFS, če shranjevanje zapiska spodleti.
async function odstraniDatoteko(id) {
  if (!id) return;

  try {
    await gridfs.delete(id);
  } catch (e) {
    console.error(e);
  }
}

// Komentarji uporabnika: listi izginejo, starši z odgovori ostanejo kot [izbrisano].
async function izbrisiKomentarjeUporabnika(uid) {
  const col = database.collection('Comments');
  let sprememba = true;

  while (sprememba) {
    sprememba = false;
    const moji = await col.find({ authorId: uid, izbrisan: { $ne: true } }).toArray();

    for (const k of moji) {
      const otrok = await col.findOne({ parentId: k._id }, { projection: { _id: 1 } });

      if (!otrok) {
        await col.deleteOne({ _id: k._id });
        sprememba = true;
      }
    }
  }

  await col.updateMany(
    { authorId: uid },
    { $set: { text: '[izbrisano]', izbrisan: true, likes: [], dislikes: [] } }
  );
}

// Izbriše uporabnika in vse, kar mu pripada ali se nanj sklicuje.
async function izbrisiRacun(uid) {
  const users = database.collection('Users');
  const materials = database.collection('Materials');
  const u = await users.findOne({ _id: uid });

  if (!u) return false;

  const zapiski = await materials.find({ userId: uid }, { projection: { gridFsId: 1 } }).toArray();
  const idji = zapiski.map(m => m._id);

  for (const m of zapiski) await odstraniDatoteko(m.gridFsId);

  if (idji.length) {
    await Promise.all([
      materials.deleteMany({ _id: { $in: idji } }),
      database.collection('Comments').deleteMany({ materialId: { $in: idji } }),
      database.collection('Ratings').deleteMany({ materialId: { $in: idji } }),
      database.collection('Notifications').deleteMany({ materialId: { $in: idji } }),
      users.updateMany({}, { $pull: { saved: { $in: idji }, opened: { $in: idji }, favorites: { $in: idji } } })
    ]);
  }

  await izbrisiKomentarjeUporabnika(uid);
  // Tuji zapiski, ki jih je ta uporabnik ocenil; po izbrisu osvežimo povprečje.
  const ocenjeni = await database.collection('Ratings').distinct('materialId', { userId: uid });
  await Promise.all([
    database.collection('Comments').updateMany({}, { $pull: { likes: uid, dislikes: uid } }),
    database.collection('Ratings').deleteMany({ userId: uid }),
    database.collection('Notifications').deleteMany({ $or: [{ userId: uid }, { authorId: uid }] }),
    users.updateMany({}, { $pull: { following: uid } })
  ]);
  for (const materialId of ocenjeni) await osveziOcenoZapiska(materialId);

  // Morebitna profilna slika v GridFS; na trenutnem profilu polja še ni.
  await odstraniDatoteko(u.avatarId || u.slikaId || u.pictureId);

  // Seje connect-mongo; session je lahko niz ali objekt.
  const niz = uid.toString();
  await database.collection('sessions').deleteMany({
    $or: [{ 'session.userId': niz }, { session: new RegExp('"userId":"' + niz + '"') }]
  });
  await users.deleteOne({ _id: uid });

  return true;
}

// ==========================================
// MULTER NAPAKE
// ==========================================

function naloziDatoteko(req, res, next) {
  upload.single('datoteka')(req, res, (err) => {
    if (err) {
      let napaka = 'Napaka pri nalaganju datoteke.';

      if (err.code === 'LIMIT_FILE_SIZE') {
        napaka = 'Datoteka je prevelika (največ 20 MB).';
      } else if (err.code === 'LIMIT_FILE_COUNT') {
        napaka = 'Naložite lahko samo eno datoteko.';
      } else if (err.message && err.message.includes('format')) {
        napaka = err.message;
      }

      return res.status(400).json({ napaka });
    }

    next();
  });
}

// API ostane JSON; brskalnik dobi stran.
function jeApi(req) {
  return req.path === '/api' || req.path.startsWith('/api/');
}

function posljiNapakoHtml(res, koda) {
  const stran = koda === 404 ? '404.html' : koda === 403 ? '403.html' : '500.html';
  res.status(koda).sendFile(path.join(__dirname, 'private', stran));
}

// ==========================================
// PREVERJANJE PRIJAVE
// ==========================================

function zahtevajPrijavo(req, res, next) {
  if (!req.session.userId) {
    return res.status(401).json({
      napaka: 'Potrebna je prijava'
    });
  }

  next();
}

function zahtevajStran(req, res, next) {
  if (!req.session.userId) {
    return res.redirect('/');
  }

  next();
}

// ==========================================
// PRIJAVA UPORABNIKA
// ==========================================

function prijaviUporabnika(req, res, id, username) {
  req.session.regenerate((err) => {
    if (err) {
      return res.status(500).json({
        napaka: 'Napaka strežnika'
      });
    }

    req.session.userId = id.toString();

    res.json({
      ok: true,
      uporabnik: { username }
    });
  });
}

//Id prijavljenega uporabnika iz seje, ali null če ni veljaven
function idSeje(req) {
  return ObjectId.isValid(req.session.userId)
    ? new ObjectId(req.session.userId)
    : null;
}

// Zapiski, ki jih admin ni odstranil; lastnik vidi svoje tudi po odstranitvi.
const NI_ODSTRANJEN = { odstranjen: { $ne: true } };

// Odprte prijave; stari zapisi brez polja stanje štejejo kot odprti.
const ODPRTA_PRIJAVA = { $or: [{ stanje: 'odprta' }, { stanje: { $exists: false } }] };

const RAZLOGI_PRIJAVE = {
  neprimerno: 'Neprimerna vsebina',
  avtorske: 'Kršitev avtorskih pravic',
  napacno: 'Napačni ali zavajajoči podatki',
  drugo: 'Drugo'
};

// Vloga samo iz baze, nikoli iz seje ali predpomnilnika.
async function jeAdmin(uid) {
  if (!uid) return false;

  const u = await database.collection('Users').findOne(
    { _id: uid },
    { projection: { admin: 1 } }
  );

  return !!(u && u.admin === true);
}

async function zahtevajAdmin(req, res, next) {
  try {
    const uid = idSeje(req);

    if (!uid) return res.status(401).json({ napaka: 'Potrebna je prijava' });
    if (!(await jeAdmin(uid))) return res.status(403).json({ napaka: 'Nimate dovoljenja' });

    next();
  } catch (e) {
    console.error(e);
    res.status(500).json({ napaka: 'Napaka strežnika' });
  }
}

function zVidnimi(pogoj) {
  if (!pogoj || !Object.keys(pogoj).length) return { ...NI_ODSTRANJEN };
  return { $and: [pogoj, NI_ODSTRANJEN] };
}

function razlogIzPrijava(prijave) {
  const deli = [];

  for (const p of prijave) {
    const r = RAZLOGI_PRIJAVE[p.razlog] || p.razlog || '';
    const b = typeof p.besedilo === 'string' ? p.besedilo.trim() : '';
    const t = b ? (r ? r + ': ' + b : b) : r;

    if (t && !deli.includes(t)) deli.push(t);
  }

  return deli.join('; ').slice(0, 500);
}

async function resiPrijave(tip, ciljId, stanje) {
  await database.collection('Reports').updateMany(
    { $and: [{ tip, ciljId }, ODPRTA_PRIJAVA] },
    { $set: { stanje, resenoOb: new Date() } }
  );
}

//Povprečna ocena kot število z eno decimalko; sicer pomišljaj
function prikaziOceno(u) {
  const v = [u.avgRating, u.rating, u.povprecnaOcena, u.ocena]
    .find(x => typeof x === 'number' && Number.isFinite(x));

  return v === undefined ? '–' : v.toFixed(1);
}

//Število sledilcev iz polja uporabnika, če obstaja; sicer 0
function prikaziSledilce(u) {
  const v = u.followers ?? u.sledilci;

  if (Array.isArray(v)) return v.length;
  if (typeof v === 'number' && Number.isFinite(v)) return v;

  return 0;
}

//Vloga v vrstici pod imenom; privzeto Študent, če polja ni
function prikaziVlogo(u) {
  const v = u.role || u.vloga;

  return typeof v === 'string' && v.trim() ? v.trim() : 'Študent';
}

//Značka tipa datoteke: pdf, png ali jpg
function oznakaDatoteke(tip) {
  const t = String(tip || '').toLowerCase();

  if (t === 'jpg' || t === 'jpeg') return 'jpg';
  if (t === 'png') return 'png';

  return 'pdf';
}

//Varnostno ujemanje iskalnega niza, brez posebnih znakov regularnega izraza
function ujemanje(besedilo) {
  return new RegExp(besedilo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
}

//Predmet, vrstica izobraževanja in povezava za drobtino. Stara polja ostanejo rezerva.
function poljaSolstva(m) {
  return {
    predmet: m.predmet || m.subject || '',
    tema: solstvo.meta(m, podatkiSol),
    filtri: solstvo.povezava(m),
    // Snov je ločena od vrstice samo pri zapiskih z novo verigo.
    snov: m.stopnja && typeof m.topic === 'string' ? m.topic.trim() : ''
  };
}

//Povprečje in število ocen iz zbirke Ratings; en id vrne objekt, seznam pa mapo
async function ocenaZapiska(idAliSeznam) {
  const seznam = Array.isArray(idAliSeznam);
  const idji = (seznam ? idAliSeznam : [idAliSeznam]).filter(Boolean);
  const mapa = new Map();

  //Brez dokumentov ni ocene; $avg po zapisku da povprečje in število
  if (idji.length) {
    const vrstice = await database.collection('Ratings').aggregate([
      { $match: { materialId: { $in: idji } } },
      { $group: { _id: '$materialId', povprecje: { $avg: '$stars' }, stevilo: { $sum: 1 } } }
    ]).toArray();

    for (const v of vrstice) {
      mapa.set(String(v._id), { vrednost: v.povprecje.toFixed(1), stevilo: v.stevilo });
    }
  }

  return seznam ? mapa : (mapa.get(String(idAliSeznam)) || null);
}

// Zapiše surovo povprečje in število ocen na zapisek, da razvrstitev ne rabi $lookup.
async function osveziOcenoZapiska(materialId) {
  const [v] = await database.collection('Ratings').aggregate([
    { $match: { materialId } },
    { $group: { _id: '$materialId', povprecje: { $avg: '$stars' }, stevilo: { $sum: 1 } } }
  ]).toArray();

  await database.collection('Materials').updateOne(
    { _id: materialId },
    { $set: { avgRating: v ? v.povprecje : 0, ratingCount: v ? v.stevilo : 0 } }
  );
}

// Ob zagonu uskladi shranjeno povprečje z zbirko Ratings (stari zapiski).
async function uskladiOceneZapiskov() {
  const vrstice = await database.collection('Ratings').aggregate([
    { $group: { _id: '$materialId', povprecje: { $avg: '$stars' }, stevilo: { $sum: 1 } } }
  ]).toArray();
  const zOceno = [];

  for (const v of vrstice) {
    zOceno.push(v._id);
    await database.collection('Materials').updateOne(
      { _id: v._id },
      { $set: { avgRating: v.povprecje, ratingCount: v.stevilo } }
    );
  }

  // Zapiski brez ocen ostanejo na koncu razvrstitve (povprečje 0).
  await database.collection('Materials').updateMany(
    zOceno.length ? { _id: { $nin: zOceno } } : {},
    { $set: { avgRating: 0, ratingCount: 0 } }
  );
}

//Koliko uporabnikov ima zapisek v polju saved
async function steviloShranjenih(idji) {
  const mapa = new Map();

  if (!idji.length) return mapa;

  // $unwind, da štejemo samo ta zapisek in ne ostalih v istem seznamu
  const vrstice = await database.collection('Users').aggregate([
    { $match: { saved: { $in: idji } } },
    { $unwind: '$saved' },
    { $match: { saved: { $in: idji } } },
    { $group: { _id: '$saved', n: { $sum: 1 } } }
  ]).toArray();

  for (const v of vrstice) mapa.set(String(v._id), v.n);

  return mapa;
}

//Povprečje vseh ocen na zapiskih avtorja; brez ocen je null
async function povprecjeAvtorja(userId) {
  const [v] = await database.collection('Materials').aggregate([
    { $match: { userId, ...NI_ODSTRANJEN } },
    { $lookup: { from: 'Ratings', localField: '_id', foreignField: 'materialId', as: 'o' } },
    { $unwind: '$o' },
    { $group: { _id: null, povprecje: { $avg: '$o.stars' } } }
  ]).toArray();

  return v ? v.povprecje : null;
}

//Zvezdice 1–5 in mnenje od 3 do 1000 znakov, sicer slovenska napaka
function preveriOceno(telo) {
  const besedilo = typeof telo?.besedilo === 'string' ? telo.besedilo.trim() : '';
  const zvezdice = telo?.zvezdice;

  if (!Number.isInteger(zvezdice) || zvezdice < 1 || zvezdice > 5 || besedilo.length < 3) {
    return { napaka: 'Izberite 1–5 zvezdic in vpišite mnenje (vsaj 3 znake)' };
  }

  if (besedilo.length > 1000) return { napaka: 'Mnenje je predolgo (največ 1000 znakov)' };

  return { zvezdice, besedilo };
}

//Ime avtorja: nastavljeno ime profila, sicer uporabniško ime
function imeAvtorja(u) {
  if (typeof u?.name === 'string' && u.name.trim()) return u.name.trim();

  return u?.username || '';
}

//En poizvedek za imena vseh avtorjev na trenutni strani
async function imenaAvtorjev(seznam) {
  const idji = [];
  const videno = new Set();

  for (const m of seznam) {
    const s = m.userId?.toString();

    if (s && ObjectId.isValid(s) && !videno.has(s)) {
      videno.add(s);
      idji.push(new ObjectId(s));
    }
  }

  if (!idji.length) return new Map();

  const uporabniki = await database.collection('Users').find(
    { _id: { $in: idji } },
    { projection: { name: 1, username: 1 } }
  ).toArray();

  return new Map(uporabniki.map(u => [u._id.toString(), {
    ime: imeAvtorja(u),
    username: u.username || ''
  }]));
}

//Ime iz mape avtorjev; stari klici so pričakovali niz
function imeIzMape(mapa, id) {
  const v = mapa.get(String(id));
  return (v && v.ime) || '';
}

//Uporabniško ime za povezavo na javni profil
function usernameIzMape(mapa, id) {
  const v = mapa.get(String(id));
  return (v && v.username) || '';
}

//Največja dolžina besedila komentarja
const DOLZINA_KOMENTARJA = 2000;

//Ploski komentar za odjemalca; drevo zgradi brskalnik, števci brez tujih id-jev
function zapisKomentarja(k, imena, jaz) {
  const vsec = (k.likes || []).map(x => x.toString());
  const nevsec = (k.dislikes || []).map(x => x.toString());
  const odstranjen = !!k.odstranjen;
  const izbrisan = !!k.izbrisan || odstranjen;
  const razlog = typeof k.razlogOdstranitve === 'string' ? k.razlogOdstranitve : '';

  return {
    id: k._id.toString(),
    nadrejeno: k.parentId ? k.parentId.toString() : null,
    // Izbrisan komentar z odgovori skrije avtorja in povezavo na profil
    avtorId: izbrisan ? '' : String(k.authorId), // ključ v mapi ocen ob komentarjih
    avtor: izbrisan ? '' : imeIzMape(imena, k.authorId),
    uporabniskoIme: izbrisan ? '' : usernameIzMape(imena, k.authorId),
    besedilo: odstranjen
      ? ('Ta komentar je bil odstranjen zaradi prijave. Razlog: ' + (razlog || '–'))
      : izbrisan ? '[izbrisano]' : (k.text || ''),
    datum: k.createdAt || null,
    vsec: vsec.length,
    nevsec: nevsec.length,
    moj: vsec.includes(jaz) ? 'vsec' : nevsec.includes(jaz) ? 'nevsec' : null,
    svoj: !izbrisan && String(k.authorId) === jaz, // gumbi Uredi/Izbriši samo avtorju
    urejeno: !izbrisan && !!k.editedAt,
    izbrisan
  };
}

//Podatki kartice brez poti do datoteke; ocena in shranitev prideta iz zbirk
function karticaZapiska(m, avtor, shranjeno, ocena, shranitev) {
  const sol = poljaSolstva(m);
  return {
    id: m._id.toString(),
    naslov: m.originalName || 'Zapisek',
    predmet: sol.predmet,
    tema: sol.tema,
    filtri: sol.filtri,
    snov: sol.snov,
    tip: oznakaDatoteke(m.fileType),
    ocena: ocena ? ocena.vrednost : null,
    ocen: ocena ? ocena.stevilo : 0,
    shranitev: shranitev || 0, // koliko uporabnikov ima zapisek shranjen
    avtor: (avtor && avtor.ime) || avtor || m.user || '',
    uporabniskoIme: (avtor && avtor.username) || m.user || '',
    datum: m.uploadDate || null,
    shranjeno: !!shranjeno
  };
}

//Kartica na profilu, z oceno iz zbirke Ratings
function karticaProfila(m, ocena) {
  const sol = poljaSolstva(m);
  return {
    id: m._id.toString(),
    naslov: m.originalName || 'Zapisek',
    predmet: sol.predmet,
    tema: sol.tema,
    tip: oznakaDatoteke(m.fileType),
    ocena: ocena ? ocena.vrednost : null,
    ocen: ocena ? ocena.stevilo : 0,
    odstranjen: !!m.odstranjen
  };
}

//Veljavni id-ji iz polja saved na uporabniku
function idjiShranjenih(u) {
  return (Array.isArray(u?.saved) ? u.saved : [])
    .filter(x => ObjectId.isValid(String(x)))
    .map(x => new ObjectId(String(x)));
}

//Množica id-jev zapiskov, ki jih je prijavljeni uporabnik shranil
async function shranjeniNiz(req) {
  const id = idSeje(req);

  if (!id) return new Set();

  const u = await database.collection('Users').findOne(
    { _id: id },
    { projection: { saved: 1 } }
  );

  return new Set(idjiShranjenih(u).map(x => String(x)));
}

// ==========================================
// ZAGON STREŽNIKA
// ==========================================

// Produkcija brez skrivnosti seje se ne zažene.
if (process.env.NODE_ENV === 'production' && !process.env.SESSION_SECRET) {
  console.error('Manjka SESSION_SECRET');
  process.exit(1);
}

(async () => {
  try {
    await zagonBaze();

    const sessionMiddleware = session({
      secret: process.env.SESSION_SECRET ||
        'dev-skrivnost-spremeni-v-produkciji',

      resave: false,
      saveUninitialized: false,
      rolling: true,

      store: MongoStore.create({
        client,
        dbName: 'StudyShare',
        // TTL v sekundah; usklajen s cookie.maxAge.
        ttl: TRAJANJE_SEJE_MS / 1000
      }),

      cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production',
        maxAge: TRAJANJE_SEJE_MS
      }
    });

    app.use(sessionMiddleware);

    // Stisne HTML, CSS, JS in JSON; slike in PDF ostanejo nespremenjeni.
    app.use(compression());

    app.use(express.urlencoded({ extended: true }));
    app.use(express.json());

    app.use(express.static(
      path.join(__dirname, 'public')
    ));

    // Uradni podatki o šolah, samo za branje; odjemalec jih naloži enkrat.
    // ETag ostane privzet; Cache-Control dovoli predpomnjenje velikega JSON.
    app.use('/data', express.static(path.join(__dirname, 'data'), {
      etag: true,
      lastModified: true,
      maxAge: '1d',
      setHeaders: (res) => {
        res.setHeader('Cache-Control', 'public, max-age=86400');
      }
    }));

    // ==========================================
    // STRANI
    // ==========================================

    app.get('/', (req, res) => {
      if (req.session.userId) {
        return res.redirect('/main');
      }

      res.sendFile(
        path.join(__dirname, 'public', 'login.html')
      );
    });

    // Pravne strani so javne, tudi pred prijavo
    app.get('/zasebnost', (req, res) => {
      res.sendFile(path.join(__dirname, 'public', 'zasebnost.html'));
    });

    app.get('/pogoji', (req, res) => {
      res.sendFile(path.join(__dirname, 'public', 'pogoji.html'));
    });

    // Smernice in pomoč sta javni, enako kot pogoji in zasebnost
    app.get('/smernice', (req, res) => {
      res.sendFile(path.join(__dirname, 'public', 'smernice.html'));
    });

    app.get('/pomoc', (req, res) => {
      res.sendFile(path.join(__dirname, 'public', 'pomoc.html'));
    });

    app.get('/main', zahtevajStran, (req, res) => {
      res.sendFile(
        path.join(__dirname, 'private', 'main.html')
      );
    });

    //Stran profila, samo za prijavljene
    app.get('/profil', zahtevajStran, (req, res) => {
      res.sendFile(
        path.join(__dirname, 'private', 'profil.html')
      );
    });

    //Javni profil kateregakoli uporabnika; neznano ime vrne 404
    app.get('/uporabnik/:username', zahtevajStran, async (req, res) => {
      try {
        const u = await database.collection('Users').findOne(
          { username: req.params.username },
          { projection: { _id: 1 } }
        );

        if (!u) {
          return res.status(404).sendFile(
            path.join(__dirname, 'private', 'uporabnik.html')
          );
        }

        // Lastni javni naslov preusmeri na stran Moj profil
        if (String(u._id) === String(req.session.userId)) return res.redirect('/profil');

        res.sendFile(path.join(__dirname, 'private', 'uporabnik.html'));
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    //Brskanje po zapiskih, samo za prijavljene
    app.get('/zapiski', zahtevajStran, (req, res) => {
      res.sendFile(path.join(__dirname, 'private', 'zapiski.html'));
    });

    //Stran enega zapiska; predogled bere obstoječo pot datoteke
    app.get('/zapiski/:id', zahtevajStran, async (req, res) => {
      if (!ObjectId.isValid(req.params.id)) return res.redirect('/zapiski');

      try {
        const m = await database.collection('Materials').findOne(
          { _id: new ObjectId(req.params.id) },
          { projection: { userId: 1, odstranjen: 1 } }
        );

        // Odstranjen zapisek je za druge 404; lastnik vidi obvestilo z razlogom.
        if (!m || (m.odstranjen && String(m.userId) !== String(req.session.userId))) {
          return posljiNapakoHtml(res, 404);
        }

        res.sendFile(path.join(__dirname, 'private', 'zapisek.html'));
      } catch (e) {
        console.error(e);
        posljiNapakoHtml(res, 500);
      }
    });

    // Admin stran samo za administratorje iz baze; ostali dobijo 403.
    app.get('/admin', zahtevajStran, async (req, res) => {
      try {
        if (!(await jeAdmin(idSeje(req)))) return posljiNapakoHtml(res, 403);

        res.sendFile(path.join(__dirname, 'private', 'admin.html'));
      } catch (e) {
        console.error(e);
        posljiNapakoHtml(res, 500);
      }
    });

    // ==========================================
    // REGISTRACIJA
    // ==========================================

    app.post('/api/register', omejitevPrijave, async (req, res) => {
      try {
        const username = (req.body.username || '').trim();
        const email = (req.body.email || '').trim().toLowerCase();
        const geslo = req.body.password || '';
        const napaka = napakaRegistracije(username, email, geslo);

        if (napaka) {
          return res.status(400).json({ napaka });
        }

        // Soglasje s pogoji in zasebnostjo je obvezno
        if (req.body.pogoji !== true && req.body.pogoji !== 'true' && req.body.pogoji !== 'on') {
          return res.status(400).json({
            napaka: 'Za registracijo se strinjajte s pogoji uporabe in politiko zasebnosti'
          });
        }

        const passwordHash = await bcrypt.hash(geslo, 10);

        const r = await database.collection('Users').insertOne({
          username,
          email,
          passwordHash,
          bio: '',
          following: [],
          saved: [], // id-ji shranjenih zapiskov
          createdAt: new Date()
        });

        prijaviUporabnika(
          req,
          res,
          r.insertedId,
          username
        );

      } catch (e) {
        if (e.code === 11000) {
          return res.status(409).json({
            napaka: 'E-pošta ali uporabniško ime je že zasedeno'
          });
        }

        console.error(e);

        res.status(500).json({
          napaka: 'Napaka strežnika'
        });
      }
    });

    // ==========================================
    // PRIJAVA
    // ==========================================

    app.post('/api/login', omejitevPrijave, async (req, res) => {
      try {
        const email = (req.body.email || '').trim().toLowerCase();

        const u = await database.collection('Users').findOne({
          email
        });

        if (
          !u ||
          !(await bcrypt.compare(
            req.body.password || '',
            u.passwordHash
          ))
        ) {
          return res.status(401).json({
            napaka: 'Napačna e-pošta ali geslo'
          });
        }

        prijaviUporabnika(
          req,
          res,
          u._id,
          u.username
        );

      } catch (e) {
        console.error(e);

        res.status(500).json({
          napaka: 'Napaka strežnika'
        });
      }
    });

    // ==========================================
    // ODJAVA
    // ==========================================

    app.post('/api/logout', (req, res) => {
      req.session.destroy(() => {
        res.clearCookie('connect.sid');

        res.json({ ok: true });
      });
    });

    // Trajni izbris računa; potrditev je geslo ali uporabniško ime
    app.post('/api/racun/izbris', zahtevajPrijavo, omejitevDejanj, async (req, res) => {
      try {
        const uid = idSeje(req);

        if (!uid) return res.status(401).json({ napaka: 'Potrebna je prijava' });

        const u = await database.collection('Users').findOne({ _id: uid });

        if (!u) return res.status(401).json({ napaka: 'Uporabnik ne obstaja' });

        // Zadnji admin ne sme izginiti, sicer ni več nikogar za moderacijo.
        if (u.admin === true) {
          const n = await database.collection('Users').countDocuments({ admin: true });
          if (n <= 1) {
            return res.status(400).json({ napaka: 'Zadnji administrator ne more izbrisati računa' });
          }
        }

        const potrditev = String(req.body.potrditev || '');
        const gesloOk = potrditev && await bcrypt.compare(potrditev, u.passwordHash);

        if (!gesloOk && potrditev !== u.username) {
          return res.status(400).json({ napaka: 'Za izbris vpišite geslo ali uporabniško ime' });
        }

        await izbrisiRacun(uid);

        req.session.destroy(() => {
          res.clearCookie('connect.sid');
          res.json({ ok: true });
        });
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    // ==========================================
    // KDO SEM
    // ==========================================

    app.get('/api/me', zahtevajPrijavo, async (req, res) => {
      const u = await database.collection('Users').findOne(
        {
          _id: new ObjectId(req.session.userId)
        },
        {
          projection: { passwordHash: 0 }
        }
      );

      if (!u) {
        return res.status(401).json({
          napaka: 'Uporabnik ne obstaja'
        });
      }

      // Odjemalec rabi samo zastavico za povezavo; urejanje admin ni tu.
      res.json({ ...u, admin: u.admin === true });
    });

    //Profil: ime, fakulteta, opis, statistika, lastni in shranjeni zapiski
    app.get('/api/profil', zahtevajPrijavo, async (req, res) => {
      try {
        const id = idSeje(req);

        if (!id) return res.status(401).json({ napaka: 'Potrebna je prijava' });

        const u = await database.collection('Users').findOne(
          { _id: id },
          { projection: { passwordHash: 0 } }
        );

        if (!u) return res.status(401).json({ napaka: 'Uporabnik ne obstaja' });

        const pogoj = { userId: id };
        const savedIdji = idjiShranjenih(u);
        // Id-ji avtorjev, ki jim ta uporabnik sledi
        const following = (Array.isArray(u.following) ? u.following : [])
          .filter(x => ObjectId.isValid(String(x)))
          .map(x => new ObjectId(String(x)));
        const col = database.collection('Materials');
        const users = database.collection('Users');
        const projekcija = {
          originalName: 1, subject: 1, topic: 1, program: 1, year: 1, fileType: 1,
          faculty: 1, stopnja: 1, fakulteta: 1, smer: 1, letnik: 1, predmet: 1,
          odstranjen: 1, razlogOdstranitve: 1
        };
        //Manjkajoči zapiski se ne vrnejo, zato števec ujema kartice
        const [stevilo, zapiski, najdeni, povprecje, stSledilcev, avtorji, stevila] = await Promise.all([
          col.countDocuments(pogoj),
          col.find(pogoj, { projection: projekcija }).sort({ uploadDate: -1 }).limit(60).toArray(),
          savedIdji.length
            ? col.find(zVidnimi({ _id: { $in: savedIdji } }), { projection: projekcija }).toArray()
            : [],
          povprecjeAvtorja(id),
          // Sledilci so uporabniki, ki imajo tega v polju following
          users.countDocuments({ following: id }),
          following.length
            ? users.find(
              { _id: { $in: following } },
              { projection: { name: 1, username: 1, faculty: 1 } }
            ).toArray()
            : [],
          following.length
            ? col.aggregate([
              { $match: { userId: { $in: following }, ...NI_ODSTRANJEN } },
              { $group: { _id: '$userId', n: { $sum: 1 } } }
            ]).toArray()
            : []
        ]);
        //Ocene kartic iz zbirke Ratings, ne iz polja na gradivu
        const ocene = await ocenaZapiska([...zapiski, ...najdeni].map(m => m._id));
        const mesto = new Map(savedIdji.map((x, i) => [String(x), i]));
        const shranjeni = najdeni
          .sort((a, b) => mesto.get(String(b._id)) - mesto.get(String(a._id)))
          .map(m => karticaProfila(m, ocene.get(String(m._id))));
        const stZapiskov = new Map(stevila.map(v => [String(v._id), v.n]));
        const mestoS = new Map(following.map((x, i) => [String(x), i]));
        // Zadnji sledeni avtorji so prvi; število je število njihovih zapiskov
        const sledeni = avtorji
          .sort((a, b) => mestoS.get(String(b._id)) - mestoS.get(String(a._id)))
          .map(a => ({
            id: a._id.toString(),
            ime: imeAvtorja(a),
            username: a.username || '',
            fakulteta: typeof a.faculty === 'string' ? a.faculty : '',
            zapiskov: stZapiskov.get(String(a._id)) || 0
          }));

        //Ime za prikaz je ločeno od uporabniškega imena za prijavo
        res.json({
          ime: (typeof u.name === 'string' && u.name.trim()) ? u.name.trim() : u.username,
          username: u.username || '',
          fakulteta: typeof u.faculty === 'string' ? u.faculty : '',
          bio: typeof u.bio === 'string' ? u.bio : '',
          vloga: prikaziVlogo(u),
          ocena: prikaziOceno({ avgRating: povprecje }),
          sledilci: prikaziSledilce({ followers: stSledilcev }),
          sledeni,
          stevilo,
          zapiski: zapiski.map(m => karticaProfila(m, ocene.get(String(m._id)))),
          shranjeni
        });
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    //Shrani ime, fakulteto in opis profila v Users
    app.post('/api/profil', zahtevajPrijavo, async (req, res) => {
      try {
        const id = idSeje(req);

        if (!id) return res.status(401).json({ napaka: 'Potrebna je prijava' });

        const ime = String(req.body.name || '').trim();
        const fakulteta = String(req.body.faculty || '').trim();
        const bio = String(req.body.bio || '').trim();

        if (!ime || ime.length > 80) {
          return res.status(400).json({ napaka: 'Vnesite ime (največ 80 znakov)' });
        }

        if (fakulteta.length > 120 || bio.length > 400) {
          return res.status(400).json({ napaka: 'Fakulteta ali opis je predolg' });
        }

        const r = await database.collection('Users').updateOne(
          { _id: id },
          { $set: { name: ime, faculty: fakulteta, bio } }
        );

        if (!r.matchedCount) return res.status(401).json({ napaka: 'Uporabnik ne obstaja' });

        res.json({ ok: true });
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    //Javni podatki profila: brez e-pošte, gesla in ostalih zasebnih polj
    app.get('/api/uporabniki/:username', zahtevajPrijavo, async (req, res) => {
      try {
        const jaz = idSeje(req);

        if (!jaz) return res.status(401).json({ napaka: 'Potrebna je prijava' });

        const u = await database.collection('Users').findOne(
          { username: req.params.username },
          { projection: { username: 1, name: 1, bio: 1, following: 1 } }
        );

        if (!u) return res.status(404).json({ napaka: 'Uporabnik ne obstaja' });

        const pogoj = zVidnimi({ userId: u._id });
        const col = database.collection('Materials');
        const projekcija = {
          originalName: 1, subject: 1, topic: 1, program: 1, year: 1, fileType: 1,
          faculty: 1, stopnja: 1, fakulteta: 1, smer: 1, letnik: 1, predmet: 1
        };
        const [stevilo, zapiski, stSledilcev, jazU] = await Promise.all([
          col.countDocuments(pogoj),
          col.find(pogoj, { projection: projekcija }).sort({ uploadDate: -1 }).limit(60).toArray(),
          // Sledilci so uporabniki, ki imajo tega v polju following
          database.collection('Users').countDocuments({ following: u._id }),
          database.collection('Users').findOne({ _id: jaz }, { projection: { following: 1 } })
        ]);
        const ocene = await ocenaZapiska(zapiski.map(m => m._id));
        const following = Array.isArray(u.following) ? u.following : [];

        res.json({
          id: u._id.toString(),
          username: u.username,
          ime: imeAvtorja(u),
          bio: typeof u.bio === 'string' ? u.bio : '',
          sledilci: stSledilcev,
          sledi: following.filter(x => ObjectId.isValid(String(x))).length,
          stevilo,
          zapiski: zapiski.map(m => karticaProfila(m, ocene.get(String(m._id)))),
          svoj: String(u._id) === String(jaz),
          sledim: (jazU?.following || []).some(x => String(x) === String(u._id))
        });
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    // Preklop sledenja: $addToSet doda id, če ga še ni, sicer ga $pull odstrani
    app.post('/api/uporabniki/:id/sledi', zahtevajPrijavo, async (req, res) => {
      try {
        const uid = idSeje(req);

        if (!uid) return res.status(401).json({ napaka: 'Potrebna je prijava' });
        if (!ObjectId.isValid(req.params.id)) {
          return res.status(404).json({ napaka: 'Uporabnik ne obstaja' });
        }

        const cilj = new ObjectId(req.params.id);

        if (String(cilj) === String(uid)) {
          return res.status(400).json({ napaka: 'Sebi ne morete slediti' });
        }

        const users = database.collection('Users');
        const obstaja = await users.findOne({ _id: cilj }, { projection: { _id: 1 } });

        if (!obstaja) return res.status(404).json({ napaka: 'Uporabnik ne obstaja' });

        // $ne pomeni, da id-ja v following še ni
        const dodan = await users.updateOne(
          { _id: uid, following: { $ne: cilj } },
          { $addToSet: { following: cilj } }
        );

        if (dodan.modifiedCount) return res.json({ sledim: true });

        const odstranjen = await users.updateOne({ _id: uid }, { $pull: { following: cilj } });

        if (!odstranjen.matchedCount) {
          return res.status(401).json({ napaka: 'Uporabnik ne obstaja' });
        }

        res.json({ sledim: false });
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    // Zadnjih 10 obvestil in število neprebranih za rdečo piko
    app.get('/api/obvestila', zahtevajPrijavo, async (req, res) => {
      try {
        const uid = idSeje(req);

        if (!uid) return res.status(401).json({ napaka: 'Potrebna je prijava' });

        const col = database.collection('Notifications');
        const vsa = await col.find({ userId: uid }).sort({ createdAt: -1 }).limit(40).toArray();
        const idjiM = vsa.map(n => n.materialId).filter(Boolean);
        const gradiva = idjiM.length
          ? await database.collection('Materials').find(
            zVidnimi({ _id: { $in: idjiM } }),
            { projection: { originalName: 1 } }
          ).toArray()
          : [];
        const naslovi = new Map(gradiva.map(m => [String(m._id), m.originalName || 'Zapisek']));
        // Obvestila odstranjenih zapiskov skrijemo; štejemo samo vidna.
        const vidna = vsa.filter(n => naslovi.has(String(n.materialId)));
        const seznam = vidna.slice(0, 10);
        const neprebranih = vidna.filter(n => !n.read).length;
        const imena = await imenaAvtorjev(seznam.map(n => ({ userId: n.authorId })));

        res.json({
          neprebranih,
          obvestila: seznam.map(n => ({
            id: n._id.toString(),
            materialId: String(n.materialId),
            avtor: imeIzMape(imena, n.authorId),
            naslov: naslovi.get(String(n.materialId)) || 'Zapisek',
            datum: n.createdAt,
            prebrano: !!n.read
          }))
        });
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    // Označi eno obvestilo (telo.id) ali vsa obvestila uporabnika kot prebrana
    app.post('/api/obvestila/prebrano', zahtevajPrijavo, async (req, res) => {
      try {
        const uid = idSeje(req);

        if (!uid) return res.status(401).json({ napaka: 'Potrebna je prijava' });

        const pogoj = { userId: uid };

        if (req.body && req.body.id != null && req.body.id !== '') {
          if (!ObjectId.isValid(req.body.id)) {
            return res.status(400).json({ napaka: 'Obvestilo ne obstaja' });
          }

          pogoj._id = new ObjectId(req.body.id);
        }

        await database.collection('Notifications').updateMany(pogoj, { $set: { read: true } });
        res.json({ ok: true });
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    // Zadnjih 6 zapiskov avtorjev iz polja following; novo pomeni, da še ni v opened
    app.get('/api/vir', zahtevajPrijavo, async (req, res) => {
      try {
        const uid = idSeje(req);

        if (!uid) return res.status(401).json({ napaka: 'Potrebna je prijava' });

        const u = await database.collection('Users').findOne(
          { _id: uid },
          { projection: { following: 1, opened: 1, saved: 1 } }
        );
        const following = (Array.isArray(u?.following) ? u.following : [])
          .filter(x => ObjectId.isValid(String(x)))
          .map(x => new ObjectId(String(x)));

        if (!following.length) return res.json({ sledim: false, zapiski: [] });

        const seznam = await database.collection('Materials')
          .find(zVidnimi({ userId: { $in: following } }))
          .sort({ uploadDate: -1 })
          .limit(6)
          .toArray();
        const odprti = new Set((u.opened || []).map(x => String(x)));
        const shranjeni = new Set(idjiShranjenih(u).map(x => String(x)));
        const idji = seznam.map(m => m._id);
        const [imena, ocene, shranitve] = await Promise.all([
          imenaAvtorjev(seznam),
          ocenaZapiska(idji),
          steviloShranjenih(idji)
        ]);

        res.json({
          sledim: true,
          zapiski: seznam.map(m => ({
            ...karticaZapiska(
              m,
              imena.get(String(m.userId)),
              shranjeni.has(String(m._id)),
              ocene.get(String(m._id)),
              shranitve.get(String(m._id)) || 0
            ),
            novo: !odprti.has(String(m._id))
          }))
        });
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    // ==========================================
    // NALAGANJE GRADIVA
    // ==========================================

    app.post(
      '/api/gradivo',
      zahtevajPrijavo,
      naloziDatoteko,
      async (req, res) => {

        let shranjena;
        let vnos;

        try {
          // Multer je že prebral vsa polja, zato vrstni red v obrazcu ni pomemben.
          const izbira = solstvo.preveri(podatkiSol, req.body);
          const snov = String(req.body.snov || '').trim();

          if (izbira.napaka || !req.file || snov.length > 200) {
            return res.status(400).json({
              napaka: izbira.napaka || (snov.length > 200
                ? 'Snov je predolga (največ 200 znakov).'
                : 'Izberite stopnjo, smer, letnik, predmet in datoteko.')
            });
          }

          const uporabnik = await database.collection('Users').findOne({
            _id: new ObjectId(req.session.userId)
          });

          if (!uporabnik) {
            return res.status(401).json({
              napaka: 'Uporabnik ne obstaja.'
            });
          }

          // Končnica mora ustrezati dejanskim začetnim bajtom datoteke.
          const koncnica = path.extname(req.file.originalname).toLowerCase();
          const pricakovan = (koncnica === '.jpg' || koncnica === '.jpeg')
            ? 'jpg'
            : koncnica.slice(1);

          if (tipIzBajtov(req.file.buffer) !== pricakovan) {
            return res.status(400).json({
              napaka: 'Datoteka ni veljaven PDF, JPG ali PNG.'
            });
          }

          shranjena = await shraniDatoteko(req.file);

          // Podatki za MongoDB.
          const gradivo = {
            userId: uporabnik._id,
            user: uporabnik.username,

            // Nova veriga filtrov. subject ostane, da iskanje najde tudi predmet.
            stopnja: izbira.stopnja,
            fakulteta: izbira.fakulteta,
            smer: izbira.smer,
            letnik: izbira.letnik,
            predmet: izbira.predmet,
            subject: izbira.predmet,
            topic: snov,

            originalName: req.file.originalname
              .split('.')
              .slice(0, -1)
              .join('.'),

            gridFsId: shranjena.id,

            fileType: shranjena.koncnica.slice(1),

            report: [],
            avgRating: 0.0,
            ratingCount: 0,

            uploadDate: new Date()
          };

          vnos = await database.collection('Materials').insertOne(gradivo);

          // Obvestila so ločena: napaka ne sme izbrisati že shranjenega zapiska in datoteke.
          try {
            const sledilci = await database.collection('Users').find(
              { following: uporabnik._id },
              { projection: { _id: 1 } }
            ).toArray();

            if (sledilci.length) {
              await database.collection('Notifications').insertMany(sledilci.map(s => ({
                userId: s._id,
                materialId: vnos.insertedId,
                authorId: uporabnik._id,
                createdAt: new Date(),
                read: false
              })));
            }
          } catch (e) {
            console.error('Obvestil sledilcem ni bilo mogoče poslati:', e);
          }

          res.json({ ok: true });

        } catch (e) {
          console.error('Napaka pri shranjevanju gradiva:', e);

          // Zapisek v Materials ni nastal, zato datoteka v GridFS ne sme ostati.
          if (shranjena && !vnos) await odstraniDatoteko(shranjena.id);

          res.status(500).json({
            napaka: 'Napaka strežnika'
          });
        }
      }
    );

    //Seznam zapiskov: filtri, iskanje, razvrstitev in strani po 6
    app.get('/api/zapiski', zahtevajPrijavo, async (req, res) => {
      try {
        const q = String(req.query.q || '').trim().slice(0, 80);
        const stopnja = String(req.query.stopnja || '').trim();
        const fakulteta = String(req.query.fakulteta || '').trim();
        const smer = String(req.query.smer || '').trim();
        const letnik = String(req.query.letnik || '').trim();
        const predmet = String(req.query.predmet || '').trim();
        const tip = String(req.query.tip || '').trim().toLowerCase();
        const stran = Math.max(1, parseInt(String(req.query.stran || '1'), 10) || 1);
        const naStran = 6;
        const col = database.collection('Materials');
        const klavzule = [];

        // Vsak izbran nivo zoži seznam; prazni nivoji se ne upoštevajo.
        // Stari zapiski nimajo stopnja/fakulteta, ampak educationalInstitution in faculty/institution.
        if (stopnja) {
          klavzule.push({
            $or: [
              { stopnja },
              { stopnja: { $exists: false }, educationalInstitution: stopnja }
            ]
          });
        }
        if (fakulteta) {
          // Nova oznaka je "Članica (UL)", stara polja hranijo samo ime članice.
          const brezUniverze = fakulteta.replace(/\s+\([^)]*\)\s*$/, '');
          klavzule.push({
            $or: [
              { fakulteta },
              { faculty: fakulteta },
              { institution: fakulteta },
              { faculty: brezUniverze },
              { institution: brezUniverze }
            ]
          });
        }
        if (smer) klavzule.push({ smer });
        if (letnik && Number.isInteger(Number(letnik))) klavzule.push({ letnik: Number(letnik) });
        // Predmet zadene novo polje ali predmet starega zapiska.
        if (predmet) klavzule.push({ $or: [{ predmet }, { subject: predmet }] });
        if (tip === 'jpg' || tip === 'jpeg') klavzule.push({ fileType: { $in: ['jpg', 'jpeg'] } });
        else if (tip === 'pdf' || tip === 'png') klavzule.push({ fileType: tip });

        // Iskanje po naslovu, predmetu, snovi in novi verigi.
        if (q) {
          const r = ujemanje(q);
          klavzule.push({
            $or: [
              { originalName: r },
              { subject: r },
              { predmet: r },
              { topic: r },
              { program: r },
              { year: r },
              { stopnja: r },
              { fakulteta: r },
              { smer: r }
            ]
          });
        }

        const pogoj = zVidnimi(klavzule.length ? { $and: klavzule } : {});
        //Razvrstitev po shranjenem povprečju; zapiski brez ocene (0) so na koncu
        const poOceni = String(req.query.sort || '') === 'ocena';

        const [skupaj, shranjeni] = await Promise.all([
          col.countDocuments(pogoj),
          shranjeniNiz(req)
        ]);

        const stranOk = Math.min(stran, Math.max(1, Math.ceil(skupaj / naStran) || 1));
        const preskok = (stranOk - 1) * naStran;
        // Shranjeno povprečje; 0 postavi neocenjene za vse, ki imajo vsaj eno oceno
        const seznam = poOceni
          ? await col.find(pogoj).sort({ avgRating: -1, uploadDate: -1 }).skip(preskok).limit(naStran).toArray()
          : await col.find(pogoj).sort({ uploadDate: -1 }).skip(preskok).limit(naStran).toArray();
        const idjiStrani = seznam.map(m => m._id);
        const [imena, ocene, shranitve] = await Promise.all([
          imenaAvtorjev(seznam),
          ocenaZapiska(idjiStrani),
          steviloShranjenih(idjiStrani)
        ]);

        res.json({
          skupaj,
          stran: stranOk,
          naStran,
          zapiski: seznam.map(m => karticaZapiska(
            m,
            imena.get(String(m.userId)),
            shranjeni.has(String(m._id)),
            ocene.get(String(m._id)),
            shranitve.get(String(m._id)) || 0
          ))
        });
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    //Podrobnosti enega zapiska za stransko ploščo
    app.get('/api/zapiski/:id', zahtevajPrijavo, async (req, res) => {
      try {
        if (!ObjectId.isValid(req.params.id)) {
          return res.status(404).json({ napaka: 'Zapisek ne obstaja' });
        }

        const m = await database.collection('Materials').findOne({
          _id: new ObjectId(req.params.id)
        });

        if (!m) return res.status(404).json({ napaka: 'Zapisek ne obstaja' });

        const uid = idSeje(req);
        const svoj = String(m.userId) === String(req.session.userId);

        // Odstranjen zapisek vidi samo lastnik, z razlogom in brez datoteke.
        if (m.odstranjen && !svoj) {
          return res.status(404).json({ napaka: 'Zapisek ne obstaja' });
        }

        // Ogled zapišemo v opened in hkrati označimo obvestilo tega zapiska
        const [imena, shranjeni, ocene, shranitve, moja, jaz] = await Promise.all([
          imenaAvtorjev([m]),
          shranjeniNiz(req),
          ocenaZapiska([m._id]),
          steviloShranjenih([m._id]),
          database.collection('Ratings').findOne({
            materialId: m._id,
            userId: uid
          }),
          uid
            ? database.collection('Users').findOneAndUpdate(
              { _id: uid },
              { $addToSet: { opened: m._id } },
              { projection: { following: 1 }, returnDocument: 'before' }
            )
            : null,
          uid
            ? database.collection('Notifications').updateMany(
              { userId: uid, materialId: m._id, read: false },
              { $set: { read: true } }
            )
            : null
        ]);
        const kartica = karticaZapiska(
          m,
          imena.get(String(m.userId)),
          shranjeni.has(String(m._id)),
          ocene.get(String(m._id)),
          shranitve.get(String(m._id)) || 0
        );

        //Lastnik nima gumba za oceno; prejšnja ocena napolni okno
        kartica.svoj = svoj;
        kartica.odstranjen = !!m.odstranjen;
        kartica.razlogOdstranitve = m.odstranjen ? (m.razlogOdstranitve || '') : '';
        kartica.avtorId = String(m.userId);
        kartica.uporabniskoIme = usernameIzMape(imena, m.userId) || m.user || '';
        kartica.sledim = (jaz?.following || []).some(x => String(x) === String(m.userId));
        kartica.moja = moja ? { zvezdice: moja.stars, besedilo: moja.text } : null;
        // Surova veriga za obrazec urejanja; kartica sama je ne potrebuje
        kartica.stopnja = m.stopnja || '';
        kartica.fakulteta = m.fakulteta || '';
        kartica.smer = m.smer || '';
        kartica.letnik = m.letnik || '';
        res.json(kartica);
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    //Uredi naslov, opis in verigo izobraževanja; datoteka ostane
    app.post('/api/zapiski/:id/uredi', zahtevajPrijavo, omejitevDejanj, async (req, res) => {
      try {
        const uid = idSeje(req);

        if (!uid) return res.status(401).json({ napaka: 'Potrebna je prijava' });
        if (!ObjectId.isValid(req.params.id)) {
          return res.status(404).json({ napaka: 'Zapisek ne obstaja' });
        }

        const mid = new ObjectId(req.params.id);
        const m = await database.collection('Materials').findOne(
          { _id: mid },
          { projection: { userId: 1, odstranjen: 1 } }
        );

        if (!m) return res.status(404).json({ napaka: 'Zapisek ne obstaja' });
        if (m.odstranjen) return res.status(403).json({ napaka: 'Odstranjenega zapiska ni mogoče urejati' });
        // Urejanje je dovoljeno samo avtorju
        if (String(m.userId) !== String(uid)) {
          return res.status(403).json({ napaka: 'Zapisek lahko ureja samo avtor' });
        }

        const naslov = String(req.body.naslov || '').trim();
        const opis = String(req.body.opis || '').trim();
        const izbira = solstvo.preveri(podatkiSol, req.body);

        if (!naslov || naslov.length > 200) {
          return res.status(400).json({ napaka: 'Vnesite naslov (največ 200 znakov)' });
        }
        if (opis.length > 200) {
          return res.status(400).json({ napaka: 'Opis je predolg (največ 200 znakov)' });
        }
        if (izbira.napaka) return res.status(400).json({ napaka: izbira.napaka });

        await database.collection('Materials').updateOne(
          { _id: mid },
          { $set: {
            originalName: naslov,
            topic: opis,
            stopnja: izbira.stopnja,
            fakulteta: izbira.fakulteta,
            smer: izbira.smer,
            letnik: izbira.letnik,
            predmet: izbira.predmet,
            subject: izbira.predmet
          } }
        );

        res.json({ ok: true });
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    //Izbriše lastni zapisek, datoteko v GridFS in povezane zapise
    app.delete('/api/zapiski/:id', zahtevajPrijavo, omejitevDejanj, async (req, res) => {
      try {
        const uid = idSeje(req);

        if (!uid) return res.status(401).json({ napaka: 'Potrebna je prijava' });
        if (!ObjectId.isValid(req.params.id)) {
          return res.status(404).json({ napaka: 'Zapisek ne obstaja' });
        }

        const mid = new ObjectId(req.params.id);
        const m = await database.collection('Materials').findOne({ _id: mid });

        if (!m) return res.status(404).json({ napaka: 'Zapisek ne obstaja' });
        // Brisanje je dovoljeno samo avtorju
        if (String(m.userId) !== String(uid)) {
          return res.status(403).json({ napaka: 'Zapisek lahko izbriše samo avtor' });
        }

        await database.collection('Materials').deleteOne({ _id: mid });
        // Stari zapiski morda nimajo gridFsId; manjkajoča datoteka ne sme sesuti brisanja
        await odstraniDatoteko(m.gridFsId);
        await Promise.all([
          database.collection('Comments').deleteMany({ materialId: mid }),
          database.collection('Ratings').deleteMany({ materialId: mid }),
          database.collection('Notifications').deleteMany({ materialId: mid }),
          // Shranjeni in že odprti zapiski na uporabnikih
          database.collection('Users').updateMany(
            {},
            { $pull: { saved: mid, opened: mid } }
          )
        ]);

        res.json({ ok: true });
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    //Preklop shranjenosti: $addToSet doda id, če ga še ni, sicer ga $pull odstrani
    app.post('/api/zapiski/:id/shrani', zahtevajPrijavo, async (req, res) => {
      try {
        const uid = idSeje(req);

        if (!uid) return res.status(401).json({ napaka: 'Potrebna je prijava' });
        if (!ObjectId.isValid(req.params.id)) {
          return res.status(404).json({ napaka: 'Zapisek ne obstaja' });
        }

        const mid = new ObjectId(req.params.id);
        const obstaja = await database.collection('Materials').findOne(
          { _id: mid },
          { projection: { _id: 1, odstranjen: 1 } }
        );

        if (!obstaja) return res.status(404).json({ napaka: 'Zapisek ne obstaja' });
        if (obstaja.odstranjen) return res.status(404).json({ napaka: 'Zapisek ne obstaja' });

        const users = database.collection('Users');
        // $ne na polju saved pomeni, da id-ja v seznamu še ni
        const dodan = await users.updateOne(
          { _id: uid, saved: { $ne: mid } },
          { $addToSet: { saved: mid } }
        );

        if (dodan.modifiedCount) return res.json({ shranjeno: true });

        const odstranjen = await users.updateOne({ _id: uid }, { $pull: { saved: mid } });

        if (!odstranjen.matchedCount) {
          return res.status(401).json({ napaka: 'Uporabnik ne obstaja' });
        }

        res.json({ shranjeno: false });
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    //Oddaja ali popravek ocene; ena na uporabnika, svojega zapiska ni mogoče oceniti
    app.post('/api/zapiski/:id/ocena', zahtevajPrijavo, async (req, res) => {
      try {
        const uid = idSeje(req);
        const vnos = preveriOceno(req.body);

        if (!uid) return res.status(401).json({ napaka: 'Potrebna je prijava' });
        if (vnos.napaka) return res.status(400).json({ napaka: vnos.napaka });
        if (!ObjectId.isValid(req.params.id)) {
          return res.status(404).json({ napaka: 'Zapisek ne obstaja' });
        }

        const materialId = new ObjectId(req.params.id);
        const m = await database.collection('Materials').findOne(
          { _id: materialId },
          { projection: { userId: 1, odstranjen: 1 } }
        );

        if (!m) return res.status(404).json({ napaka: 'Zapisek ne obstaja' });
        if (m.odstranjen) return res.status(403).json({ napaka: 'Odstranjenega zapiska ni mogoče oceniti' });
        if (String(m.userId) === String(uid)) {
          return res.status(403).json({ napaka: 'Svojega zapiska ne morete oceniti' });
        }

        const filter = { materialId, userId: uid };
        const sprememba = {
          $set: { stars: vnos.zvezdice, text: vnos.besedilo },
          $setOnInsert: { createdAt: new Date() }
        };

        //Edinstveni indeks drži eno vrstico; ob hkratnem vstavljanju ponovimo brez njega
        try {
          await database.collection('Ratings').updateOne(filter, sprememba, { upsert: true });
        } catch (e) {
          if (e.code !== 11000) throw e;
          await database.collection('Ratings').updateOne(filter, { $set: sprememba.$set });
        }

        await osveziOcenoZapiska(materialId);

        res.json({
          ocena: await ocenaZapiska(materialId),
          moja: { zvezdice: vnos.zvezdice, besedilo: vnos.besedilo }
        });
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    //Seznam mnenj, najnovejša prva; imena avtorjev so ločena od id-jev
    app.get('/api/zapiski/:id/ocene', zahtevajPrijavo, async (req, res) => {
      try {
        if (!ObjectId.isValid(req.params.id)) {
          return res.status(404).json({ napaka: 'Zapisek ne obstaja' });
        }

        const materialId = new ObjectId(req.params.id);
        const m = await database.collection('Materials').findOne(
          { _id: materialId },
          { projection: { userId: 1, odstranjen: 1 } }
        );

        if (!m) return res.status(404).json({ napaka: 'Zapisek ne obstaja' });
        if (m.odstranjen && String(m.userId) !== String(req.session.userId)) {
          return res.status(404).json({ napaka: 'Zapisek ne obstaja' });
        }

        const seznam = await database.collection('Ratings')
          .find({ materialId })
          .sort({ createdAt: -1 })
          .toArray();
        const imena = await imenaAvtorjev(seznam.map(o => ({ userId: o.userId })));

        res.json(seznam.map(o => ({
          zvezdice: o.stars,
          avtor: imeIzMape(imena, o.userId),
          uporabniskoIme: usernameIzMape(imena, o.userId),
          datum: o.createdAt,
          besedilo: o.text || ''
        })));
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    //Seznam komentarjev zapiska, od najstarejšega; drevo sestavi odjemalec
    app.get('/api/zapiski/:id/komentarji', zahtevajPrijavo, async (req, res) => {
      try {
        if (!ObjectId.isValid(req.params.id)) {
          return res.status(404).json({ napaka: 'Zapisek ne obstaja' });
        }

        const materialId = new ObjectId(req.params.id);
        const m = await database.collection('Materials').findOne(
          { _id: materialId },
          { projection: { userId: 1, odstranjen: 1 } }
        );

        if (!m) return res.status(404).json({ napaka: 'Zapisek ne obstaja' });
        if (m.odstranjen && String(m.userId) !== String(req.session.userId)) {
          return res.status(404).json({ napaka: 'Zapisek ne obstaja' });
        }

        const [seznam, ocene] = await Promise.all([
          database.collection('Comments').find({ materialId }).sort({ createdAt: 1 }).toArray(),
          //Mapa userId -> zvezdice za zvezdice ob imenu v komentarjih
          database.collection('Ratings').find(
            { materialId },
            { projection: { userId: 1, stars: 1 } }
          ).toArray()
        ]);
        const imena = await imenaAvtorjev(seznam.map(k => ({ userId: k.authorId })));
        const mapa = {};

        for (const o of ocene) mapa[String(o.userId)] = o.stars;

        res.json({
          komentarji: seznam.map(k => zapisKomentarja(k, imena, req.session.userId)),
          ocene: mapa
        });
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    //Nov komentar ali odgovor; starš mora pripadati istemu zapisku
    app.post('/api/zapiski/:id/komentarji', zahtevajPrijavo, async (req, res) => {
      try {
        const uid = idSeje(req);
        const besedilo = String(req.body.besedilo || '').trim();

        if (!uid) return res.status(401).json({ napaka: 'Potrebna je prijava' });
        if (!ObjectId.isValid(req.params.id)) {
          return res.status(404).json({ napaka: 'Zapisek ne obstaja' });
        }
        if (!besedilo) return res.status(400).json({ napaka: 'Komentar ne sme biti prazen' });
        if (besedilo.length > DOLZINA_KOMENTARJA) {
          return res.status(400).json({ napaka: 'Komentar je predolg (največ 2000 znakov)' });
        }

        const materialId = new ObjectId(req.params.id);
        const obstaja = await database.collection('Materials').findOne(
          { _id: materialId },
          { projection: { _id: 1, odstranjen: 1 } }
        );

        if (!obstaja) return res.status(404).json({ napaka: 'Zapisek ne obstaja' });
        if (obstaja.odstranjen) {
          return res.status(403).json({ napaka: 'Na odstranjen zapisek ni mogoče komentirati' });
        }

        let parentId = null;

        //Odgovor je dovoljen le na komentar tega zapiska, poljubno globoko
        if (req.body.nadrejeno) {
          if (!ObjectId.isValid(req.body.nadrejeno)) {
            return res.status(400).json({ napaka: 'Odgovor nima veljavnega komentarja' });
          }

          parentId = new ObjectId(req.body.nadrejeno);
          const stars = await database.collection('Comments').findOne({ _id: parentId, materialId });

          if (!stars) return res.status(400).json({ napaka: 'Odgovor ne sodi k temu zapisku' });
        }

        const doc = {
          materialId,
          parentId,
          authorId: uid,
          text: besedilo,
          createdAt: new Date(),
          likes: [],
          dislikes: []
        };
        const r = await database.collection('Comments').insertOne(doc);
        const imena = await imenaAvtorjev([{ userId: uid }]);

        res.status(201).json(zapisKomentarja(
          { ...doc, _id: r.insertedId },
          imena,
          uid.toString()
        ));
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    //Uredi besedilo lastnega komentarja ali odgovora; prazno ni dovoljeno
    app.post('/api/komentarji/:id/uredi', zahtevajPrijavo, omejitevDejanj, async (req, res) => {
      try {
        const uid = idSeje(req);
        const besedilo = String(req.body.besedilo || '').trim();

        if (!uid) return res.status(401).json({ napaka: 'Potrebna je prijava' });
        if (!ObjectId.isValid(req.params.id)) {
          return res.status(404).json({ napaka: 'Komentar ne obstaja' });
        }
        if (!besedilo) return res.status(400).json({ napaka: 'Komentar ne sme biti prazen' });
        if (besedilo.length > DOLZINA_KOMENTARJA) {
          return res.status(400).json({ napaka: 'Komentar je predolg (največ 2000 znakov)' });
        }

        const col = database.collection('Comments');
        const k = await col.findOne({ _id: new ObjectId(req.params.id) });

        if (!k) return res.status(404).json({ napaka: 'Komentar ne obstaja' });
        if (k.izbrisan || k.odstranjen) return res.status(400).json({ napaka: 'Izbrisanega komentarja ni mogoče urejati' });
        // Urejanje je dovoljeno samo avtorju
        if (String(k.authorId) !== String(uid)) {
          return res.status(403).json({ napaka: 'Komentar lahko ureja samo avtor' });
        }

        const nov = await col.findOneAndUpdate(
          { _id: k._id },
          { $set: { text: besedilo, editedAt: new Date() } },
          { returnDocument: 'after' }
        );
        const imena = await imenaAvtorjev([{ userId: nov.authorId }]);

        res.json(zapisKomentarja(nov, imena, uid.toString()));
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    //Izbriše lastni komentar; z odgovori ostane kot [izbrisano], sicer izgine
    app.post('/api/komentarji/:id/izbrisi', zahtevajPrijavo, omejitevDejanj, async (req, res) => {
      try {
        const uid = idSeje(req);

        if (!uid) return res.status(401).json({ napaka: 'Potrebna je prijava' });
        if (!ObjectId.isValid(req.params.id)) {
          return res.status(404).json({ napaka: 'Komentar ne obstaja' });
        }

        const col = database.collection('Comments');
        const k = await col.findOne({ _id: new ObjectId(req.params.id) });

        if (!k) return res.status(404).json({ napaka: 'Komentar ne obstaja' });
        // Brisanje je dovoljeno samo avtorju
        if (String(k.authorId) !== String(uid)) {
          return res.status(403).json({ napaka: 'Komentar lahko izbriše samo avtor' });
        }
        if (k.izbrisan) return res.json({ ok: true, izbrisan: true });

        const otrok = await col.findOne({ parentId: k._id }, { projection: { _id: 1 } });

        // Odgovori ostanejo v drevesu, zato starša samo označimo
        if (otrok) {
          await col.updateOne(
            { _id: k._id },
            { $set: { text: '[izbrisano]', izbrisan: true } }
          );
          return res.json({ ok: true, izbrisan: true });
        }

        await col.deleteOne({ _id: k._id });
        res.json({ ok: true, izbrisan: false });
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    //Prijava tujega zapiska ali komentarja; ena na uporabnika in predmet
    app.post('/api/prijave', zahtevajPrijavo, omejitevDejanj, async (req, res) => {
      try {
        const uid = idSeje(req);
        const tip = String(req.body.tip || '');
        const razlog = String(req.body.razlog || '');
        const besedilo = String(req.body.besedilo || '').trim();
        const RAZLOGI = ['neprimerno', 'avtorske', 'napacno', 'drugo'];

        if (!uid) return res.status(401).json({ napaka: 'Potrebna je prijava' });
        if (tip !== 'zapisek' && tip !== 'komentar') {
          return res.status(400).json({ napaka: 'Neveljavna vrsta prijave' });
        }
        if (!RAZLOGI.includes(razlog)) {
          return res.status(400).json({ napaka: 'Izberite razlog prijave' });
        }
        if (besedilo.length > 500) {
          return res.status(400).json({ napaka: 'Besedilo je predolgo (največ 500 znakov)' });
        }
        if (!ObjectId.isValid(req.body.id)) {
          return res.status(404).json({ napaka: 'Vsebina ne obstaja' });
        }

        const ciljId = new ObjectId(req.body.id);
        let lastnik = null;

        if (tip === 'zapisek') {
          const m = await database.collection('Materials').findOne(
            { _id: ciljId },
            { projection: { userId: 1, odstranjen: 1 } }
          );
          if (!m || m.odstranjen) return res.status(404).json({ napaka: 'Zapisek ne obstaja' });
          lastnik = m.userId;
        } else {
          const k = await database.collection('Comments').findOne(
            { _id: ciljId },
            { projection: { authorId: 1, odstranjen: 1, izbrisan: 1 } }
          );
          if (!k || k.odstranjen || k.izbrisan) return res.status(404).json({ napaka: 'Komentar ne obstaja' });
          lastnik = k.authorId;
        }

        if (String(lastnik) === String(uid)) {
          return res.status(403).json({ napaka: 'Svoje vsebine ne morete prijaviti' });
        }

        try {
          await database.collection('Reports').insertOne({
            userId: uid,
            tip,
            ciljId,
            razlog,
            besedilo,
            stanje: 'odprta',
            createdAt: new Date()
          });
        } catch (e) {
          if (e.code === 11000) {
            return res.status(409).json({ napaka: 'To vsebino ste že prijavili' });
          }
          throw e;
        }

        res.status(201).json({ ok: true });
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    //Všeček ali ne-všeček: isti gumb glas odstrani, nasprotni ga zamenja
    app.post('/api/komentarji/:id/glas', zahtevajPrijavo, async (req, res) => {
      try {
        const uid = idSeje(req);
        const glas = req.body.glas;

        if (!uid) return res.status(401).json({ napaka: 'Potrebna je prijava' });
        if (!ObjectId.isValid(req.params.id)) {
          return res.status(404).json({ napaka: 'Komentar ne obstaja' });
        }
        if (glas !== 'vsec' && glas !== 'nevsec') {
          return res.status(400).json({ napaka: 'Neveljaven glas' });
        }

        const col = database.collection('Comments');
        const id = new ObjectId(req.params.id);
        const k = await col.findOne({ _id: id }, { projection: { _id: 1, odstranjen: 1, izbrisan: 1 } });

        if (!k) return res.status(404).json({ napaka: 'Komentar ne obstaja' });
        if (k.odstranjen || k.izbrisan) {
          return res.status(400).json({ napaka: 'Tega komentarja ni mogoče oceniti' });
        }

        const jaz = uid.toString();
        const polje = glas === 'vsec' ? 'likes' : 'dislikes';
        const drugo = glas === 'vsec' ? 'dislikes' : 'likes';
        // $pull odstrani obstoječi glas; sicer $addToSet doda brez izgube sočasnih glasov
        const odstranjen = await col.updateOne(
          { _id: id, [polje]: uid },
          { $pull: { likes: uid, dislikes: uid } }
        );

        if (!odstranjen.modifiedCount) {
          await col.updateOne(
            { _id: id },
            { $pull: { [drugo]: uid }, $addToSet: { [polje]: uid } }
          );
        }

        const nov = await col.findOne({ _id: id });
        const imena = await imenaAvtorjev([{ userId: nov.authorId }]);

        res.json(zapisKomentarja(nov, imena, jaz));
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    //Odpre ali prenese datoteko, ki jo je shranilo nalaganje (?prenesi=1)
    app.get('/api/gradivo/:id/datoteka', zahtevajPrijavo, async (req, res) => {
      try {
        if (!ObjectId.isValid(req.params.id)) {
          return res.status(404).json({ napaka: 'Zapisek ne obstaja' });
        }

        const m = await database.collection('Materials').findOne({
          _id: new ObjectId(req.params.id)
        });

        if (!m) return res.status(404).json({ napaka: 'Zapisek ne obstaja' });
        // Odstranjen zapisek: datoteka ostane v GridFS, a je nihče ne prenese.
        if (m.odstranjen) {
          return res.status(403).json({ napaka: 'Zapisek je bil odstranjen' });
        }

        // Stari zapiski so imeli datoteko na disku; brez GridFS je ni mogoče obnoviti.
        const idDatoteke = m.gridFsId;
        const dat = idDatoteke
          ? await gridfs.find({ _id: idDatoteke }).limit(1).next()
          : null;

        if (!dat) {
          return res.status(404).json({
            napaka: 'Datoteka ni shranjena. Zapisek je treba naložiti znova.'
          });
        }

        const koncnica = '.' + String(m.fileType || '').toLowerCase();
        // Izvirno ime za glavo; šumniki gredo v filename*.
        const surovoIme = (m.originalName || 'zapisek') + (koncnica.length > 1 ? koncnica : '');
        const asciiIme = surovoIme.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
        // ?prenesi=1 prenese datoteko; sicer (tudi ?inline=1) jo brskalnik prikaže.
        const nacin = (req.query.prenesi && req.query.inline !== '1') ? 'attachment' : 'inline';

        res.setHeader(
          'Content-Type',
          DOVOLJENI_TIPI[koncnica] || dat.metadata?.contentType || 'application/octet-stream'
        );
        res.setHeader('Content-Length', dat.length);
        res.setHeader(
          'Content-Disposition',
          `${nacin}; filename="${asciiIme}"; filename*=UTF-8''${encodeURIComponent(surovoIme)}`
        );

        const tok = gridfs.openDownloadStream(idDatoteke);
        tok.on('error', (err) => {
          console.error(err);
          if (!res.headersSent) res.status(500).json({ napaka: 'Napaka strežnika' });
          else res.destroy();
        });
        // Prekinjen prenos ne sme brati preostalih kosov iz baze.
        res.on('close', () => {
          if (!res.writableEnded) tok.destroy();
        });
        tok.pipe(res);
      } catch (e) {
        console.error(e);
        if (!res.headersSent) res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    // ==========================================
    // ADMINISTRACIJA
    // ==========================================

    // Odprte prijave, združene po zapisku ali komentarju.
    app.get('/api/admin/prijave', zahtevajPrijavo, zahtevajAdmin, async (req, res) => {
      try {
        const prijave = await database.collection('Reports')
          .find(ODPRTA_PRIJAVA)
          .sort({ createdAt: -1 })
          .toArray();
        const skupine = new Map();

        for (const p of prijave) {
          const kljuc = p.tip + ':' + String(p.ciljId);
          if (!skupine.has(kljuc)) skupine.set(kljuc, []);
          skupine.get(kljuc).push(p);
        }

        const zapiskiId = [];
        const komentarId = [];

        for (const sez of skupine.values()) {
          if (sez[0].tip === 'komentar') komentarId.push(sez[0].ciljId);
          else zapiskiId.push(sez[0].ciljId);
        }

        const komentarji = komentarId.length
          ? await database.collection('Comments').find({ _id: { $in: komentarId } }).toArray()
          : [];
        const mapaK = new Map(komentarji.map(k => [String(k._id), k]));

        for (const k of komentarji) {
          if (k.materialId) zapiskiId.push(k.materialId);
        }

        const zapiski = zapiskiId.length
          ? await database.collection('Materials').find(
            { _id: { $in: zapiskiId } },
            { projection: { originalName: 1, userId: 1, odstranjen: 1 } }
          ).toArray()
          : [];
        const mapaZ = new Map(zapiski.map(m => [String(m._id), m]));
        const izid = [];

        for (const sez of skupine.values()) {
          const p0 = sez[0];
          const k = p0.tip === 'komentar' ? mapaK.get(String(p0.ciljId)) : null;
          const mid = p0.tip === 'komentar' ? k?.materialId : p0.ciljId;
          const m = mid ? mapaZ.get(String(mid)) : null;

          izid.push({
            tip: p0.tip,
            ciljId: String(p0.ciljId),
            zapisekId: mid ? String(mid) : '',
            naslov: m ? (m.originalName || 'Zapisek') : 'Vsebina ni več na voljo',
            povezava: mid ? '/zapiski/' + String(mid) : '',
            komentar: k ? (k.text || '') : '',
            odstranjen: p0.tip === 'komentar' ? !!k?.odstranjen : !!m?.odstranjen,
            stevilo: sez.length,
            predlogRazloga: razlogIzPrijava(sez),
            prijave: sez.map(p => ({
              razlog: RAZLOGI_PRIJAVE[p.razlog] || p.razlog,
              besedilo: p.besedilo || '',
              datum: p.createdAt
            }))
          });
        }

        res.json({ skupine: izid });
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    // Zavrne vse odprte prijave enega predmeta.
    app.post('/api/admin/prijave/zavrni', zahtevajPrijavo, zahtevajAdmin, omejitevDejanj, async (req, res) => {
      try {
        const tip = String(req.body.tip || '');
        if (tip !== 'zapisek' && tip !== 'komentar') {
          return res.status(400).json({ napaka: 'Neveljavna vrsta prijave' });
        }
        if (!ObjectId.isValid(req.body.ciljId)) {
          return res.status(404).json({ napaka: 'Vsebina ne obstaja' });
        }

        await resiPrijave(tip, new ObjectId(req.body.ciljId), 'zavrnjena');
        res.json({ ok: true });
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    // Odstrani zapisek: ostane v bazi in GridFS, skrit za ostale.
    app.post('/api/admin/zapiski/:id/odstrani', zahtevajPrijavo, zahtevajAdmin, omejitevDejanj, async (req, res) => {
      try {
        const uid = idSeje(req);
        if (!ObjectId.isValid(req.params.id)) {
          return res.status(404).json({ napaka: 'Zapisek ne obstaja' });
        }

        const razlog = String(req.body.razlog || '').trim();
        if (!razlog || razlog.length > 500) {
          return res.status(400).json({ napaka: 'Vnesite razlog odstranitve (največ 500 znakov)' });
        }

        const mid = new ObjectId(req.params.id);
        const m = await database.collection('Materials').findOne({ _id: mid }, { projection: { _id: 1 } });
        if (!m) return res.status(404).json({ napaka: 'Zapisek ne obstaja' });

        await database.collection('Materials').updateOne(
          { _id: mid },
          { $set: {
            odstranjen: true,
            razlogOdstranitve: razlog,
            odstranjenOb: new Date(),
            odstranilAdmin: uid
          } }
        );
        await resiPrijave('zapisek', mid, 'resena');
        // Prijave komentarjev tega zapiska niso več odprte, ker zapiska ni več v obtoku.
        const komentarji = await database.collection('Comments').find(
          { materialId: mid },
          { projection: { _id: 1 } }
        ).toArray();
        for (const k of komentarji) await resiPrijave('komentar', k._id, 'resena');

        res.json({ ok: true });
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    // Odstrani komentar z razlogom; zapis ostane, besedilo se skrije.
    app.post('/api/admin/komentarji/:id/odstrani', zahtevajPrijavo, zahtevajAdmin, omejitevDejanj, async (req, res) => {
      try {
        const uid = idSeje(req);
        if (!ObjectId.isValid(req.params.id)) {
          return res.status(404).json({ napaka: 'Komentar ne obstaja' });
        }

        const razlog = String(req.body.razlog || '').trim();
        if (!razlog || razlog.length > 500) {
          return res.status(400).json({ napaka: 'Vnesite razlog odstranitve (največ 500 znakov)' });
        }

        const cid = new ObjectId(req.params.id);
        const k = await database.collection('Comments').findOne({ _id: cid });
        if (!k) return res.status(404).json({ napaka: 'Komentar ne obstaja' });

        await database.collection('Comments').updateOne(
          { _id: cid },
          { $set: {
            odstranjen: true,
            razlogOdstranitve: razlog,
            odstranjenOb: new Date(),
            odstranilAdmin: uid,
            likes: [],
            dislikes: []
          } }
        );
        await resiPrijave('komentar', cid, 'resena');
        res.json({ ok: true });
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    // Iskanje uporabnika po imenu ali e-pošti; brez gesla.
    app.get('/api/admin/uporabniki', zahtevajPrijavo, zahtevajAdmin, async (req, res) => {
      try {
        const q = String(req.query.q || '').trim().slice(0, 80);
        if (!q) return res.json({ uporabniki: [] });

        const r = ujemanje(q);
        const seznam = await database.collection('Users').find(
          { $or: [{ username: r }, { email: r }] },
          { projection: { username: 1, email: 1, admin: 1 } }
        ).limit(20).toArray();

        res.json({
          uporabniki: seznam.map(u => ({
            id: u._id.toString(),
            username: u.username || '',
            email: u.email || '',
            admin: u.admin === true
          }))
        });
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    // Trenutni administratorji.
    app.get('/api/admin/admini', zahtevajPrijavo, zahtevajAdmin, async (req, res) => {
      try {
        const seznam = await database.collection('Users').find(
          { admin: true },
          { projection: { username: 1, email: 1 } }
        ).sort({ username: 1 }).toArray();

        res.json({
          admini: seznam.map(u => ({
            id: u._id.toString(),
            username: u.username || '',
            email: u.email || ''
          }))
        });
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    // Dodelitev ali odvzem admin; klicatelj mora biti admin v bazi.
    app.post('/api/admin/uporabniki/:id/admin', zahtevajPrijavo, zahtevajAdmin, omejitevDejanj, async (req, res) => {
      try {
        const jaz = idSeje(req);
        if (!ObjectId.isValid(req.params.id)) {
          return res.status(404).json({ napaka: 'Uporabnik ne obstaja' });
        }

        const zeli = req.body.admin === true || req.body.admin === 'true';
        const cilj = new ObjectId(req.params.id);
        const users = database.collection('Users');
        const u = await users.findOne({ _id: cilj }, { projection: { admin: 1 } });

        if (!u) return res.status(404).json({ napaka: 'Uporabnik ne obstaja' });

        // Zadnji admin si vloge ne more odvzeti.
        if (!zeli && String(cilj) === String(jaz)) {
          const n = await users.countDocuments({ admin: true });
          if (n <= 1) {
            return res.status(400).json({ napaka: 'Zadnji administrator si vloge ne more odvzeti' });
          }
        }

        await users.updateOne({ _id: cilj }, { $set: { admin: zeli } });
        res.json({ ok: true, admin: zeli });
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    // ==========================================
    // ZAGON
    // ==========================================

    // Neznane poti: HTML stran, API pa JSON.
    app.use((req, res) => {
      if (jeApi(req)) return res.status(404).json({ napaka: 'Ni najdeno' });
      posljiNapakoHtml(res, 404);
    });

    // Končna obravnava: API dobi JSON, HTML zahteva prijazno stran.
    app.use((err, req, res, next) => {
      if (res.headersSent) return next(err);
      console.error(err);
      const koda = Number(err.status || err.statusCode) || 500;
      // API dobi JSON; 4xx so napake zahteve, 5xx ostanejo splošna napaka.
      if (jeApi(req)) {
        if (koda >= 400 && koda < 500) {
          return res.status(koda).json({ napaka: 'Neveljavna zahteva' });
        }
        return res.status(500).json({ napaka: 'Napaka strežnika' });
      }
      posljiNapakoHtml(res, koda === 404 ? 404 : 500);
    });

    app.listen(port, '0.0.0.0', () => {
      console.log(
        `Server is listening on HTTP port ${port}`
      );
    });

  } catch (e) {
    console.error('Zagon ni uspel:', e);
    process.exit(1);
  }
})();
