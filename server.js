const http = require('http');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { Server } = require('socket.io');
const { MongoClient, ObjectId } = require('mongodb');
const session = require('express-session');
const { MongoStore } = require('connect-mongo');
const bcrypt = require('bcryptjs');
//Nalaganje datotek iz obrazca (večdelni zahtevek)
const multer = require('multer');
//Naključno ime, pod katerim se datoteka shrani na disk
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const port = 3000;

//Mapa na disku, kamor se shranijo naložene datoteke (ni javno dostopna)
const mapaNalaganja = path.join(__dirname, 'uploads');
//Največja dovoljena velikost ene datoteke
const najvecjaVelikost = 10 * 1024 * 1024;
//Dovoljeni tipi datotek: mime tip -> oznaka za značko in zapis
const dovoljeniTipi = {
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
};
//Dovoljene končnice imena za vsako oznako
const dovoljeneKoncnice = {
  pdf: ['.pdf'],
  png: ['.png'],
  jpg: ['.jpg', '.jpeg'],
};

let database;
let client;

//Povezava na lokalno MongoDB
async function zagonBaze() {

  client = new MongoClient(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017');
  await client.connect();
  database = client.db('StudyShare');
  console.log('MongoDB povezan');

  //Ustvari kolekcije in indekse, če še ne obstajajo
  const imena = ['Users', 'Materials'];
  const obstojece = (await database.listCollections().toArray()).map(c => c.name);
  for (const ime of imena) {
    if (!obstojece.includes(ime)) await database.createCollection(ime);
  }

  await database.collection('Users').createIndex({ email: 1 }, { unique: true });
  await database.collection('Users').createIndex({ username: 1 }, { unique: true });
  await database.collection('Materials').createIndex({ userId: 1 });
  await database.collection('Materials').createIndex({ faculty: 1, subject: 1 });
  await database.collection('Materials').createIndex({ tags: 1 });
  await database.collection('Materials').createIndex({ title: 'text', description: 'text' });
  console.log('Kolekcije in indeksi pripravljeni');

  const ugasni = async () => {
    await client.close();
    process.exit(0);
  };
  process.on('SIGINT', ugasni);
  process.on('SIGTERM', ugasni);
}







//Za API poti: vrne JSON napako, če ni prijave
function zahtevajPrijavo(req, res, next) {
  if (!req.session.userId) return res.status(401).json({ napaka: 'Potrebna je prijava' });
  next();
}

//Za strani: preusmeri na prijavo, če ni prijave
function zahtevajStran(req, res, next) {
  if (!req.session.userId) return res.redirect('/');
  next();
}

//Obreže vnos in zavrne prazno ali predolgo vrednost
function obveznoBesedilo(vrednost, najvec, imePolja) {
  const s = String(vrednost || '').trim();
  if (!s) return { napaka: `Vnesite ${imePolja}` };
  if (s.length > najvec) return { napaka: `${imePolja} je predolgo` };
  return { vrednost: s };
}

//Preveri prve bajte, da vsebina res ustreza priponi in mime tipu
function vsebinaUstreza(pot, oznaka) {
  let fd;
  try {
    fd = fs.openSync(pot, 'r');
    const buf = Buffer.alloc(8);
    const n = fs.readSync(fd, buf, 0, 8, 0);
    if (oznaka === 'pdf') return n >= 4 && buf.toString('ascii', 0, 4) === '%PDF';
    if (oznaka === 'png') return n >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    if (oznaka === 'jpg') return n >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

//Odstrani datoteko z diska, če je nalaganje zavrnjeno ali zapis v bazo ne uspe
function pobrisiNalozano(ime) {
  if (!ime) return;
  fs.unlink(path.join(mapaNalaganja, path.basename(ime)), () => {});
}

//Shrani datoteko v mapo uploads pod naključnim imenom
const shramba = multer.diskStorage({
  destination: (req, file, cb) => {
    fs.mkdir(mapaNalaganja, { recursive: true }, (err) => {
      if (err) {
        console.error(err);
        return cb(new Error('Mape za nalaganje ni mogoče ustvariti. Preverite mapo uploads.'));
      }
      cb(null, mapaNalaganja);
    });
  },
  filename: (req, file, cb) => {
    const koncnica = path.extname(file.originalname).toLowerCase();
    cb(null, crypto.randomBytes(16).toString('hex') + koncnica);
  },
});

//Sprejme eno datoteko PDF, PNG ali JPG, veliko največ 10 MB
const nalaganje = multer({
  storage: shramba,
  limits: { fileSize: najvecjaVelikost, files: 1, fields: 10 },
  fileFilter: (req, file, cb) => {
    const oznaka = dovoljeniTipi[file.mimetype];
    const koncnica = path.extname(file.originalname).toLowerCase();
    if (!oznaka || !dovoljeneKoncnice[oznaka].includes(koncnica)) {
      return cb(new Error('Dovoljene so samo datoteke PDF, PNG in JPG'));
    }
    cb(null, true);
  },
});

//Pretvori napako multerja v kratek JSON odgovor v slovenščini
function sprejmiDatoteko(req, res, next) {
  nalaganje.single('datoteka')(req, res, (err) => {
    if (!err) return next();
    let sporocilo = err.message || 'Nalaganje ni uspelo';
    if (err.code === 'LIMIT_FILE_SIZE') sporocilo = 'Datoteka je prevelika (največ 10 MB)';
    if (err.code === 'EACCES' || err.code === 'EPERM' || err.code === 'ENOENT') {
      sporocilo = 'Mape za nalaganje ni mogoče zapisati. Preverite mapo uploads.';
    }
    console.error(err);
    res.status(400).json({ napaka: sporocilo });
  });
}

//Po uspešni prijavi ustvari novo sejo (prepreči prevzem stare seje)
function prijaviUporabnika(req, res, id, username) {
  req.session.regenerate((err) => {
    if (err) return res.status(500).json({ napaka: 'Napaka strežnika' });
    req.session.userId = id.toString();
    res.json({ ok: true, uporabnik: { username } });
  });
}

//Zagon: najprej baza, nato seje, poti in strežnik
(async () => {
  try {
    await zagonBaze();

    const sessionMiddleware = session({
      secret: process.env.SESSION_SECRET || 'dev-skrivnost-spremeni-v-produkciji',
      resave: false,
      saveUninitialized: false,
      store: MongoStore.create({ client, dbName: 'StudyShare' }),
      cookie: { httpOnly: true, sameSite: 'lax', maxAge: 1000 * 60 * 60 * 24 * 7 }, //7 dni
    });

    app.use(sessionMiddleware);
    io.engine.use(sessionMiddleware); //socket.io uporablja isto sejo

    app.use(express.urlencoded({ extended: true }));
    app.use(express.json());
    app.use(express.static(path.join(__dirname, 'public')));

    //STRANI
    app.get('/', (req, res) => {
      if (req.session.userId) return res.redirect('/main');
      res.sendFile(path.join(__dirname, 'public', 'login.html'));
    });

    app.get('/main', zahtevajStran, (req, res) => {
      res.sendFile(path.join(__dirname, 'private', 'main.html'));
    });

    //REGISTRACIJA
    app.post('/api/register', async (req, res) => {
      try {
        const username = (req.body.username || '').trim();
        const email = (req.body.email || '').trim().toLowerCase();
        const geslo = req.body.password || '';

        if (!username || !email || geslo.length < 6) {
          return res.status(400).json({ napaka: 'Vnesite uporabniško ime, e-pošto in geslo (vsaj 6 znakov)' });
        }

        const passwordHash = await bcrypt.hash(geslo, 10);
        const r = await database.collection('Users').insertOne({
          username, email, passwordHash,
          bio: '', following: [], favorites: [],
          createdAt: new Date(),
        });
        prijaviUporabnika(req, res, r.insertedId, username);
      } catch (e) {
        if (e.code === 11000) return res.status(409).json({ napaka: 'E-pošta ali uporabniško ime je že zasedeno' });
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    //PRIJAVA
    app.post('/api/login', async (req, res) => {
      try {
        const email = (req.body.email || '').trim().toLowerCase();
        const u = await database.collection('Users').findOne({ email });

        //Isto sporočilo za oba primera, da napadalec ne izve, ali e-pošta obstaja
        if (!u || !(await bcrypt.compare(req.body.password || '', u.passwordHash))) {
          return res.status(401).json({ napaka: 'Napačna e-pošta ali geslo' });
        }
        prijaviUporabnika(req, res, u._id, u.username);
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    //ODJAVA
    app.post('/api/logout', (req, res) => {
      req.session.destroy(() => {
        res.clearCookie('connect.sid');
        res.json({ ok: true });
      });
    });

    //KDO SEM
    app.get('/api/me', zahtevajPrijavo, async (req, res) => {
      const u = await database.collection('Users').findOne(
        { _id: new ObjectId(req.session.userId) },
        { projection: { passwordHash: 0 } }
      );
      if (!u) return res.status(401).json({ napaka: 'Uporabnik ne obstaja' });
      res.json(u);
    });

    //SEZNAM ZAPISKOV (samo prijavljeni)
    app.get('/api/materials', zahtevajPrijavo, async (req, res) => {
      try {
        //fileName je ime na disku, zato ga odjemalcu ne pošljemo
        const seznam = await database.collection('Materials')
          .find({}, { projection: { fileName: 0 } })
          .sort({ createdAt: -1 })
          .limit(100)
          .toArray();
        res.json(seznam);
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    //NALAGANJE ZAPISKA (samo prijavljeni): datoteka in osnovni podatki
    app.post('/api/materials', zahtevajPrijavo, sprejmiDatoteko, async (req, res) => {
      try {
        if (!req.file) return res.status(400).json({ napaka: 'Izberite datoteko' });

        //Obvezni podatki o zapisku; opis je prost in neobvezen
        const naslov = obveznoBesedilo(req.body.title, 120, 'naslov');
        const fakulteta = obveznoBesedilo(req.body.faculty, 80, 'fakulteto');
        const predmet = obveznoBesedilo(req.body.subject, 80, 'predmet');
        const tema = obveznoBesedilo(req.body.topic, 80, 'temo');
        const opis = String(req.body.description || '').trim();
        const napakaPolja = naslov.napaka || fakulteta.napaka || predmet.napaka || tema.napaka;
        if (napakaPolja || opis.length > 500) {
          pobrisiNalozano(req.file.filename);
          return res.status(400).json({ napaka: napakaPolja || 'Opis je predolg' });
        }

        //Zavrni preimenovane datoteke, katerih vsebina ni PDF, PNG ali JPG
        const oznaka = dovoljeniTipi[req.file.mimetype];
        const pot = path.join(mapaNalaganja, path.basename(req.file.filename));
        if (!oznaka || !vsebinaUstreza(pot, oznaka)) {
          pobrisiNalozano(req.file.filename);
          return res.status(400).json({ napaka: 'Vsebina datoteke ne ustreza tipu PDF, PNG ali JPG' });
        }

        const uporabnik = await database.collection('Users').findOne(
          { _id: new ObjectId(req.session.userId) },
          { projection: { username: 1 } }
        );
        if (!uporabnik) {
          pobrisiNalozano(req.file.filename);
          return res.status(401).json({ napaka: 'Potrebna je prijava' });
        }

        //Zapis v kolekcijo Materials: kdo je naložil, kdaj in kje je datoteka
        const r = await database.collection('Materials').insertOne({
          title: naslov.vrednost,
          faculty: fakulteta.vrednost,
          subject: predmet.vrednost,
          topic: tema.vrednost,
          description: opis,
          userId: req.session.userId,
          uploader: uporabnik.username,
          createdAt: new Date(),
          fileName: path.basename(req.file.filename),
          originalName: path.basename(String(req.file.originalname || 'zapisek')).slice(0, 180),
          mimeType: req.file.mimetype,
          size: req.file.size,
          fileType: oznaka,
        });
        res.status(201).json({ ok: true, id: r.insertedId });
      } catch (e) {
        if (req.file) pobrisiNalozano(req.file.filename);
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    //ODPIRANJE ALI PRENOS DATOTEKE (samo prijavljeni)
    app.get('/api/materials/:id/datoteka', zahtevajPrijavo, async (req, res) => {
      try {
        if (!ObjectId.isValid(req.params.id)) return res.status(404).json({ napaka: 'Zapisek ne obstaja' });
        const m = await database.collection('Materials').findOne({ _id: new ObjectId(req.params.id) });
        if (!m || !m.fileName) return res.status(404).json({ napaka: 'Zapisek ne obstaja' });

        //Ime na disku ne sme kazati ven iz mape uploads
        const pot = path.resolve(mapaNalaganja, path.basename(m.fileName));
        if (path.dirname(pot) !== path.resolve(mapaNalaganja)) {
          return res.status(400).json({ napaka: 'Neveljavna datoteka' });
        }
        if (!fs.existsSync(pot)) return res.status(404).json({ napaka: 'Datoteka na disku manjka' });

        //?prenesi=1 shrani datoteko, sicer jo brskalnik odpre
        const ime = encodeURIComponent(m.originalName || 'zapisek');
        res.setHeader('Content-Type', m.mimeType || 'application/octet-stream');
        res.setHeader('Content-Disposition', `${req.query.prenesi ? 'attachment' : 'inline'}; filename*=UTF-8''${ime}`);
        res.sendFile(pot);
      } catch (e) {
        console.error(e);
        res.status(500).json({ napaka: 'Napaka strežnika' });
      }
    });

    //SOCKET.IO: povežejo se lahko samo prijavljeni
    io.use((socket, next) => {
      if (!socket.request.session?.userId) return next(new Error('Potrebna je prijava'));
      next();
    });

    io.on('connection', (socket) => {
      const userId = socket.request.session.userId;
      console.log('Povezan uporabnik:', userId);

      //tu not grejo socket sprejemi

      socket.on('disconnect', () => {
        console.log('Odklopljen uporabnik:', userId);
      });
    });

    server.listen(port, () => {
      console.log(`Server is listening on HTTP port ${port}`);
    });
  } catch (e) {
    console.error('Zagon ni uspel:', e);
    process.exit(1);
  }
})();