const { spawn } = require('child_process');
const path = require('path');
const { MongoMemoryServer } = require('mongodb-memory-server');

// Zažene pomnilniški MongoDB in strežnik na prostih vratih.
async function zazeniStreznik() {
  const mongo = await MongoMemoryServer.create();
  const port = 32000 + Math.floor(Math.random() * 1000);
  const otrok = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      MONGO_URI: mongo.getUri(),
      PORT: String(port),
      NODE_ENV: 'test',
      SESSION_SECRET: 'test-skrivnost'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  await new Promise((resolve, reject) => {
    const cas = setTimeout(() => reject(new Error('Strežnik se ni zagnal')), 20000);
    const beri = (kos) => {
      if (String(kos).includes('Server is listening')) {
        clearTimeout(cas);
        resolve();
      }
    };
    otrok.stdout.on('data', beri);
    otrok.stderr.on('data', beri);
    otrok.on('exit', (koda) => {
      clearTimeout(cas);
      reject(new Error('Strežnik se je ustavil: ' + koda));
    });
  });

  return { mongo, otrok, naslov: 'http://127.0.0.1:' + port, mongoUri: mongo.getUri() };
}

async function ustaviStreznik(stanje) {
  if (!stanje) return;
  if (stanje.otrok && !stanje.otrok.killed) {
    stanje.otrok.kill('SIGTERM');
    await new Promise((resolve) => stanje.otrok.once('exit', resolve));
  }
  if (stanje.mongo) await stanje.mongo.stop();
}

// Najmanjši veljaven PDF za preverjanje nalaganja.
function vzorecPdf() {
  return Buffer.from(
    '%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n' +
    '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\n' +
    'trailer<</Root 1 0 R>>\n%%EOF\n'
  );
}

module.exports = { zazeniStreznik, ustaviStreznik, vzorecPdf };
