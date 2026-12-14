// Skupna veriga stopnja → fakulteta → smer → letnik → predmet.
// Ista logika teče v brskalniku (meniji) in na strežniku (preverjanje nalaganja).
(function (koren, tovarna) {
  const api = tovarna();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else koren.Izobrazevanje = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  // Tri stopnje v spustnem seznamu, v tem vrstnem redu.
  const STOPNJE = ['Osnovna šola', 'Srednja šola', 'Fakulteta'];
  // Imena polj od zgoraj navzdol; sprememba višjega pobriše nižja.
  const NIVOJI = ['stopnja', 'fakulteta', 'smer', 'letnik', 'predmet'];

  // Napis članice, npr. "Fakulteta za računalništvo in informatiko (UL)".
  function oznakaFakultete(clanica, kraticaUniverze) {
    return clanica + ' (' + kraticaUniverze + ')';
  }

  // Napis študijskega programa, npr. "Računalništvo in informatika (1. stopnja – UN)".
  function oznakaPrograma(program) {
    return program.program + ' (' + program.stopnja + ')';
  }

  // Napis letnika ali razreda; vrednost v obrazcu ostane številka.
  function napisLetnika(n, razred) {
    return n + (razred ? '. razred' : '. letnik');
  }

  // Kadar program nima podatkov o letnikih: 1. stopnja 1–3, 2. stopnja 1–2, 3. stopnja 1–4.
  function privzetiLetniki(stopnja) {
    const s = String(stopnja || '');
    if (s.startsWith('1')) return [1, 2, 3];
    if (s.startsWith('2')) return [1, 2];
    if (s.startsWith('3')) return [1, 2, 3, 4];
    return [];
  }

  // Odstrani prazne nize s seznama predmetov.
  function cisti(seznam) {
    return (seznam || []).map(x => String(x || '').trim()).filter(Boolean);
  }

  // Predmeti, ki jih še ni med obveznimi, vsak samo enkrat.
  function samoIzbirni(seznam, obvezni) {
    const videno = new Set(obvezni);
    const ven = [];
    for (const x of cisti(seznam)) {
      if (videno.has(x)) continue;
      videno.add(x);
      ven.push(x);
    }
    return ven;
  }

  // Članica, katere napis se ujema z izbrano fakulteto.
  function najdiClanico(fak, oznaka) {
    for (const u of (fak && fak.univerze) || []) {
      for (const c of u.clanice || []) {
        if (oznakaFakultete(c.clanica, u.kratica) === oznaka) return { univerza: u, clanica: c };
      }
    }
    return null;
  }

  // Kratka oznaka za kartico: "UL FRI" postane "FRI".
  function kraticaClanice(fak, oznaka) {
    const n = najdiClanico(fak, oznaka);
    if (!n) return '';
    const predpona = n.univerza.kratica + ' ';
    return n.clanica.kratica.startsWith(predpona)
      ? n.clanica.kratica.slice(predpona.length)
      : n.clanica.kratica;
  }

  // Ali je izbrana vrednost na seznamu; prazen niz je dovoljen, dokler polje ni obvezno.
  function veljavno(vrednost, opcije, skrito) {
    if (skrito) return !vrednost;
    if (!vrednost) return true;
    return opcije.some(o => o.vrednost === vrednost);
  }

  // Letniki programa; če jih v podatkih ni, veljajo privzeta leta stopnje.
  function letnikiPrograma(program) {
    const izPodatkov = [];
    for (const l of program.letniki || []) {
      if (Number.isInteger(l.letnik)) izPodatkov.push(l.letnik);
    }
    return izPodatkov.length ? izPodatkov : privzetiLetniki(program.stopnja);
  }

  // Obvezni in izbirni predmeti izbranega letnika. Brez seznama je vnos prost.
  function predmetiPrograma(program, letnik) {
    const leto = (program.letniki || []).find(l => String(l.letnik) === String(letnik));
    const obvezni = cisti(leto && leto.predmeti);
    const izbirni = samoIzbirni(
      [...((leto && leto.izbirni) || []), ...(program.izbirni_vsi_letniki || [])],
      obvezni
    );
    return { obvezni, izbirni, prosto: !obvezni.length && !izbirni.length };
  }

  // Stanje menijev za trenutno izbiro: kaj je skrito, katere možnosti in ali vrednost drži.
  function stanje(podatki, v) {
    const izbira = {
      stopnja: v.stopnja || '',
      fakulteta: v.fakulteta || '',
      smer: v.smer || '',
      letnik: v.letnik || '',
      predmet: v.predmet || ''
    };
    const ven = {
      stopnjaOk: STOPNJE.includes(izbira.stopnja),
      fakulteta: { skrito: true, skupine: [], opcije: [], veljavno: !izbira.fakulteta },
      smer: { skrito: true, opcije: [], veljavno: !izbira.smer },
      letnik: { skrito: true, opcije: [], veljavno: !izbira.letnik, razred: false },
      predmet: { skrito: true, prosto: false, obvezni: [], izbirni: [], veljavno: !izbira.predmet }
    };

    // Osnovna šola: fakultete in smeri ni, razredi so 1–9.
    if (izbira.stopnja === 'Osnovna šola') {
      ven.letnik.razred = true;
      ven.letnik.skrito = false;
      ven.letnik.opcije = (podatki.os.razredi || []).map(r => ({
        napis: napisLetnika(r.razred, true),
        vrednost: String(r.razred)
      }));
      ven.letnik.veljavno = veljavno(izbira.letnik, ven.letnik.opcije, false);
      const razred = (podatki.os.razredi || []).find(r => String(r.razred) === izbira.letnik);
      if (razred && ven.letnik.veljavno && izbira.letnik) {
        ven.predmet.skrito = false;
        ven.predmet.obvezni = cisti(razred.predmeti);
        // Izbirni in neobvezni izbirni so v isti skupini.
        ven.predmet.izbirni = samoIzbirni(
          [...(razred.izbirni || []), ...(razred.neobvezni_izbirni || [])],
          ven.predmet.obvezni
        );
        const vsi = ven.predmet.obvezni.concat(ven.predmet.izbirni);
        ven.predmet.veljavno = !izbira.predmet || vsi.includes(izbira.predmet);
      }
      return ven;
    }

    // Srednja šola: smer je Gimnazija ali Strokovna šola, fakultete ni.
    if (izbira.stopnja === 'Srednja šola') {
      ven.smer.skrito = false;
      ven.smer.opcije = (podatki.ss.smeri || []).map(s => ({ napis: s.smer, vrednost: s.smer }));
      ven.smer.veljavno = veljavno(izbira.smer, ven.smer.opcije, false);
      const smer = (podatki.ss.smeri || []).find(s => s.smer === izbira.smer);
      if (smer && izbira.smer && ven.smer.veljavno) {
        ven.letnik.skrito = false;
        ven.letnik.opcije = (smer.letniki || []).map(l => ({
          napis: napisLetnika(l.letnik, false),
          vrednost: String(l.letnik)
        }));
        ven.letnik.veljavno = veljavno(izbira.letnik, ven.letnik.opcije, false);
        const leto = (smer.letniki || []).find(l => String(l.letnik) === izbira.letnik);
        if (leto && izbira.letnik && ven.letnik.veljavno) {
          ven.predmet.skrito = false;
          ven.predmet.obvezni = cisti(leto.predmeti);
          ven.predmet.izbirni = samoIzbirni(leto.izbirni, ven.predmet.obvezni);
          const vsi = ven.predmet.obvezni.concat(ven.predmet.izbirni);
          ven.predmet.prosto = !vsi.length;
          ven.predmet.veljavno = ven.predmet.prosto || !izbira.predmet || vsi.includes(izbira.predmet);
        }
      }
      return ven;
    }

    // Fakulteta: članice po univerzah, nato programi izbrane članice.
    if (izbira.stopnja === 'Fakulteta') {
      ven.fakulteta.skrito = false;
      ven.fakulteta.skupine = (podatki.fak.univerze || []).map(u => ({
        oznaka: u.univerza,
        opcije: (u.clanice || []).map(c => {
          const napis = oznakaFakultete(c.clanica, u.kratica);
          return { napis, vrednost: napis };
        })
      }));
      ven.fakulteta.opcije = ven.fakulteta.skupine.flatMap(g => g.opcije);
      ven.fakulteta.veljavno = veljavno(izbira.fakulteta, ven.fakulteta.opcije, false);
      const najdeno = izbira.fakulteta && ven.fakulteta.veljavno
        ? najdiClanico(podatki.fak, izbira.fakulteta)
        : null;
      if (najdeno) {
        ven.smer.skrito = false;
        ven.smer.opcije = (najdeno.clanica.programi || []).map(p => ({
          napis: oznakaPrograma(p),
          vrednost: oznakaPrograma(p)
        }));
        ven.smer.veljavno = veljavno(izbira.smer, ven.smer.opcije, false);
        const program = (najdeno.clanica.programi || []).find(p => oznakaPrograma(p) === izbira.smer);
        if (program && izbira.smer && ven.smer.veljavno) {
          ven.letnik.skrito = false;
          ven.letnik.opcije = letnikiPrograma(program).map(n => ({
            napis: napisLetnika(n, false),
            vrednost: String(n)
          }));
          ven.letnik.veljavno = veljavno(izbira.letnik, ven.letnik.opcije, false);
          if (izbira.letnik && ven.letnik.veljavno) {
            const pred = predmetiPrograma(program, izbira.letnik);
            ven.predmet.skrito = false;
            ven.predmet.prosto = pred.prosto;
            ven.predmet.obvezni = pred.obvezni;
            ven.predmet.izbirni = pred.izbirni;
            const vsi = pred.obvezni.concat(pred.izbirni);
            ven.predmet.veljavno = pred.prosto || !izbira.predmet || vsi.includes(izbira.predmet);
          }
        }
      }
    }
    return ven;
  }

  // Preveri obvezna polja nalaganja glede na JSON. Vrne normaliziran zapis ali napako.
  function preveri(podatki, telo) {
    const v = {
      stopnja: String(telo.stopnja || '').trim(),
      fakulteta: String(telo.fakulteta || '').trim(),
      smer: String(telo.smer || '').trim(),
      letnik: String(telo.letnik || '').trim(),
      predmet: String(telo.predmet || '').trim()
    };
    if (!STOPNJE.includes(v.stopnja)) return { napaka: 'Izberite stopnjo.' };
    const s = stanje(podatki, v);
    if (!s.fakulteta.skrito) {
      if (!v.fakulteta || !s.fakulteta.veljavno) return { napaka: 'Izberite fakulteto.' };
    } else if (v.fakulteta) return { napaka: 'Fakulteta pri tej stopnji ni na voljo.' };
    if (!s.smer.skrito) {
      if (!v.smer || !s.smer.veljavno) return { napaka: 'Izberite smer.' };
    } else if (v.smer) return { napaka: 'Smer pri tej izbiri ni na voljo.' };
    if (s.letnik.skrito || !v.letnik || !s.letnik.veljavno) return { napaka: 'Izberite letnik ali razred.' };
    if (s.predmet.skrito) return { napaka: 'Izberite predmet.' };
    if (!v.predmet || v.predmet.length > 120) return { napaka: 'Vpišite predmet (največ 120 znakov).' };
    if (!s.predmet.prosto && !s.predmet.veljavno) return { napaka: 'Izberite predmet s seznama.' };
    return {
      ok: true,
      stopnja: v.stopnja,
      fakulteta: v.fakulteta,
      smer: v.smer,
      letnik: Number(v.letnik),
      predmet: v.predmet
    };
  }

  // Vrstica na kartici in v drobtinah. Stari zapiski pokažejo prejšnjo fakulteto in smer.
  function meta(m, podatki) {
    if (m.stopnja === 'Osnovna šola' && m.letnik) return 'OŠ · ' + m.letnik + '. razred';
    if (m.stopnja === 'Srednja šola' && m.letnik) {
      return (m.smer || 'Srednja šola') + ' · ' + m.letnik + '. letnik';
    }
    if (m.stopnja === 'Fakulteta') {
      const kratica = kraticaClanice(podatki.fak, m.fakulteta);
      const program = String(m.smer || '').replace(/\s+\([^)]*\)\s*$/, '');
      const letnik = m.letnik ? m.letnik + '. letnik' : '';
      return [kratica, program, letnik].filter(Boolean).join(' · ');
    }
    const fakulteta = typeof m.faculty === 'string' ? m.faculty.trim() : '';
    const deli = [];
    if (typeof m.topic === 'string' && m.topic.trim()) deli.push(m.topic.trim());
    else {
      if (m.program) deli.push(String(m.program));
      if (m.year) deli.push(String(m.year));
    }
    const ostalo = deli.join(' · ');
    if (fakulteta && ostalo) return fakulteta + ' · ' + ostalo;
    return fakulteta || ostalo;
  }

  // Povezava drobtine nazaj na brskanje z isto izbiro.
  function povezava(m) {
    if (!m.stopnja) {
      const predmet = m.predmet || m.subject;
      return predmet ? '/zapiski?predmet=' + encodeURIComponent(predmet) : '/zapiski';
    }
    const p = new URLSearchParams();
    p.set('stopnja', m.stopnja);
    if (m.fakulteta) p.set('fakulteta', m.fakulteta);
    if (m.smer) p.set('smer', m.smer);
    if (m.letnik) p.set('letnik', String(m.letnik));
    if (m.predmet) p.set('predmet', m.predmet);
    return '/zapiski?' + p.toString();
  }

  // Tri datoteke se preberejo enkrat in ostanejo v pomnilniku.
  let obljuba = null;
  function nalozi() {
    if (!obljuba) {
      obljuba = Promise.all([
        fetch('/data/osnovna_sola.json').then(r => r.json()),
        fetch('/data/srednja_sola.json').then(r => r.json()),
        fetch('/data/fakultete.json').then(r => r.json())
      ]).then(([os, ss, fak]) => ({ os, ss, fak }));
    }
    return obljuba;
  }

  // Skrije ali pokaže ovoj (label) in onemogoči skrito polje, da se ne pošlje.
  function nastaviOvoj(el, skrito) {
    const ovoj = el.closest('label') || el;
    ovoj.hidden = skrito;
    el.disabled = skrito;
    if (skrito) el.value = '';
  }

  // Napolni select; izbrana vrednost, ki je ni na seznamu, pade na prazno.
  function napolni(select, napisPrazno, opcije, skupine, izbrano) {
    const prazen = new Option(napisPrazno, '');
    prazen.defaultSelected = true;
    select.replaceChildren(prazen);
    if (skupine) {
      for (const g of skupine) {
        const og = document.createElement('optgroup');
        og.label = g.oznaka;
        for (const o of g.opcije) og.append(new Option(o.napis, o.vrednost));
        select.append(og);
      }
    } else {
      for (const o of opcije) select.append(new Option(o.napis, o.vrednost));
    }
    select.value = izbrano && [...select.options].some(o => o.value === izbrano) ? izbrano : '';
  }

  // Predmet je seznam ali prosto besedilo, kadar predmetnika ni.
  function zagotoviPredmet(id, prosto, obvezno) {
    const el = document.getElementById(id);
    if (prosto && el.tagName === 'INPUT') return el;
    if (!prosto && el.tagName === 'SELECT') return el;
    const nov = document.createElement(prosto ? 'input' : 'select');
    nov.id = el.id;
    nov.name = el.name;
    if (prosto) {
      nov.type = 'text';
      nov.maxLength = 120;
      nov.placeholder = obvezno ? 'Vpišite predmet' : 'Vsi predmeti';
      nov.autocomplete = 'off';
    }
    el.replaceWith(nov);
    return nov;
  }

  // Nariše vseh pet polj in vrne vrednosti, ki so po izrisu še veljavne.
  function narisi(podatki, idji, v, obvezno) {
    const s = stanje(podatki, v);
    const napis = obvezno ? 'Izberite' : 'Vse';
    const stopnja = document.getElementById(idji.stopnja);
    napolni(stopnja, napis, STOPNJE.map(x => ({ napis: x, vrednost: x })), null, v.stopnja);
    stopnja.required = !!obvezno;

    const fakulteta = document.getElementById(idji.fakulteta);
    nastaviOvoj(fakulteta, s.fakulteta.skrito);
    if (!s.fakulteta.skrito) {
      napolni(fakulteta, napis, null, s.fakulteta.skupine, s.fakulteta.veljavno ? v.fakulteta : '');
      fakulteta.required = !!obvezno;
    }

    const smer = document.getElementById(idji.smer);
    nastaviOvoj(smer, s.smer.skrito);
    if (!s.smer.skrito) {
      napolni(smer, napis, s.smer.opcije, null, s.smer.veljavno ? v.smer : '');
      smer.required = !!obvezno;
    }

    const letnik = document.getElementById(idji.letnik);
    nastaviOvoj(letnik, s.letnik.skrito);
    if (!s.letnik.skrito) {
      napolni(letnik, napis, s.letnik.opcije, null, s.letnik.veljavno ? v.letnik : '');
      letnik.required = !!obvezno;
    }

    const predmet = zagotoviPredmet(idji.predmet, !s.predmet.skrito && s.predmet.prosto, obvezno);
    nastaviOvoj(predmet, s.predmet.skrito);
    if (!s.predmet.skrito) {
      if (s.predmet.prosto) {
        predmet.value = v.predmet || '';
      } else {
        const izbrano = s.predmet.veljavno ? v.predmet : '';
        napolni(predmet, napis, s.predmet.obvezni.map(x => ({ napis: x, vrednost: x })), null, izbrano);
        if (s.predmet.izbirni.length) {
          const og = document.createElement('optgroup');
          og.label = 'Izbirni';
          for (const x of s.predmet.izbirni) og.append(new Option(x, x));
          predmet.append(og);
          if (izbrano && s.predmet.izbirni.includes(izbrano)) predmet.value = izbrano;
        }
      }
      predmet.required = !!obvezno;
    }
    return preberi(idji);
  }

  // Prebere trenutne vrednosti; skrita polja štejejo kot prazna.
  function preberi(idji) {
    const ven = {};
    for (const k of NIVOJI) {
      const el = document.getElementById(idji[k]);
      ven[k] = el && !el.disabled ? String(el.value || '').trim() : '';
    }
    return ven;
  }

  // Poveže pet elementov. Ob spremembi višjega nivoja pobriše nižje in znova nariše.
  function povezi(podatki, idji, opts) {
    const obvezno = !!opts.obvezno;
    function nastavi(v) {
      return narisi(podatki, idji, v || {}, obvezno);
    }
    function obSpremembi(e) {
      const nivo = NIVOJI.find(k => e.target.id === idji[k]);
      if (!nivo) return;
      // Seznam sproži tudi input; nižja polja pobrišemo samo ob change.
      if (e.type === 'input') {
        if (e.target.tagName !== 'INPUT' || !opts.vZivo) return;
        if (opts.obSpremembo) opts.obSpremembo(preberi(idji));
        return;
      }
      const v = preberi(idji);
      const i = NIVOJI.indexOf(nivo);
      for (const k of NIVOJI.slice(i + 1)) v[k] = '';
      nastavi(v);
      if (opts.obSpremembo) opts.obSpremembo(preberi(idji));
    }
    document.addEventListener('change', obSpremembi);
    document.addEventListener('input', obSpremembi);
    nastavi(opts.zacetek || {});
    return { nastavi, preberi: () => preberi(idji) };
  }

  return { stanje, preveri, meta, povezava, nalozi, povezi, preberi };
});
