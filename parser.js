/*
 * Lee el texto de la página "Consulta de Notas Parciales" de la extranet UNSA
 * (copiado y pegado, o enviado por el botón de favoritos) y lo convierte en cursos.
 * Funciona en el navegador (window.NotasParser) y en Node (module.exports) para las pruebas.
 */
(function (root) {
  'use strict';

  // Del final hacia atrás: grupo, nota, peso %, ausente. Lo de la izquierda es "curso + parcial + n.º".
  var FILA = /^(\d+)\.?\s+(.+)\s+(\d+)\s+([A-Z]{1,3})\s+(\S+)\s+(\d+(?:[.,]\d+)?)\s*%\s+(S[IÍ]|NO)\s*$/i;
  // Examen sustitutorio: no trae n.º de parcial y pesa 0 %, p. ej.
  // "13. CURSO EXAMEN SUSTITUTORIO SEMESTRAL 2026-II A 20 0% No"
  var SUST = /^(\d+)\.?\s+(.+?)\s+EXAMEN\s+SUSTITUTORIO\b.*?\s+([A-Z]{1,3})\s+(\S+)\s+(\d+(?:[.,]\d+)?)\s*%\s+(S[IÍ]|NO)\s*$/i;
  var PARCIAL = /^(.*?)\s+(EVAL\.?\s*CONTINUA|EVALUACI[OÓ]N\s+CONTINUA|EXAMEN(?:\s+(?:FINAL|PARCIAL))?|SUSTITUTORIO|PR[AÁ]CTICAS?|TRABAJO|PROYECTO)$/i;

  function normalizar(linea) {
    return linea.replace(/ /g, ' ').replace(/[ \t]+/g, ' ').trim();
  }

  function numero(txt) {
    var t = String(txt).replace(',', '.');
    return /^\d+(\.\d+)?$/.test(t) ? parseFloat(t) : null;
  }

  function tipoDe(parcial) {
    if (/CONTINUA/i.test(parcial)) return 'EC';
    if (/EXAMEN/i.test(parcial)) return 'EX';
    return 'OT';
  }

  function titulo(txt) {
    var menores = { de: 1, del: 1, la: 1, las: 1, el: 1, los: 1, en: 1, y: 1, e: 1, a: 1, para: 1, con: 1 };
    return txt.toLowerCase().split(' ').map(function (p, i) {
      if (/^(i|ii|iii|iv|v|vi)$/.test(p)) return p.toUpperCase();
      if (i > 0 && menores[p]) return p;
      return p.charAt(0).toUpperCase() + p.slice(1);
    }).join(' ');
  }

  function parsear(texto) {
    var filas = [];
    var sustitutorios = [];
    var periodo = null;
    var cui = null;
    var lineas = String(texto || '').split(/\r?\n/);

    for (var i = 0; i < lineas.length; i++) {
      var l = normalizar(lineas[i]);
      if (!l) continue;
      var p = /Periodo:?\s*([0-9]{4}\s*-\s*[A-Z0-9]+)/i.exec(l);
      if (p) periodo = p[1].replace(/\s+/g, '');
      var cu = /CUI:?\s*(\d{6,12})/i.exec(l);
      if (cu) cui = cu[1];

      var ms = SUST.exec(l);
      if (ms) {
        var ausS = /^S/i.test(ms[6]);
        var notaS = numero(ms[4]);
        sustitutorios.push({ curso: ms[2].trim(), grupo: ms[3].toUpperCase(), nota: ausS && notaS === null ? 0 : notaS, ausente: ausS });
        continue;
      }

      var m = FILA.exec(l);
      if (!m) continue;

      var medio = m[2];
      var curso = medio;
      var parcial = 'Evaluación';
      var mp = PARCIAL.exec(medio);
      if (mp) { curso = mp[1]; parcial = mp[2].toUpperCase().replace(/\s+/g, ' '); }

      filas.push({
        curso: curso.trim(),
        parcial: parcial,
        tipo: tipoDe(parcial),
        fase: parseInt(m[3], 10),
        grupo: m[4].toUpperCase(),
        nota: numero(m[5]),
        peso: parseFloat(m[6].replace(',', '.')),
        ausente: /^S/i.test(m[7])
      });
    }

    // Agrupa por curso + grupo, respetando el orden en que aparecen.
    var cursos = [];
    var indice = {};
    filas.forEach(function (f) {
      var clave = f.curso + '|' + f.grupo;
      if (!(clave in indice)) {
        indice[clave] = cursos.length;
        cursos.push({ id: clave, nombre: titulo(f.curso), grupo: f.grupo, evaluaciones: [] });
      }
      cursos[indice[clave]].evaluaciones.push({
        id: f.tipo + f.fase,
        tipo: f.tipo,
        fase: f.fase,
        nombre: (f.tipo === 'EC' ? 'Eval. continua ' : f.tipo === 'EX' ? 'Examen ' : titulo(f.parcial) + ' ') + f.fase,
        nota: f.ausente && f.nota === null ? 0 : f.nota,
        peso: f.peso,
        ausente: f.ausente,
        publicada: true
      });
    });

    // El sustitutorio no es una evaluación más (pesa 0 %): se guarda aparte en su curso.
    sustitutorios.forEach(function (s) {
      var clave = s.curso + '|' + s.grupo;
      if (!(clave in indice)) {
        indice[clave] = cursos.length;
        cursos.push({ id: clave, nombre: titulo(s.curso), grupo: s.grupo, evaluaciones: [] });
      }
      cursos[indice[clave]].sustitutorio = { nota: s.nota, ausente: s.ausente };
    });

    cursos.forEach(completarPendientes);
    return { periodo: periodo, cui: cui, cursos: cursos };
  }

  /*
   * El examen sustitutorio reemplaza la nota de examen más baja del curso, solo si la mejora.
   * Considera exámenes publicados y exámenes pendientes con nota simulada.
   * Con empate en la nota más baja, reemplaza el de mayor peso (el que más suma).
   * Devuelve el curso y las notas simuladas ya ajustados, y qué cambió.
   */
  function aplicarSustitutorio(curso, supuestos) {
    supuestos = supuestos || {};
    var s = curso.sustitutorio;
    if (!s || s.nota == null) return { curso: curso, supuestos: supuestos, cambio: null };

    var menor = null;
    curso.evaluaciones.forEach(function (e) {
      if (e.tipo !== 'EX') return;
      var n = e.nota != null ? e.nota : (supuestos[e.id] != null ? supuestos[e.id] : null);
      if (n == null) return;
      if (!menor || n < menor.nota || (n === menor.nota && e.peso > menor.e.peso)) menor = { e: e, nota: n, simulada: e.nota == null };
    });

    if (!menor) return { curso: curso, supuestos: supuestos, cambio: { sust: s.nota, sinExamen: true, aplicado: false, ganancia: 0 } };

    var cambio = { sust: s.nota, id: menor.e.id, nombre: menor.e.nombre, antes: menor.nota, simulada: menor.simulada, aplicado: false, ganancia: 0 };
    if (s.nota <= menor.nota) return { curso: curso, supuestos: supuestos, cambio: cambio };

    cambio.aplicado = true;
    cambio.ganancia = (s.nota - menor.nota) * menor.e.peso / 100;
    var sup2 = supuestos;
    var evs = curso.evaluaciones.map(function (e) {
      if (e !== menor.e) return e;
      if (menor.simulada) { sup2 = Object.assign({}, supuestos); sup2[e.id] = s.nota; return e; }
      return Object.assign({}, e, { nota: s.nota, reemplazada: menor.nota });
    });
    return { curso: Object.assign({}, curso, { evaluaciones: evs }), supuestos: sup2, cambio: cambio };
  }

  /*
   * La extranet solo muestra lo ya publicado. Lo único seguro sobre el resto es
   * cuánto pesa en total (100 % menos lo publicado), así que va como un solo bloque
   * "Por calificar", sin inventar cómo se reparte.
   */
  function completarPendientes(curso) {
    var usado = curso.evaluaciones.reduce(function (s, e) { return s + e.peso; }, 0);
    var resto = Math.round((100 - usado) * 100) / 100;
    if (resto <= 0.01) return;
    curso.evaluaciones.push({
      id: 'RESTO', tipo: 'RESTO', fase: 99, nombre: 'Por calificar',
      nota: null, peso: resto, ausente: false, publicada: false
    });
  }

  // ---------- probabilidad de aprobar ----------
  // Función de distribución normal estándar (aproximación de Abramowitz y Stegun 7.1.26).
  function phi(x) {
    var z = Math.abs(x) / Math.SQRT2;
    var t = 1 / (1 + 0.3275911 * z);
    var erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
    return x >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
  }

  /*
   * Cuánto varían las notas del alumno: desviación de cada nota respecto al promedio
   * de su curso, juntando todos los cursos. Se limita entre 2 y 5 puntos para que
   * pocas notas no den resultados extremos.
   */
  function dispersion(cursos) {
    var suma = 0, n = 0, grupos = 0;
    cursos.forEach(function (c) {
      var notas = c.evaluaciones.filter(function (e) { return e.nota != null; }).map(function (e) { return e.nota; });
      if (!notas.length) return;
      var media = notas.reduce(function (s, x) { return s + x; }, 0) / notas.length;
      notas.forEach(function (x) { suma += (x - media) * (x - media); });
      n += notas.length;
      grupos++;
    });
    var gl = n - grupos;
    var sd = gl >= 1 ? Math.sqrt(suma / gl) : 3;
    return Math.max(2, Math.min(5, sd));
  }

  /*
   * Probabilidad de sacar al menos `necesita` de promedio en lo que falta, si esas notas
   * siguen una normal con media `media` (tu promedio en el curso) y desviación `sd`,
   * recortada a la escala 0–20.
   */
  function probAprobar(necesita, media, sd) {
    if (necesita == null) return null;
    if (necesita <= 0) return 1;
    if (necesita > 20) return 0;
    var a = phi((0 - media) / sd), b = phi((20 - media) / sd), c = phi((necesita - media) / sd);
    return Math.max(0, Math.min(1, (b - c) / (b - a)));
  }

  /*
   * Cálculo de un curso.
   * supuestos: { idEvaluacion: nota que el alumno se imagina sacar }
   * pesos:     { idEvaluacion: peso corregido por el alumno }
   */
  function calcular(curso, meta, supuestos, pesos) {
    supuestos = supuestos || {};
    pesos = pesos || {};
    var acumulado = 0, pesoNotas = 0, pesoTotal = 0;
    var supuesto = 0, pesoSupuesto = 0, pesoLibre = 0;

    curso.evaluaciones.forEach(function (e) {
      var w = e.publicada ? e.peso : (pesos[e.id] != null ? pesos[e.id] : e.peso);
      pesoTotal += w;
      if (e.nota != null) {
        acumulado += e.nota * w / 100;
        pesoNotas += w;
      } else if (supuestos[e.id] != null) {
        supuesto += supuestos[e.id] * w / 100;
        pesoSupuesto += w;
      } else {
        pesoLibre += w;
      }
    });

    var promedio = pesoNotas > 0 ? acumulado / (pesoNotas / 100) : null;
    var base = acumulado + supuesto;
    var necesita = pesoLibre > 0 ? (meta - base) / (pesoLibre / 100) : null;
    var final = pesoLibre > 0
      ? (promedio != null ? base + promedio * pesoLibre / 100 : null)
      : base;

    var estado;
    if (pesoLibre <= 0.001) estado = base >= meta ? 'aprobado' : 'desaprobado';
    else if (necesita <= 0) estado = 'asegurado';
    else if (necesita > 20) estado = 'imposible';
    else if (necesita > 15) estado = 'dificil';
    else if (necesita > 11 || (promedio != null && necesita > promedio)) estado = 'atento';
    else estado = 'tranquilo';

    return {
      acumulado: acumulado,
      pesoNotas: pesoNotas,
      pesoTotal: pesoTotal,
      promedio: promedio,
      supuesto: supuesto,
      pesoSupuesto: pesoSupuesto,
      pesoLibre: pesoLibre,
      necesita: necesita,
      final: final,
      estado: estado
    };
  }

  var api = { parsear: parsear, calcular: calcular, dispersion: dispersion, probAprobar: probAprobar, aplicarSustitutorio: aplicarSustitutorio };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.NotasParser = api;
})(this);
