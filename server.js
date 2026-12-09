
const http = require('http');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { Server } = require('socket.io');
const { MongoClient, ObjectId } = require('mongodb');
const session = require('express-session');
const { MongoStore } = require('connect-mongo');
const bcrypt = require('bcryptjs');

const multer = require('multer');
const crypto = require('crypto');
const fakultete = require('./fakultete');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const port = 3000;

let database;
let client;

// ==========================================
// POVEZAVA Z BAZO
// ==========================================

async function zagonBaze() {
  client = new MongoClient(
    process.env.MONGO_URI || 'mongodb://127.0.0.1:27017'
  );

  await client.connect();

  database = client.db('StudyShare');

  console.log('MongoDB povezan');

  //Comments hrani komentarje, Ratings ocene, Notifications pa obvestila sledilcem
  const imena = ['Users', 'Materials', 'Comments', 'Ratings', 'Notifications'];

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

  await database.collection('Materials').createIndex({
    educationalInstitution: 1,
    institution: 1,
    program: 1,
    year: 1,
    subject: 1
  });

  await database.collection('Materials').createIndex({ tags: 1 });

  await database.collection('Materials').createIndex({
    title: 'text',
    description: 'text'
  });

  //Iskanje komentarjev enega zapiska
  await database.collection('Comments').createIndex({ materialId: 1 });

  //Ena ocena na par zapisek–uporabnik; isti indeks služi tudi seznamu ocen
  await database.collection('Ratings').createIndex(
    { materialId: 1, userId: 1 },
    { unique: true }
  );

  //Obvestila enega uporabnika (prehod po zvoncu)
  await database.collection('Notifications').createIndex({ userId: 1 });

  console.log('Kolekcije in indeksi pripravljeni');

  const ugasni = async () => {
    await client.close();
    process.exit(0);
  };

  process.on('SIGINT', ugasni);
  process.on('SIGTERM', ugasni);
}

// ==========================================
// PREVERJANJE IZBRANE HIERARHIJE
// ==========================================

// Preveri, ali izbrana kombinacija obstaja v fakultete.js.
function preveriIzbiro(podatki) {
  const {
    zavod,
    fakulteta,
    smer,
    letnik,
    predmet
  } = podatki;

  const z = fakultete.find(x => x.ime === zavod);

  if (!z) return null;

  let ustanova = null;
  let izbranaSmer = null;
  let izbraniLetnik = null;

  // Zavodi z ustanovami.
  if (z.imaUstanovo) {
    ustanova = (z.ustanove || []).find(
      x => x.ime === fakulteta
    );

    if (!ustanova) return null;

    // Zavodi s smermi.
    if (z.imaSmer) {
      izbranaSmer = (ustanova.smeri || []).find(
        x => x.ime === smer
      );

      if (!izbranaSmer) return null;
    }
  }

  // Osnovna šola ima letnike neposredno pod zavodom.
  const letniki = !z.imaUstanovo
    ? z.letniki || []
    : izbranaSmer
      ? izbranaSmer.letniki || []
      : [];

  izbraniLetnik = letniki.find(
    x => x.ime === letnik
  );

  if (!izbraniLetnik) return null;

  if (!(izbraniLetnik.predmeti || []).includes(predmet)) {
    return null;
  }

  return {
    zavod: z,
    ustanova,
    smer: izbranaSmer,
    letnik: izbraniLetnik,
    predmet
  };
}

// ==========================================
// NALAGANJE DATOTEK
// ==========================================

const mapaUploads = path.join(__dirname, 'uploads');

fs.mkdirSync(mapaUploads, { recursive: true });

const DOVOLJENI_TIPI = {
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png'
};

// Varnostno čiščenje imen map.
function varnoImeMape(ime) {
  return ime
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_+/g, '_');
}

