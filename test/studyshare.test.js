const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { MongoClient, ObjectId } = require('mongodb');
const { zazeniStreznik, ustaviStreznik, vzorecPdf } = require('./pomoc');

// Registracija po združitvi zahteva geslo z vsaj 8 znaki in soglasje.
const GESLO = 'geslo123';
function podatkiRegistracije(username, email) {
  return { username, email, password: GESLO, pogoji: true };
}

describe('StudyShare', () => {
  let stanje;
  let naslov;

  before(async () => {
    stanje = await zazeniStreznik();
    naslov = stanje.naslov;
  });

  after(async () => {
    await ustaviStreznik(stanje);
  });

  it('registrira uporabnika in ga prijavi', async () => {
    const agent = request.agent(naslov);
    const registracija = await agent
      .post('/api/register')
      .send(podatkiRegistracije('testnik', 'testnik@example.com'));

    assert.equal(registracija.status, 200);
    assert.equal(registracija.body.ok, true);
    assert.equal(registracija.body.uporabnik.username, 'testnik');

    const jaz = await agent.get('/api/me');
    assert.equal(jaz.status, 200);
    assert.equal(jaz.body.username, 'testnik');
  });

  it('zavrne napačno geslo in sprejme pravilno prijavo', async () => {
    const napacno = await request(naslov)
      .post('/api/login')
      .send({ email: 'testnik@example.com', password: 'napacno' });

    assert.equal(napacno.status, 401);

    const agent = request.agent(naslov);
    const prijava = await agent
      .post('/api/login')
      .send({ email: 'testnik@example.com', password: GESLO });

    assert.equal(prijava.status, 200);
    assert.equal(prijava.body.ok, true);
  });

  it('zavrne nalaganje brez datoteke in z napačnim tipom', async () => {
    const agent = request.agent(naslov);
    await agent.post('/api/login').send({ email: 'testnik@example.com', password: GESLO });

    const brez = await agent
      .post('/api/gradivo')
      .field('stopnja', 'Osnovna šola')
      .field('letnik', '1')
      .field('predmet', 'Matematika');

    assert.equal(brez.status, 400);

    const napacen = await agent
      .post('/api/gradivo')
      .field('stopnja', 'Osnovna šola')
      .field('letnik', '1')
      .field('predmet', 'Matematika')
      .attach('datoteka', Buffer.from('ni pdf'), { filename: 'x.txt', contentType: 'text/plain' });

    assert.equal(napacen.status, 400);
  });

  it('sprejme veljaven PDF in zaščiti zasebne poti', async () => {
    const agent = request.agent(naslov);
    await agent.post('/api/login').send({ email: 'testnik@example.com', password: GESLO });

    const nalaganje = await agent
      .post('/api/gradivo')
      .field('stopnja', 'Osnovna šola')
      .field('letnik', '1')
      .field('predmet', 'Matematika')
      .field('snov', 'Test')
      .attach('datoteka', vzorecPdf(), { filename: 'test.pdf', contentType: 'application/pdf' });

    assert.equal(nalaganje.status, 200);
    assert.equal(nalaganje.body.ok, true);

    const seznam = await agent.get('/api/zapiski');
    const id = seznam.body.zapiski[0].id;

    // Lastnik dobi PDF za ogled v zavihku; prenos ostane attachment.
    const odpri = await agent.get('/api/gradivo/' + id + '/datoteka').query({ inline: '1' });
    assert.equal(odpri.status, 200);
    assert.match(String(odpri.headers['content-type']), /application\/pdf/);
    assert.match(String(odpri.headers['content-disposition']), /^inline;/);
    assert.match(String(odpri.headers['content-disposition']), /filename="/);
    assert.match(String(odpri.headers['content-disposition']), /filename\*=UTF-8''/);

    const prenesi = await agent.get('/api/gradivo/' + id + '/datoteka').query({ prenesi: '1' });
    assert.equal(prenesi.status, 200);
    assert.match(String(prenesi.headers['content-disposition']), /^attachment;/);

    const brezPrijave = await request(naslov).get('/api/zapiski');
    assert.equal(brezPrijave.status, 401);

    const stran = await request(naslov).get('/zapiski');
    assert.equal(stran.status, 302);
    assert.equal(stran.headers.location, '/');
  });

  it('javni strani smernic in pomoči vrneta 200 tudi brez prijave', async () => {
    const smernice = await request(naslov).get('/smernice');
    assert.equal(smernice.status, 200);

    const pomoc = await request(naslov).get('/pomoc');
    assert.equal(pomoc.status, 200);
  });

  it('lastnik ne more oceniti svojega zapiska, drug uporabnik pa lahko', async () => {
    const lastnik = request.agent(naslov);
    await lastnik.post('/api/login').send({ email: 'testnik@example.com', password: GESLO });

    const seznam = await lastnik.get('/api/zapiski');
    assert.equal(seznam.status, 200);
    assert.ok(seznam.body.zapiski.length >= 1);
    const id = seznam.body.zapiski[0].id;

    const svoja = await lastnik
      .post('/api/zapiski/' + id + '/ocena')
      .send({ zvezdice: 5, besedilo: 'Moji zapiski.' });
    assert.equal(svoja.status, 403);

    const drugi = request.agent(naslov);
    await drugi.post('/api/register').send(podatkiRegistracije('drugi', 'drugi@example.com'));

    const ocena = await drugi
      .post('/api/zapiski/' + id + '/ocena')
      .send({ zvezdice: 4, besedilo: 'Uporabni zapiski.' });
    assert.equal(ocena.status, 200);
    assert.equal(ocena.body.ocena.stevilo, 1);
  });

  it('izbris računa osveži avgRating in ratingCount tujega zapiska', async () => {
    const lastnik = request.agent(naslov);
    await lastnik.post('/api/login').send({ email: 'testnik@example.com', password: GESLO });
    const seznam = await lastnik.get('/api/zapiski');
    const id = seznam.body.zapiski[0].id;

    const ocenjevalec = request.agent(naslov);
    await ocenjevalec.post('/api/register').send(podatkiRegistracije('ocenjevalec', 'ocenjevalec@example.com'));
    const ocena = await ocenjevalec
      .post('/api/zapiski/' + id + '/ocena')
      .send({ zvezdice: 5, besedilo: 'Odlični zapiski.' });
    assert.equal(ocena.status, 200);

    const izbris = await ocenjevalec
      .post('/api/racun/izbris')
      .send({ potrditev: GESLO });
    assert.equal(izbris.status, 200);

    const client = new MongoClient(stanje.mongoUri);
    await client.connect();
    try {
      const m = await client.db('StudyShare').collection('Materials').findOne(
        { _id: new ObjectId(id) },
        { projection: { avgRating: 1, ratingCount: 1 } }
      );
      // Ostane ocena uporabnika drugi (4); ocena izbrisanega računa ne šteje več.
      assert.equal(m.ratingCount, 1);
      assert.equal(m.avgRating, 4);
    } finally {
      await client.close();
    }
  });

  it('tujcu skrije inline ogled odstranjenega zapiska', async () => {
    const drugi = request.agent(naslov);
    const registracija = await drugi
      .post('/api/register')
      .send(podatkiRegistracije('tujecodpri', 'tujecodpri@example.com'));
    assert.equal(registracija.status, 200);

    let id;
    const client = new MongoClient(stanje.mongoUri);
    await client.connect();
    try {
      const m = await client.db('StudyShare').collection('Materials').findOne({ originalName: 'test' });
      id = String(m._id);
      // Odstranjen zapisek: datoteke ne sme odpreti nihče drug.
      await client.db('StudyShare').collection('Materials').updateOne(
        { _id: m._id },
        { $set: { odstranjen: true, razlogOdstranitve: 'Test odstranitve' } }
      );
    } finally {
      await client.close();
    }

    const tujiOdpri = await drugi.get('/api/gradivo/' + id + '/datoteka').query({ inline: '1' });
    assert.ok(tujiOdpri.status === 403 || tujiOdpri.status === 404);
  });
});
