const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { MongoClient, ObjectId } = require('mongodb');
const { zazeniStreznik, ustaviStreznik, vzorecPdf } = require('./pomoc');

const GESLO = 'geslo123';
function podatkiRegistracije(username, email) {
  return { username, email, password: GESLO, pogoji: true };
}

async function zBazo(uri, fn) {
  const client = new MongoClient(uri);
  await client.connect();
  try {
    return await fn(client.db('StudyShare'));
  } finally {
    await client.close();
  }
}

describe('Administracija', () => {
  let stanje;
  let naslov;

  before(async () => {
    stanje = await zazeniStreznik();
    naslov = stanje.naslov;
  });

  after(async () => {
    await ustaviStreznik(stanje);
  });

  it('ne-admin ne more klicati admin API-jev', async () => {
    const agent = request.agent(naslov);
    await agent.post('/api/register').send(podatkiRegistracije('navaden', 'navaden@example.com'));

    const prijave = await agent.get('/api/admin/prijave');
    assert.equal(prijave.status, 403);

    const admini = await agent.get('/api/admin/admini');
    assert.equal(admini.status, 403);

    const iskanje = await agent.get('/api/admin/uporabniki').query({ q: 'navaden' });
    assert.equal(iskanje.status, 403);

    const jaz = await agent.get('/api/me');
    const dodeli = await agent
      .post('/api/admin/uporabniki/' + jaz.body._id + '/admin')
      .send({ admin: true });
    assert.equal(dodeli.status, 403);

    const stran = await agent.get('/admin');
    assert.equal(stran.status, 403);
  });

  it('registracija in urejanje profila ne nastavita admin', async () => {
    const agent = request.agent(naslov);
    const registracija = await agent
      .post('/api/register')
      .send({ ...podatkiRegistracije('vsiljivec', 'vsiljivec@example.com'), admin: true });
    assert.equal(registracija.status, 200);

    const profil = await agent
      .post('/api/profil')
      .send({ name: 'Vsiljivec', faculty: '', bio: '', admin: true });
    assert.equal(profil.status, 200);

    const jaz = await agent.get('/api/me');
    assert.equal(jaz.body.admin, false);

    await zBazo(stanje.mongoUri, async (db) => {
      const u = await db.collection('Users').findOne({ email: 'vsiljivec@example.com' });
      assert.notEqual(u.admin, true);
    });
  });

  it('admin lahko dodeli admin drugemu uporabniku', async () => {
    const adminAgent = request.agent(naslov);
    await adminAgent.post('/api/register').send(podatkiRegistracije('skrbnik', 'skrbnik@example.com'));

    await zBazo(stanje.mongoUri, async (db) => {
      await db.collection('Users').updateOne(
        { email: 'skrbnik@example.com' },
        { $set: { admin: true } }
      );
    });

    const drugi = request.agent(naslov);
    await drugi.post('/api/register').send(podatkiRegistracije('kandidat', 'kandidat@example.com'));
    const kandidat = await drugi.get('/api/me');

    const dodeli = await adminAgent
      .post('/api/admin/uporabniki/' + kandidat.body._id + '/admin')
      .send({ admin: true });
    assert.equal(dodeli.status, 200);
    assert.equal(dodeli.body.admin, true);

    const po = await drugi.get('/api/me');
    assert.equal(po.body.admin, true);

    const seznam = await adminAgent.get('/api/admin/admini');
    assert.equal(seznam.status, 200);
    assert.ok(seznam.body.admini.some(a => a.username === 'kandidat'));
  });

  it('odstranjen zapisek je skrit drugim, lastnik vidi razlog', async () => {
    const lastnik = request.agent(naslov);
    await lastnik.post('/api/register').send(podatkiRegistracije('avtorod', 'avtorod@example.com'));

    const nalaganje = await lastnik
      .post('/api/gradivo')
      .field('stopnja', 'Osnovna šola')
      .field('letnik', '1')
      .field('predmet', 'Matematika')
      .field('snov', 'Odstranitev')
      .attach('datoteka', vzorecPdf(), { filename: 'odstranitev.pdf', contentType: 'application/pdf' });
    assert.equal(nalaganje.status, 200);

    const profil = await lastnik.get('/api/profil');
    const id = profil.body.zapiski.find(z => z.naslov === 'odstranitev').id;

    const prijavitelj = request.agent(naslov);
    await prijavitelj.post('/api/register').send(podatkiRegistracije('prijavitelj', 'prijavitelj@example.com'));
    const prijava = await prijavitelj.post('/api/prijave').send({
      tip: 'zapisek',
      id,
      razlog: 'neprimerno',
      besedilo: 'Testni razlog'
    });
    assert.equal(prijava.status, 201);

    const adminAgent = request.agent(naslov);
    await adminAgent.post('/api/login').send({ email: 'skrbnik@example.com', password: GESLO });

    const odprte = await adminAgent.get('/api/admin/prijave');
    assert.equal(odprte.status, 200);
    assert.ok(odprte.body.skupine.some(s => s.ciljId === id));

    const odstrani = await adminAgent
      .post('/api/admin/zapiski/' + id + '/odstrani')
      .send({ razlog: 'Neprimerna vsebina: Testni razlog' });
    assert.equal(odstrani.status, 200);

    const tujiSeznam = await prijavitelj.get('/api/zapiski').query({ q: 'odstranitev' });
    assert.equal(tujiSeznam.status, 200);
    assert.equal(tujiSeznam.body.zapiski.some(z => z.id === id), false);

    const tujiDetajl = await prijavitelj.get('/api/zapiski/' + id);
    assert.equal(tujiDetajl.status, 404);

    const tujiFajl = await prijavitelj.get('/api/gradivo/' + id + '/datoteka');
    assert.ok(tujiFajl.status === 403 || tujiFajl.status === 404);

    const tujiHtml = await prijavitelj.get('/zapiski/' + id);
    assert.equal(tujiHtml.status, 404);

    const lastniDetajl = await lastnik.get('/api/zapiski/' + id);
    assert.equal(lastniDetajl.status, 200);
    assert.equal(lastniDetajl.body.odstranjen, true);
    assert.match(lastniDetajl.body.razlogOdstranitve, /Neprimerna vsebina/);

    const lastniHtml = await lastnik.get('/zapiski/' + id);
    assert.equal(lastniHtml.status, 200);

    const lastniProfil = await lastnik.get('/api/profil');
    assert.ok(lastniProfil.body.zapiski.some(z => z.id === id && z.odstranjen));

    const ocena = await prijavitelj
      .post('/api/zapiski/' + id + '/ocena')
      .send({ zvezdice: 3, besedilo: 'Ne bi smelo iti.' });
    assert.equal(ocena.status, 403);

    await zBazo(stanje.mongoUri, async (db) => {
      const m = await db.collection('Materials').findOne({ _id: new ObjectId(id) });
      assert.equal(m.odstranjen, true);
      assert.ok(m.gridFsId);
      assert.equal(typeof m.avgRating, 'number');
      assert.equal(typeof m.ratingCount, 'number');
      const p = await db.collection('Reports').findOne({ ciljId: new ObjectId(id) });
      assert.equal(p.stanje, 'resena');
    });
  });
});