const upload = multer({
  storage: multer.diskStorage({

    destination: (req, file, cb) => {
      try {
        // Preverimo celotno hierarhijo še pred shranjevanjem.
        const izbira = preveriIzbiro(req.body);

        if (!izbira) {
          return cb(
            new Error('Izbrana kombinacija izobraževalnega zavoda ni veljavna.')
          );
        }

        const deliMape = [
          izbira.zavod.ime
        ];

        if (izbira.ustanova) {
          deliMape.push(izbira.ustanova.ime);
        }

        if (izbira.smer) {
          deliMape.push(izbira.smer.ime);
        }

        deliMape.push(izbira.letnik.ime);
        deliMape.push(izbira.predmet);

        const mapa = path.join(
          mapaUploads,
          ...deliMape.map(varnoImeMape)
        );

        fs.mkdirSync(mapa, { recursive: true });

        cb(null, mapa);

      } catch (e) {
        cb(e);
      }
    },

    filename: (req, file, cb) => {
      cb(
        null,
        crypto.randomUUID() +
        path.extname(file.originalname).toLowerCase()
      );
    }
  }),

  limits: {
    fileSize: 20 * 1024 * 1024,
    files: 1
  },

  fileFilter: (req, file, cb) => {
    const koncnica = path.extname(
      file.originalname
    ).toLowerCase();

    if (DOVOLJENI_TIPI[koncnica] !== file.mimetype) {
      return cb(new Error('Nedovoljen format datoteke.'));
    }

    cb(null, true);
  }
});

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
      } else if (err.message.includes('kombinacija')) {
        napaka = err.message;
      } else if (err.message.includes('format')) {
        napaka = err.message;
      }

      return res.status(400).json({ napaka });
    }

    next();
  });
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

//Tema kartice: polje topic, sicer smer in letnik iz nalaganja
function temaZapiska(m) {
  if (typeof m.topic === 'string' && m.topic.trim()) return m.topic.trim();

  return [m.program, m.year].filter(Boolean).join(' · ');
}

