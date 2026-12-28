// Slovenska množina: ostanek 100 loči 11–14 (tudi 111–114) od 1, 2 in 3–4.
function slovenskaOblika(n, oblike) {
  const st = Math.abs(Number(n) || 0);
  const ostanek = st % 100;
  const zadnja = st % 10;
  // 11–14 nimajo ednine, dvojine ali imenovalnika množine.
  if (ostanek < 11 || ostanek > 14) {
    if (zadnja === 1) return oblike[0];
    if (zadnja === 2) return oblike[1];
    if (zadnja === 3 || zadnja === 4) return oblike[2];
  }
  return oblike[3];
}

// Beseda ob številu ocen; ista funkcija na karticah in na strani zapiska.
function ocenBeseda(n) {
  return slovenskaOblika(n, ['ocena', 'oceni', 'ocene', 'ocen']);
}
