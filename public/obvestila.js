// Zvonec in spustni seznam obvestil, levo od avatarja na prijavljenih straneh
(function () {
  const avatar = document.querySelector('.glava-desno .uporabnik');

  if (!avatar) return;

  // Slovenski datum, enaka oblika kot datumSi na straneh
  function datumSi(v) {
    const d = new Date(v);

    if (!v || Number.isNaN(d.getTime())) return '–';

    return d.toLocaleDateString('sl-SI', { day: 'numeric', month: 'short', year: 'numeric' });
  }

  const ovitek = document.createElement('div');
  const gumb = document.createElement('button');
  const pika = document.createElement('span');
  const seznam = document.createElement('div');

  ovitek.className = 'zvonec-ovoj';
  gumb.type = 'button';
  gumb.className = 'zvonec';
  gumb.setAttribute('aria-label', 'Obvestila');
  gumb.setAttribute('aria-expanded', 'false');
  gumb.setAttribute('aria-controls', 'obvestila');
  // Ikona zvonca
  gumb.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>';
  pika.className = 'pika';
  pika.hidden = true;
  seznam.className = 'obvestila';
  seznam.id = 'obvestila';
  seznam.hidden = true;
  gumb.append(pika);
  ovitek.append(gumb, seznam);
  avatar.before(ovitek);

  // Nariše zadnjih 10 obvestil; neprebrana so poudarjena, pika je ob neprebranih
  function narisi(pod) {
    pika.hidden = !(pod.neprebranih > 0);
    seznam.replaceChildren();

    if (!pod.obvestila.length) {
      const p = document.createElement('p');

      p.className = 'obvestilo-prazno';
      p.textContent = 'Ni obvestil.';
      seznam.append(p);
      return;
    }

    for (const n of pod.obvestila) {
      const a = document.createElement('a');
      const bes = document.createElement('span');
      const cas = document.createElement('time');

      a.className = 'obvestilo' + (n.prebrano ? '' : ' neprebrano');
      a.href = '/zapiski/' + encodeURIComponent(n.materialId);
      bes.textContent = (n.avtor || 'Avtor') + ' je naložil(a) ' + (n.naslov || 'Zapisek');
      cas.dateTime = n.datum || '';
      cas.textContent = datumSi(n.datum);
      a.append(bes, cas);
      // Klik odpre zapisek in označi to obvestilo kot prebrano
      a.addEventListener('click', (e) => {
        e.preventDefault();
        fetch('/api/obvestila/prebrano', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: n.id })
        }).finally(() => { location.href = a.href; });
      });
      seznam.append(a);
    }

    const vse = document.createElement('button');

    vse.type = 'button';
    vse.className = 'obvestila-vse';
    vse.textContent = 'Označi vse kot prebrano';
    // Pobriše rdečo piko in poudarek, ne da bi zaprl seznam
    vse.addEventListener('click', async () => {
      await fetch('/api/obvestila/prebrano', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      });
      pod.obvestila.forEach(n => { n.prebrano = true; });
      pod.neprebranih = 0;
      narisi(pod);
    });
    seznam.append(vse);
  }

  // Odpri ali zapri seznam; klik zunaj in Esc ga zapreta
  gumb.addEventListener('click', (e) => {
    e.stopPropagation();
    const odpri = seznam.hidden;

    seznam.hidden = !odpri;
    gumb.setAttribute('aria-expanded', String(odpri));
  });
  document.addEventListener('click', (e) => {
    if (!ovitek.contains(e.target)) {
      seznam.hidden = true;
      gumb.setAttribute('aria-expanded', 'false');
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      seznam.hidden = true;
      gumb.setAttribute('aria-expanded', 'false');
    }
  });

  // Obvestila ob nalaganju strani
  fetch('/api/obvestila')
    .then(r => {
      if (r.status === 401) { location.href = '/'; return null; }
      return r.ok ? r.json() : null;
    })
    .then(pod => { if (pod) narisi(pod); });

  // Povezava Administracija samo za admina iz baze
  fetch('/api/me')
    .then(r => r.ok ? r.json() : null)
    .then(u => {
      if (!u || !u.admin) return;
      const meni = document.getElementById('meni');
      if (!meni || meni.querySelector('a[href="/admin"]')) return;
      const a = document.createElement('a');
      a.className = 'meni-gumb';
      a.setAttribute('role', 'menuitem');
      a.href = '/admin';
      a.textContent = 'Administracija';
      const odjava = meni.querySelector('button');
      meni.insertBefore(a, odjava);
    });
})();