//Varnostno ujemanje iskalnega niza, brez posebnih znakov regularnega izraza
function ujemanje(besedilo) {
  return new RegExp(besedilo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
}

//Snov na kartici je topic ali "smer · letnik"; filter mora zadeti isto
function pogojSnovi(snov) {
  const i = snov.indexOf(' · ');

  if (i === -1) return { $or: [{ topic: snov }, { program: snov }, { year: snov }] };

  //Smer in letnik štejeta le, kadar topic ni vpisan
  return {
    $or: [
      { topic: snov },
      {
        program: snov.slice(0, i),
        year: snov.slice(i + 3),
        $or: [{ topic: { $exists: false } }, { topic: null }, { topic: '' }]
      }
    ]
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
    { $match: { userId } },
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

  return new Map(uporabniki.map(u => [u._id.toString(), imeAvtorja(u)]));
}

//Največja dolžina besedila komentarja
const DOLZINA_KOMENTARJA = 2000;

//Ploski komentar za odjemalca; drevo zgradi brskalnik, števci brez tujih id-jev
function zapisKomentarja(k, imena, jaz) {
  const vsec = (k.likes || []).map(x => x.toString());
  const nevsec = (k.dislikes || []).map(x => x.toString());

  return {
    id: k._id.toString(),
    nadrejeno: k.parentId ? k.parentId.toString() : null,
    avtorId: String(k.authorId), // ključ v mapi ocen ob komentarjih
    avtor: imena.get(String(k.authorId)) || '',
    besedilo: k.text || '',
    datum: k.createdAt || null,
    vsec: vsec.length,
    nevsec: nevsec.length,
    moj: vsec.includes(jaz) ? 'vsec' : nevsec.includes(jaz) ? 'nevsec' : null
  };
}

//Podatki kartice brez poti do datoteke; ocena in shranitev prideta iz zbirk
function karticaZapiska(m, avtor, shranjeno, ocena, shranitev) {
  return {
    id: m._id.toString(),
    naslov: m.originalName || 'Zapisek',
    predmet: m.subject || '',
    tema: temaZapiska(m),
    tip: oznakaDatoteke(m.fileType),
    ocena: ocena ? ocena.vrednost : null,
    ocen: ocena ? ocena.stevilo : 0,
    shranitev: shranitev || 0, // koliko uporabnikov ima zapisek shranjen
    avtor: avtor || m.user || '',
    datum: m.uploadDate || null,
    shranjeno: !!shranjeno
  };
}

//Kartica na profilu, z oceno iz zbirke Ratings
function karticaProfila(m, ocena) {
  return {
    id: m._id.toString(),
    naslov: m.originalName || 'Zapisek',
    predmet: m.subject || '',
    tema: temaZapiska(m),
    tip: oznakaDatoteke(m.fileType),
    ocena: ocena ? ocena.vrednost : null,
    ocen: ocena ? ocena.stevilo : 0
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

//Neponovljeni nizi za spustne sezname, slovensko razvrščeni
function urediNize(seznam) {
  return [...new Set(seznam.filter(x => typeof x === 'string' && x))]
    .sort((a, b) => a.localeCompare(b, 'sl'));
}

// ==========================================
// ZAGON STREŽNIKA
// ==========================================

(async () => {
  try {
    await zagonBaze();

    const sessionMiddleware = session({
      secret: process.env.SESSION_SECRET ||
        'dev-skrivnost-spremeni-v-produkciji',

      resave: false,
      saveUninitialized: false,

      store: MongoStore.create({
        client,
        dbName: 'StudyShare'
      }),

      cookie: {
        httpOnly: true,
        sameSite: 'lax',
        maxAge: 1000 * 60 * 60 * 24 * 7
      }
    });

    app.use(sessionMiddleware);

    io.engine.use(sessionMiddleware);

    app.use(express.urlencoded({ extended: true }));
    app.use(express.json());

    app.use(express.static(
      path.join(__dirname, 'public')
    ));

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

    //Brskanje po zapiskih, samo za prijavljene
    app.get('/zapiski', zahtevajStran, (req, res) => {
      res.sendFile(path.join(__dirname, 'private', 'zapiski.html'));
    });

    //Stran enega zapiska; predogled bere obstoječo pot datoteke
    app.get('/zapiski/:id', zahtevajStran, (req, res) => {
      if (!ObjectId.isValid(req.params.id)) return res.redirect('/zapiski');

      res.sendFile(path.join(__dirname, 'private', 'zapisek.html'));
    });

    // ==========================================
    // REGISTRACIJA
    // ==========================================

    app.post('/api/register', async (req, res) => {
      try {
        const username = (req.body.username || '').trim();
        const email = (req.body.email || '').trim().toLowerCase();
        const geslo = req.body.password || '';

        if (!username || !email || geslo.length < 6) {
          return res.status(400).json({
            napaka: 'Vnesite uporabniško ime, e-pošto in geslo (vsaj 6 znakov)'
          });
        }

        const passwordHash = await bcrypt.hash(geslo, 10);

        const r = await database.collection('Users').insertOne({
          username,
          email,
          passwordHash,
          bio: '',
          following: [],
          favorites: [],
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

    app.post('/api/login', async (req, res) => {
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

      res.json(u);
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
          originalName: 1, subject: 1, topic: 1, program: 1, year: 1, fileType: 1
        };
        //Manjkajoči zapiski se ne vrnejo, zato števec ujema kartice
        const [stevilo, zapiski, najdeni, povprecje, stSledilcev, avtorji, stevila] = await Promise.all([
          col.countDocuments(pogoj),
          col.find(pogoj, { projection: projekcija }).sort({ uploadDate: -1 }).limit(60).toArray(),
          savedIdji.length
            ? col.find({ _id: { $in: savedIdji } }, { projection: projekcija }).toArray()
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
              { $match: { userId: { $in: following } } },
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
            fakulteta: typeof a.faculty === 'string' ? a.faculty : '',
            zapiskov: stZapiskov.get(String(a._id)) || 0
          }));

        //Ime za prikaz je ločeno od uporabniškega imena za prijavo
        res.json({
          ime: (typeof u.name === 'string' && u.name.trim()) ? u.name.trim() : u.username,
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
        const [seznam, neprebranih] = await Promise.all([
          col.find({ userId: uid }).sort({ createdAt: -1 }).limit(10).toArray(),
          col.countDocuments({ userId: uid, read: false })
        ]);
        const imena = await imenaAvtorjev(seznam.map(n => ({ userId: n.authorId })));
        const gradiva = await database.collection('Materials').find(
          { _id: { $in: seznam.map(n => n.materialId).filter(Boolean) } },
          { projection: { originalName: 1 } }
        ).toArray();
        const naslovi = new Map(gradiva.map(m => [String(m._id), m.originalName || 'Zapisek']));

        res.json({
          neprebranih,
          obvestila: seznam.map(n => ({
            id: n._id.toString(),
            materialId: String(n.materialId),
            avtor: imena.get(String(n.authorId)) || '',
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
          .find({ userId: { $in: following } })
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
    // IZOBRAŽEVALNI ZAVODI
    // ==========================================

    app.get('/api/fakultete', zahtevajPrijavo, (req, res) => {
      res.json(fakultete);
    });

    // ==========================================
    // NALAGANJE GRADIVA
    // ==========================================

    app.post(
      '/api/gradivo',
      zahtevajPrijavo,
      naloziDatoteko,
      async (req, res) => {

        console.log('--- PREJEM DATOTEKE ---');
        console.log('REQ.BODY:', req.body);
        console.log('REQ.FILE:', req.file);
        console.log('Uporabnik:', req.session.userId);

        try {
          const {
            zavod,
            fakulteta,
            smer,
            letnik,
            predmet
          } = req.body;

          // Ponovno preverimo izbrane podatke.
          const izbira = preveriIzbiro({
            zavod,
            fakulteta,
            smer,
            letnik,
            predmet
          });

          if (!izbira || !req.file) {
            if (req.file) {
              fs.unlink(req.file.path, () => {});
            }

            return res.status(400).json({
              napaka: 'Izberite veljaven izobraževalni zavod, ustanovo, smer, letnik, predmet in datoteko.'
            });
          }

          const uporabnik = await database.collection('Users').findOne({
            _id: new ObjectId(req.session.userId)
          });

          if (!uporabnik) {
            fs.unlink(req.file.path, () => {});

            return res.status(401).json({
              napaka: 'Uporabnik ne obstaja.'
            });
          }

          // Podatki za MongoDB.
          const gradivo = {
            userId: uporabnik._id,
            user: uporabnik.username,

            // Izobraževalni zavod.
            educationalInstitution: izbira.zavod.ime,
            institutionType: izbira.zavod.tip,

            // Ustanova.
            institution: izbira.ustanova
              ? izbira.ustanova.ime
              : null,

            // Staro polje faculty ostane zaradi združljivosti.
            faculty: izbira.ustanova
              ? izbira.ustanova.ime
              : izbira.zavod.ime,

            // Smer.
            program: izbira.smer
              ? izbira.smer.ime
              : null,

            // Letnik oziroma razred.
            year: izbira.letnik.ime,

            // Predmet.
            subject: izbira.predmet,

            originalName: req.file.originalname
              .split('.')
              .slice(0, -1)
              .join('.'),

            fileName: req.file.filename,

            filePath: path.relative(
              __dirname,
              req.file.path
            ).replace(/\\/g, '/'),

            fileType: path.extname(
              req.file.filename
            ).slice(1),

            report: [],
            ratings: [],
            avgRating: 0.0,
            comments: [],

            uploadDate: new Date()
          };

          const vnos = await database.collection('Materials').insertOne(gradivo);

          // Eno obvestilo na sledilca: kdo je naložil kateri zapisek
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

          console.log('Gradivo uspešno shranjeno.');

          res.json({ ok: true });

        } catch (e) {
          console.error('Napaka pri shranjevanju gradiva:', e);

          if (req.file) {
            fs.unlink(req.file.path, () => {});
          }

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
        const fakulteta = String(req.query.fakulteta || '').trim();
        const predmet = String(req.query.predmet || '').trim();
        const snov = String(req.query.snov || '').trim();
        const tip = String(req.query.tip || '').trim().toLowerCase();
        const stran = Math.max(1, parseInt(String(req.query.stran || '1'), 10) || 1);
        const naStran = 6;
        const col = database.collection('Materials');
        const klavzule = [];

        if (fakulteta) klavzule.push({ faculty: fakulteta });
        if (predmet) klavzule.push({ subject: predmet });
        if (tip === 'jpg' || tip === 'jpeg') klavzule.push({ fileType: { $in: ['jpg', 'jpeg'] } });
        else if (tip === 'pdf' || tip === 'png') klavzule.push({ fileType: tip });
        if (snov) klavzule.push(pogojSnovi(snov));

        //Iskanje po naslovu, predmetu in snovi; smer in letnik sta rezerva za topic
        if (q) {
          const r = ujemanje(q);
          klavzule.push({
            $or: [
              { originalName: r },
              { subject: r },
              { topic: r },
              { program: r },
              { year: r }
            ]
          });
        }

        const pogoj = klavzule.length ? { $and: klavzule } : {};
        //Razvrstitev po povprečju iz zbirke Ratings; zapiski brez ocene so na koncu
        const poOceni = String(req.query.sort || '') === 'ocena';

        const [skupaj, fakultete, predmeti, osnutki, shranjeni] = await Promise.all([
          col.countDocuments(pogoj),
          col.distinct('faculty'),
          col.distinct('subject'),
          col.find({}, { projection: { topic: 1, program: 1, year: 1 } }).toArray(),
          shranjeniNiz(req)
        ]);

        const stranOk = Math.min(stran, Math.max(1, Math.ceil(skupaj / naStran) || 1));
        const preskok = (stranOk - 1) * naStran;
        //Povprečje zvezdic; -1 postavi neocenjene za vse, ki imajo vsaj eno oceno
        const seznam = poOceni
          ? await col.aggregate([
            { $match: pogoj },
            { $lookup: { from: 'Ratings', localField: '_id', foreignField: 'materialId', as: '_o' } },
            { $addFields: { _povp: { $ifNull: [{ $avg: '$_o.stars' }, -1] } } },
            { $sort: { _povp: -1, uploadDate: -1 } },
            { $skip: preskok },
            { $limit: naStran },
            { $project: { _o: 0, _povp: 0 } }
          ]).toArray()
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
          fakultete: urediNize(fakultete),
          predmeti: urediNize(predmeti),
          snovi: urediNize(osnutki.map(temaZapiska)),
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
        kartica.svoj = String(m.userId) === String(req.session.userId);
        kartica.avtorId = String(m.userId);
        kartica.sledim = (jaz?.following || []).some(x => String(x) === String(m.userId));
        kartica.moja = moja ? { zvezdice: moja.stars, besedilo: moja.text } : null;
        res.json(kartica);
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
          { projection: { _id: 1 } }
        );

        if (!obstaja) return res.status(404).json({ napaka: 'Zapisek ne obstaja' });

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
          { projection: { userId: 1 } }
        );

        if (!m) return res.status(404).json({ napaka: 'Zapisek ne obstaja' });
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

        const seznam = await database.collection('Ratings')
          .find({ materialId: new ObjectId(req.params.id) })
          .sort({ createdAt: -1 })
          .toArray();
        const imena = await imenaAvtorjev(seznam.map(o => ({ userId: o.userId })));

        res.json(seznam.map(o => ({
          zvezdice: o.stars,
          avtor: imena.get(String(o.userId)) || '',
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
          { projection: { _id: 1 } }
        );

        if (!obstaja) return res.status(404).json({ napaka: 'Zapisek ne obstaja' });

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
        const k = await col.findOne({ _id: new ObjectId(req.params.id) });

        if (!k) return res.status(404).json({ napaka: 'Komentar ne obstaja' });

        const jaz = uid.toString();
        //Najprej odstranimo morebitni prejšnji glas, nato dodamo le ob preklopu
        const brez = (polje) => (polje || []).filter(x => x.toString() !== jaz);
        const ze = (polje) => (polje || []).some(x => x.toString() === jaz);
        const likes = brez(k.likes);
        const dislikes = brez(k.dislikes);

        if (glas === 'vsec' && !ze(k.likes)) likes.push(uid);
        if (glas === 'nevsec' && !ze(k.dislikes)) dislikes.push(uid);

        const nov = await col.findOneAndUpdate(
          { _id: k._id },
          { $set: { likes, dislikes } },
          { returnDocument: 'after' }
        );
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

        if (!m?.filePath) return res.status(404).json({ napaka: 'Zapisek ne obstaja' });

        //Pot mora ostati znotraj mape uploads
        const koren = path.resolve(mapaUploads);
        const pot = path.resolve(__dirname, m.filePath);
        const rel = path.relative(koren, pot);

        if (rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(pot)) {
          return res.status(404).json({ napaka: 'Datoteka na disku manjka' });
        }

        const koncnica = '.' + String(m.fileType || '').toLowerCase();
        const ime = encodeURIComponent(
          (m.originalName || 'zapisek') + (koncnica.length > 1 ? koncnica : '')
        );

        res.setHeader('Content-Type', DOVOLJENI_TIPI[koncnica] || 'application/octet-stream');
        res.setHeader(
          'Content-Disposition',
          `${req.query.prenesi ? 'attachment' : 'inline'}; filename*=UTF-8''${ime}`
        );
        res.sendFile(pot);
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    // ==========================================
    // SOCKET.IO
    // ==========================================

    io.use((socket, next) => {
      if (!socket.request.session?.userId) {
        return next(new Error('Potrebna je prijava'));
      }

      next();
    });

    io.on('connection', (socket) => {
      const userId = socket.request.session.userId;

      console.log('Povezan uporabnik:', userId);

      // Tu notri grejo socket sprejemi.

      socket.on('disconnect', () => {
        console.log('Odklopljen uporabnik:', userId);
      });
    });

    // ==========================================
    // ZAGON
    // ==========================================

    server.listen(port, () => {
      console.log(
        `Server is listening on HTTP port ${port}`
      );
    });

  } catch (e) {
    console.error('Zagon ni uspel:', e);
    process.exit(1);
  }
})();
